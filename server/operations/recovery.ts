import { recoverySigningKeyId, recoveryLedgerBinding, parseRecoveryLedgerBinding } from "./recovery-signing";
import { assertDirectoryEventControlSchema } from "../identity/directory-event-controls";
import { migrate, assertSchemaCurrent, revokePublicRecoveryDefiners, assertRestrictedRecoveryDefinerAcl } from "../database";
import {
  attachmentLineageKey, assertRecoveryHoldContinuity, classHoldMirrorIds, hasMismatchedClassHoldTarget, signedLegalHoldAuthority,
  initializeRecoveryClassObservations, retainArchivedClassMirrors, reconcileRecoveryClassHold, type RecoveryHold,
} from "../retention/legal-holds";
import {captureSourceSyncRetirements,replaySourceSyncRetirements,type SourceSyncRetirement} from "../source-sync/retention";
import { replayRetentionTombstones } from "../retention/drafts";
import { Client, type Pool } from "pg";
import { randomUUID } from "node:crypto";
import {
  MUTATION_GATE,
  sealExport,
  openExport,
  stageRecoveredTombstones,
  type Tombstone,
} from "./service";
import { revokeHistoricalAuthority } from "./current-policy";
import { replayProductErasure } from "./erasure";
import { replayReleasedInputRemoval } from "./released-imports";
import { currentDeletedHashes, checkBoundContent, RESTORE_FILES_GATE } from "./recovery-files";
/** Infrastructure/operator-only recovery ledger; not a per-space browser export. Contains no source content. */
export async function captureRecoveryLedger(
  pool: Pool,
  key: string,
  signingKey: string,
) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock($1)", [MUTATION_GATE]);
    const tombstones = (
      await db.query(
        "SELECT workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by FROM operations_tombstones ORDER BY workspace_id,created_at,id",
      )
    ).rows;
    const readers = (
      await db.query(
        "SELECT workspace_id,kind,resource_id,principal_id FROM resource_readers ORDER BY workspace_id,kind,resource_id,principal_id",
      )
    ).rows;
    const legalHolds = (
      await db.query(
        signedLegalHoldAuthority, [classHoldMirrorIds],
      )
    ).rows;
    const erasedArtifacts = (
      await db.query(
        "SELECT workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash,purge_lineage,purge_size,purge_completed FROM operations_erased_artifacts",
      )
    ).rows;
    const erasureScopes = (
      await db.query(
        "SELECT workspace_id,preview_hash,approved_by,scope FROM operations_erasure_receipts WHERE scope='workspace' AND status IN('completed','blocked') AND (error_code IS NULL OR error_code IN('PHYSICAL_BLOB_PURGE_REQUIRED','SHARED_LIVE_BLOB_RETAINED'))",
      )
    ).rows;
    const source = (
      await db.query(
        'SELECT current_database() AS database,(SELECT system_identifier::text FROM pg_control_system()) AS "systemIdentifier"',
      )
    ).rows[0];
    const nativeInputRemovals = (
      await db.query(
        "SELECT DISTINCT workspace_id,resource_id AS import_id,principal_id FROM audit WHERE operation='import.remove'",
      )
    ).rows;
    const sourceSyncRetirements = await captureSourceSyncRetirements(db);
    await assertDirectoryEventControlSchema(db, "RECOVERY_DIRECTORY_SCHEMA_UNSUPPORTED");
    const directoryFences = (await db.query(`
      SELECT principal_id,bool_and(source_active) AS source_active FROM (
        SELECT s.principal_id, s.active AND NOT s.manual_disabled AND c.active AND NOT c.recovery_blocked AND p.active AS source_active
        FROM identity_event_subjects s JOIN identity_event_connections c ON c.id=s.connection_id
          JOIN access_principals p ON p.id=s.principal_id
        UNION ALL SELECT principal_id,false AS source_active FROM identity_recovery_fences
      ) snapshots GROUP BY principal_id ORDER BY principal_id`,
    )).rows;
    const sealed = sealExport(
      {
        version: 3,
        signingKeyId: recoverySigningKeyId(signingKey),
        directoryFences,
        at: new Date().toISOString(),
        tombstones,
        readers,
        legalHolds,
        erasedArtifacts,
        erasureScopes,
        source,
        nativeInputRemovals,
        sourceSyncRetirements,
      },
      key,
      signingKey,
    );
    await db.query("COMMIT");
    return sealed;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
interface RecoveryLedger {
  version: 1 | 2 | 3;
  signingKeyId?: string;
  directoryFences?: {principal_id: string; source_active: boolean}[];
  sourceSyncRetirements?: SourceSyncRetirement[];
  source?: { database: string; systemIdentifier: string };
  nativeInputRemovals?: {
    workspace_id: string;
    import_id: string;
    principal_id: string;
  }[];
  erasureScopes?: {
    workspace_id: string;
    preview_hash: string;
    approved_by: string;
    scope: "workspace";
  }[];
  legalHolds?: RecoveryHold[];
  erasedArtifacts?: {
    workspace_id: string;
    artifact_kind: string;
    artifact_id: string;
    hashes: string[];
    identity_hash?: string | null;
    purge_lineage?: unknown;
    purge_size?: number | null;
    purge_completed?: boolean;
    preview_hash: string;
    approved_by: string;
  }[];
  at: string;
  tombstones: Tombstone[];
  readers: {
    workspace_id: string;
    kind: string;
    resource_id: string;
    principal_id: string;
  }[];
}
export function readRecoveryLedger(
  encrypted: string,
  key: string,
  signingKey: string,
  maxAgeMs = 900000,
) {
  const ledger = openExport(encrypted, key, signingKey) as RecoveryLedger;
  const age = Date.now() - new Date(ledger.at).getTime();
  if (
    ![1, 2, 3].includes(ledger.version) ||
    !Array.isArray(ledger.tombstones) ||
    !Array.isArray(ledger.readers) ||
    !Number.isFinite(age) ||
    age < -60000 ||
    age > maxAgeMs
  )
    throw Error("RECOVERY_LEDGER_STALE_OR_INVALID");
  if (ledger.version === 3 && ledger.signingKeyId !== recoverySigningKeyId(signingKey))
    throw Error("RECOVERY_LEDGER_SIGNING_KEY_MISMATCH");
  return ledger;
}
/** Isolated recovery only. Intersect current signed read grants, replay deletions, then quarantine ALL restored workspaces.
 * Never reopen a restored image with historical Owner/session/credential grants. Current identity/access import must precede promotion.
 */
export async function secureRestoredDatabase(
  pool: Pool,
  ledger: RecoveryLedger,
  backupIdentity?: {
    backupId: string;
    database: string;
    systemIdentifier: string;
    databaseSha256: string;
  },
  refreshExisting = false,
  requireFiles = false,
) {
  const name = (await pool.query("SELECT current_database() AS name")).rows[0]
    .name as string;
  if (!/^akh_ops_restore_[a-f0-9]{32}$/.test(name))
    throw Error("ISOLATED_RESTORE_DATABASE_REQUIRED");
  // Commit the startup barrier BEFORE any later validation/replay can fail.
  await pool.query(
    "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) SELECT id,'restore-quarantine','source','__all__','[]','[]',false,'recovery-verifier' FROM workspaces ON CONFLICT DO NOTHING",
  );
  // Revoke dump-restored PUBLIC execution immediately after the committed
  // barrier, including on refresh; migration 163 may already be recorded.
  const acl = await pool.connect();
  try {
    await acl.query("BEGIN");
    await revokePublicRecoveryDefiners(acl);
    await acl.query("COMMIT");
  } catch (e) {
    await acl.query("ROLLBACK");
    throw e;
  } finally { acl.release(); }
  await assertRestrictedRecoveryDefinerAcl(pool, false);
  // Restore verification owns this newly named database. Migrate only after
  // the committed startup barrier, before any new-column read or ledger replay.
  if (!refreshExisting) await migrate(pool);
  await assertRestrictedRecoveryDefinerAcl(pool);
  await assertSchemaCurrent(pool);
  // A backup may contain a previous restore's binding. It is NOT proof for this restore attempt.
  if (refreshExisting)
    await pool.query(
      "UPDATE operations_recovery_releases SET status='failed',content_verified=false WHERE id='restore-binding'",
    );
  else
    await pool.query(
      "UPDATE operations_recovery_releases SET id=$1,status='failed' WHERE id='restore-binding'",
      ["inherited-" + randomUUID()],
    );
  const revoke = await pool.connect();
  try {
    await revoke.query("BEGIN");
    await revoke.query("SELECT pg_advisory_xact_lock($1)", [MUTATION_GATE]);
    await revokeHistoricalAuthority(revoke);
    await revoke.query("COMMIT");
  } catch (e) {
    await revoke.query("ROLLBACK");
    throw e;
  } finally {
    revoke.release();
  }
  if (
    backupIdentity &&
    ledger.version >= 2 &&
    (!ledger.source ||
      ledger.source.database !== backupIdentity.database ||
      ledger.source.systemIdentifier !== backupIdentity.systemIdentifier)
  )
    throw Error("RECOVERY_LEDGER_SOURCE_MISMATCH");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    if (ledger.version >= 2 && !Array.isArray(ledger.legalHolds))
      throw Error("CURRENT_LEGAL_HOLDS_REQUIRED");
    if (backupIdentity && (ledger.version < 3 || !/^[a-f0-9]{64}$/.test(ledger.signingKeyId ?? "") || !Array.isArray(ledger.directoryFences) ||
      ledger.directoryFences.some((entry) => !entry || typeof entry !== "object" || !/^[a-f0-9]{64}$/.test(entry.principal_id) || typeof entry.source_active !== "boolean")))
      throw Error("CURRENT_DIRECTORY_AUTHORITY_REQUIRED");
    // Validate before any destructive tombstone replay. Quarantine and
    // revocation are already durable if the signed history is incomplete.
    await db.query("SELECT pg_advisory_xact_lock($1)", [MUTATION_GATE]);
    await assertRecoveryHoldContinuity(db, ledger.legalHolds ?? [], !!backupIdentity && ledger.version >= 2);
    if (ledger.version >= 3) {
      if (!Array.isArray(ledger.directoryFences) || ledger.directoryFences.some((entry) => !entry || typeof entry !== "object" || !/^[a-f0-9]{64}$/.test(entry.principal_id) || typeof entry.source_active !== "boolean"))
        throw Error("CURRENT_DIRECTORY_AUTHORITY_REQUIRED");
      for (const entry of ledger.directoryFences)
        await db.query("INSERT INTO identity_recovery_fences(principal_id,source_active) VALUES($1,$2) ON CONFLICT(principal_id) DO UPDATE SET source_active=excluded.source_active,reauthorized=false", [entry.principal_id,entry.source_active]);
    }
    await db.query(
      "CREATE TEMP TABLE current_recovery_readers(workspace_id text,kind text,resource_id text,principal_id text) ON COMMIT DROP",
    );
    for (const r of ledger.readers)
      await db.query(
        "INSERT INTO current_recovery_readers VALUES($1,$2,$3,$4)",
        [r.workspace_id, r.kind, r.resource_id, r.principal_id],
      );
    await db.query(
      `DELETE FROM ${refreshExisting ? "operations_recovery_acl" : "resource_readers"} r WHERE NOT EXISTS(SELECT 1 FROM current_recovery_readers c WHERE c.workspace_id=r.workspace_id AND c.kind=r.kind AND c.resource_id=r.resource_id AND c.principal_id=r.principal_id)`,
    );
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
  // Access state is intentionally NOT a restored snapshot's authority to reopen the service.
  const quarantine = await pool.connect();
  try {
    await quarantine.query("BEGIN");
    await quarantine.query("SELECT pg_advisory_xact_lock($1)", [MUTATION_GATE]);
    await stageRecoveredTombstones(quarantine, ledger.tombstones);
    if (!refreshExisting) {
      await initializeRecoveryClassObservations(quarantine);
      await quarantine.query("DELETE FROM operations_recovery_acl");
      await quarantine.query(
        "INSERT INTO operations_recovery_acl SELECT workspace_id,kind,resource_id,principal_id FROM resource_readers",
      );
    }
    await quarantine.query("DELETE FROM resource_readers");
    await revokeHistoricalAuthority(quarantine);
    if (
      ledger.version === 1 &&
      (await quarantine.query("SELECT to_regclass('public.imports') AS t"))
        .rows[0].t &&
      (await quarantine.query("SELECT 1 FROM imports LIMIT 1")).rowCount
    )
      throw Error("CURRENT_IMPORT_REMOVAL_LEDGER_REQUIRED");
    if (ledger.version === 1 && (await quarantine.query(
      "SELECT 1 FROM operations_erased_artifacts WHERE artifact_kind='attachment-version' LIMIT 1",
    )).rowCount) throw Error("CURRENT_ARTIFACT_DELETION_LEDGER_REQUIRED");
    if (ledger.version >= 2) {
      if (!Array.isArray(ledger.erasedArtifacts))
        throw Error("CURRENT_ARTIFACT_DELETION_LEDGER_REQUIRED");
      // The current signed inventory is complete. An extra restored tombstone
      // must not acquire deletion authority merely by sharing a workspace.
      if ((await quarantine.query(
        "SELECT 1 FROM operations_erased_artifacts a WHERE NOT EXISTS(SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS ledger_entry(workspace_id text,artifact_kind text,artifact_id text) WHERE ledger_entry.workspace_id=a.workspace_id AND ledger_entry.artifact_kind=a.artifact_kind AND ledger_entry.artifact_id=a.artifact_id) LIMIT 1",
        [JSON.stringify(ledger.erasedArtifacts)],
      )).rowCount) throw Error("RECOVERY_ARTIFACT_LEDGER_CONFLICT");
      for (const artifact of ledger.erasedArtifacts) {
        const hasSize = Object.hasOwn(artifact, "purge_size");
        const hasCompletion = Object.hasOwn(artifact, "purge_completed");
        // Legacy ledgers have neither field. A completed host purge is
        // meaningful only for a single fully bound attachment.
        if (hasSize !== hasCompletion ||
            (hasCompletion && typeof artifact.purge_completed !== "boolean") ||
            (artifact.purge_completed && artifact.purge_size == null) ||
            (artifact.purge_size != null && (
              artifact.artifact_kind !== "attachment-version" ||
              !Number.isSafeInteger(artifact.purge_size) || artifact.purge_size < 1 ||
              artifact.purge_size > 5242880 || !attachmentLineageKey(artifact.purge_lineage) ||
              artifact.hashes.length !== 1 || !/^[a-f0-9]{64}$/.test(artifact.hashes[0])
            ))) throw Error("RECOVERY_ARTIFACT_LEDGER_CONFLICT");
      }
      for (const a of ledger.erasedArtifacts)
        if (
          (
            await quarantine.query("SELECT 1 FROM workspaces WHERE id=$1", [
              a.workspace_id,
            ])
          ).rowCount
        )
          if (
            !(
              await quarantine.query(
                "INSERT INTO operations_erased_artifacts AS a(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash,purge_lineage,purge_size,purge_completed) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(workspace_id,artifact_kind,artifact_id) DO UPDATE SET purge_completed=excluded.purge_completed WHERE a.hashes=excluded.hashes AND a.preview_hash=excluded.preview_hash AND a.approved_by=excluded.approved_by AND a.identity_hash IS NOT DISTINCT FROM excluded.identity_hash AND a.purge_lineage IS NOT DISTINCT FROM excluded.purge_lineage AND a.purge_size IS NOT DISTINCT FROM excluded.purge_size AND (NOT a.purge_completed OR excluded.purge_completed) RETURNING 1",
                [
                  a.workspace_id,
                  a.artifact_kind,
                  a.artifact_id,
                  JSON.stringify(a.hashes),
                  a.preview_hash,
                  a.approved_by,
                  a.identity_hash ?? null,
                  a.purge_lineage == null ? null : JSON.stringify(a.purge_lineage),
                  a.purge_size ?? null,
                  a.purge_completed ?? false,
                ],
              )
            ).rowCount
          )
            throw Error("RECOVERY_ARTIFACT_LEDGER_CONFLICT");
    }
    if (ledger.version >= 2) {
      if (!Array.isArray(ledger.legalHolds))
        throw Error("CURRENT_LEGAL_HOLDS_REQUIRED");
      // Recheck against the same locked transaction that replaces the rows.
      await assertRecoveryHoldContinuity(quarantine, ledger.legalHolds, !!backupIdentity);
      await retainArchivedClassMirrors(quarantine);
      await quarantine.query("DELETE FROM operations_legal_holds");
      for (const h of ledger.legalHolds) {
        // Older inactive records with ambiguous subjects cannot release a class.
        if (!h.active && hasMismatchedClassHoldTarget(h)) continue;
        if (
          (
            await quarantine.query("SELECT 1 FROM workspaces WHERE id=$1", [
              h.workspace_id,
            ])
          ).rowCount
        ) {
          await reconcileRecoveryClassHold(quarantine, h, !!backupIdentity);
          await quarantine.query(
            "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,active,placed_by) VALUES($1,$2,$3,$4,$5,$6)",
            [
              h.workspace_id,
              h.id,
              h.resource_kind,
              h.resource_id,
              h.active,
              h.placed_by,
            ],
          );
        }
      }
    }
    const sourceSyncTargets = await replaySourceSyncRetirements(quarantine,ledger.sourceSyncRetirements);
    if (ledger.version >= 2) {
      for (const workspaceId of new Set((ledger.erasedArtifacts ?? []).filter(a => ["draft","published-version","source-snapshot","attachment-version","runtime-answer","runtime-job"].includes(a.artifact_kind)).map(a => a.workspace_id)))
        if ((await quarantine.query("SELECT 1 FROM workspaces WHERE id=$1",[workspaceId])).rowCount)
          await replayRetentionTombstones(quarantine, workspaceId);
    }
    if (ledger.version >= 2 && !Array.isArray(ledger.erasureScopes))
      throw Error("CURRENT_ERASURE_SCOPE_LEDGER_REQUIRED");
    for (const workspaceId of new Set([
      ...ledger.tombstones
        .filter((t) => t.delete_content)
        .map((t) => t.workspace_id),
      ...(ledger.erasureScopes ?? []).map((s) => s.workspace_id),
      ...sourceSyncTargets.map(t=>t.workspaceId),
    ]))
      if (
        (
          await quarantine.query("SELECT 1 FROM workspaces WHERE id=$1", [
            workspaceId,
          ])
        ).rowCount
      )
        await replayProductErasure(
          quarantine,
          workspaceId,
          [
            ...ledger.tombstones
              .filter((t) => t.workspace_id === workspaceId && t.delete_content)
              .map((t) => ({ kind: t.resource_kind, id: t.resource_id })),
            ...(sourceSyncTargets.find(t=>t.workspaceId===workspaceId)?.sourceIds??[]).map(id=>({kind:"source" as const,id})),
          ],
          (ledger.erasureScopes ?? []).some(
            (s) => s.workspace_id === workspaceId && s.scope === "workspace",
          ),
        );
    await quarantine.query(
      "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,blob_hashes,allowed_readers,delete_content,approved_by) SELECT id,'restore-quarantine','source','__all__','[]','[]',false,'recovery-verifier' FROM workspaces ON CONFLICT DO NOTHING",
    );
    if (ledger.version >= 2) {
      if (!Array.isArray(ledger.nativeInputRemovals))
        throw Error("CURRENT_IMPORT_REMOVAL_LEDGER_REQUIRED");
      for (const removal of ledger.nativeInputRemovals)
        if (
          (
            await quarantine.query("SELECT 1 FROM workspaces WHERE id=$1", [
              removal.workspace_id,
            ])
          ).rowCount
        )
          await replayReleasedInputRemoval(quarantine, removal);
    }
    if (backupIdentity) {
      if (
        !/^[a-zA-Z0-9_-]{1,100}$/.test(backupIdentity.backupId) ||
        !/^\d+$/.test(backupIdentity.systemIdentifier) ||
        !/^[a-f0-9]{64}$/.test(backupIdentity.databaseSha256)
      )
        throw Error("INVALID_VERIFIED_BACKUP_IDENTITY");
      await quarantine.query(
        "INSERT INTO operations_recovery_releases(id,backup_id,source_database,source_system_identifier,policy_hash,preview_hash,operator_id,status,content_required) VALUES('restore-binding',$1,$2,$3,$5,$4,'restore-verifier','previewed',$6) ON CONFLICT(id) DO UPDATE SET backup_id=excluded.backup_id,source_database=excluded.source_database,source_system_identifier=excluded.source_system_identifier,preview_hash=excluded.preview_hash,policy_hash=excluded.policy_hash,status='previewed'",
        [
          backupIdentity.backupId,
          backupIdentity.database,
          backupIdentity.systemIdentifier,
          backupIdentity.databaseSha256,
          recoveryLedgerBinding(ledger.at, ledger.signingKeyId!),
          requireFiles,
        ],
      );
    }
    await quarantine.query("COMMIT");
  } catch (e) {
    await quarantine.query("ROLLBACK");
    throw e;
  } finally {
    quarantine.release();
  }
  const check = await pool.connect();
  let deletedHashes: string[];
  try { deletedHashes = [...await currentDeletedHashes(check)]; }
  finally { check.release(); }
  return {
    quarantined: true,
    requiresCurrentIdentityImport: true,
    deletedHashes,
  };
}
export async function assertOperationalStartup(pool: Pick<Pool, "query">) {
  if (
    (
      await pool.query(
        "SELECT 1 FROM operations_tombstones WHERE id='restore-quarantine' LIMIT 1",
      )
    ).rowCount
  )
    throw Error(
      "RESTORED_DATABASE_QUARANTINED_CURRENT_IDENTITY_IMPORT_REQUIRED",
    );
}
/** Reapply a freshly signed ledger to the SAME still-quarantined verified restore, preserving only saved∩current ACL. */
export async function refreshRestoredLedger(
  pool: Pool,
  ledger: RecoveryLedger,
  directory?: string,
) {
  // The lock spans several independently committed security fences. Keep its
  // session separate, including when the query pool itself has only one slot.
  const guard = new Client(pool.options);
  await guard.connect();
  try {
    await guard.query("SELECT pg_advisory_lock($1)",[RESTORE_FILES_GATE]);
    return await refreshUnderLock(pool,ledger,directory);
  } finally { await guard.end(); }
}
async function refreshUnderLock(pool:Pool,ledger: RecoveryLedger,directory?:string) {
  const name = (await pool.query("SELECT current_database() AS name")).rows[0]
    .name;
  if (
    !/^akh_ops_restore_[a-f0-9]{32}$/.test(name) ||
    (
      await pool.query(
        "SELECT 1 FROM operations_tombstones WHERE id='restore-quarantine' LIMIT 1",
      )
    ).rowCount === 0
  )
    throw Error("QUARANTINED_RESTORE_REQUIRED");
  const binding = (
    await pool.query(
      "SELECT * FROM operations_recovery_releases WHERE id='restore-binding'",
    )
  ).rows[0];
  if (!binding) throw Error("VERIFIED_BACKUP_BINDING_REQUIRED");
  const age = Date.now() - Date.parse(ledger.at);
  if (!Number.isFinite(age) || age < -60000 || age > 900000)
    throw Error("RECOVERY_LEDGER_STALE_OR_INVALID");
  if (
    !ledger.source ||
    ledger.source.database !== binding.source_database ||
    ledger.source.systemIdentifier !== binding.source_system_identifier
  )
    throw Error("RECOVERY_LEDGER_SOURCE_MISMATCH");
  const previousLedger = parseRecoveryLedgerBinding(binding.policy_hash);
  if (previousLedger && Date.parse(ledger.at) < Date.parse(previousLedger.at))
    throw Error("RECOVERY_LEDGER_ROLLBACK");
  const result = await secureRestoredDatabase(
    pool,
    ledger,
    {
      backupId: binding.backup_id,
      database: binding.source_database,
      systemIdentifier: binding.source_system_identifier,
      databaseSha256: binding.preview_hash,
    },
    true,
  );
  const guard=await pool.connect();
  try {
    await guard.query("BEGIN");
    await guard.query("SELECT pg_advisory_xact_lock($1)",[MUTATION_GATE]);
    await checkBoundContent(guard, "replay", directory);
    await guard.query("COMMIT");
  } catch(e) { await guard.query("ROLLBACK"); throw e; } finally {guard.release();}
  return result;
}
