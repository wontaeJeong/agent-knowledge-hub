import type { Pool, PoolClient } from "pg";
import { MUTATION_GATE } from "./gate";
import { z } from "zod";
import { join } from "node:path";
import { readdir, unlink, lstat } from "node:fs/promises";
import {
  directoryIdentity,
  durableDirectory,
  verifiedCasFile,
  sha256Pattern,
} from "./file-identity";
import { retiredAttachmentRetainsHash } from "../retention/legal-holds";
import {
  backupReferenceRows,
  hashHasLiveReference,
} from "../../scripts/k8s/operations-storage-graph.mjs";

export const RESTORE_FILES_GATE = 822029;
const hash = z.string().regex(sha256Pattern);
const bindingSchema = z
  .object({
    root: z.string(),
    device: z.string(),
    inode: z.string(),
    targetDatabase: z.string(),
    targetSystem: z.string(),
    backupId: z.string(),
    databaseSha256: hash,
    files: z
      .array(
        z.object({ sha256: hash, size: z.number().int().min(1).max(5242880) }),
      )
      .max(100000),
  })
  .strict();
type Binding = z.infer<typeof bindingSchema>;

export async function currentDeletedHashes(db: PoolClient) {
  const erased = await db.query(`WITH erased AS (
    SELECT value AS hash FROM operations_tombstones t CROSS JOIN LATERAL jsonb_array_elements_text(t.blob_hashes) WHERE t.delete_content
    UNION SELECT value AS hash FROM operations_erased_artifacts a CROSS JOIN LATERAL jsonb_array_elements_text(a.hashes)
  ) SELECT hash FROM erased WHERE NOT EXISTS (SELECT 1 FROM operations_erased_artifacts p
    WHERE p.artifact_kind='attachment-version' AND NOT p.purge_completed AND p.hashes ? erased.hash)`);
  const result = new Set<string>();
  for (const { hash } of erased.rows)
    if (!(await hashHasLiveReference(db, hash))) result.add(hash);
  return result;
}
async function restoreRow(db: PoolClient, lock: "read" | "for-update") {
  const row = (
    await db.query(`SELECT b.*,current_database() AS target_database,
    (SELECT system_identifier::text FROM pg_control_system()) AS target_system
    FROM operations_recovery_releases b WHERE b.id='restore-binding'${lock === "for-update" ? " FOR UPDATE" : ""}`)
  ).rows[0];
  if (
    !row ||
    row.status !== "previewed" ||
    !/^akh_ops_restore_[a-f0-9]{32}$/.test(row.target_database)
  )
    throw Error("VERIFIED_BACKUP_BINDING_REQUIRED");
  return row;
}
async function inspect(db: PoolClient, b: Binding, reconcile: boolean) {
  if (!/\/akh-verified-restore-[a-zA-Z0-9]+\/content$/.test(b.root))
    throw Error("UNSAFE_RESTORE_CONTENT_ROOT");
  const actual = await directoryIdentity(b.root);
  if (
    actual.device !== b.device ||
    actual.inode !== b.inode ||
    ((await lstat(b.root)).mode & 0o077) !== 0
  )
    throw Error("RESTORE_CONTENT_ROOT_MISMATCH");
  const original = new Map(b.files.map((file) => [file.sha256, file.size]));
  if (original.size !== b.files.length)
    throw Error("RESTORE_MANIFEST_CONFLICT");
  const deleted = await currentDeletedHashes(db);
  const required = await backupReferenceRows(db);
  for (const ref of required)
    if (original.get(ref.sha256) !== ref.size)
      throw Error("RESTORED_BLOB_MISSING");
  const remove: string[] = [];
  for (const name of await readdir(b.root)) {
    if (name === ".akh-purge-proofs") {
      const journal = join(b.root, name);
      await directoryIdentity(journal);
      if ((await lstat(journal)).mode & 0o077)
        throw Error("UNSAFE_PURGE_WITNESS_ROOT");
      continue;
    }
    if (!original.has(name)) throw Error("RESTORE_CONTENT_FILE_UNBOUND");
  }
  // Validate every sibling first. An incomplete, held or misplaced recovery
  // directory never authorizes changing an unrelated plaintext file.
  for (const [sha, size] of original) {
    const present = await verifiedCasFile(b.root, sha, size);
    if (!deleted.has(sha)) {
      if (!present) throw Error("RESTORED_BLOB_MISSING");
    } else if (present) {
      if (!reconcile) throw Error("RESTORE_CONTENT_REPLAY_REQUIRED");
      if (await retiredAttachmentRetainsHash(db, sha, true))
        throw Error("RESTORE_CONTENT_HELD");
      remove.push(sha);
    }
  }
  for (const sha of remove) {
    const current = await directoryIdentity(b.root);
    if (current.device !== b.device || current.inode !== b.inode)
      throw Error("RESTORE_CONTENT_ROOT_MISMATCH");
    if (await verifiedCasFile(b.root, sha, original.get(sha)!))
      await unlink(join(b.root, sha));
  }
  await durableDirectory(b.root);
}
export async function rejectHeldArchiveExclusions(
  db: PoolClient,
  available: Map<string, number>,
  deleted: string[],
) {
  for (const hash of deleted)
    if (
      available.has(hash) &&
      (await retiredAttachmentRetainsHash(db, hash, true))
    )
      throw Error("RESTORE_CONTENT_HELD");
}
/** Destructive operations on retained roots must use their original verified
 * manifest as a ceiling even after a new policy was imported. */
export async function boundPurgeFile(
  db: PoolClient,
  root: string,
  hash: string,
) {
  const row = await restoreRow(db, "for-update");
  const b = bindingSchema.parse(row.content_binding);
  const identity = await directoryIdentity(root);
  if (
    b.root !== root ||
    b.device !== identity.device ||
    b.inode !== identity.inode ||
    b.targetDatabase !== row.target_database ||
    b.targetSystem !== row.target_system ||
    b.backupId !== row.backup_id ||
    b.databaseSha256 !== row.preview_hash
  )
    throw Error("RESTORE_CONTENT_ROOT_MISMATCH");
  const file = b.files.find((entry) => entry.sha256 === hash);
  if (!file) throw Error("RESTORE_CONTENT_FILE_UNBOUND");
  await verifiedCasFile(root, hash, file.size);
}
export async function checkBoundContent(
  db: PoolClient,
  operation: "backup" | "release" | "replay",
  directory?: string,
) {
  // Both backup writers hold the file and mutation gates through archive creation.
  // Release and replay also lock the binding row in their mutation transaction.
  const row = await restoreRow(db, operation === "backup" ? "read" : "for-update");
  const reconcile = operation === "replay";
  if (!row.content_required) throw Error("RESTORE_CONTENT_BINDING_REQUIRED");
  const binding = bindingSchema.safeParse(row.content_binding);
  if (!binding.success || (!reconcile && !row.content_verified))
    throw Error("RESTORE_CONTENT_BINDING_REQUIRED");
  const b = binding.data;
  if (
    (directory !== undefined && directory !== b.root) ||
    b.targetDatabase !== row.target_database ||
    b.targetSystem !== row.target_system ||
    b.backupId !== row.backup_id ||
    b.databaseSha256 !== row.preview_hash
  )
    throw Error("RESTORE_CONTENT_ROOT_MISMATCH");
  await inspect(db, b, reconcile);
  if (reconcile)
    await db.query(
      "UPDATE operations_recovery_releases SET content_verified=true WHERE id='restore-binding'",
    );
}
export async function bindExtractedContent(
  pool: Pool,
  root: string,
  files: Map<string, number>,
) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock($1)", [RESTORE_FILES_GATE]);
    await db.query("SELECT pg_advisory_xact_lock($1)", [MUTATION_GATE]);
    const row = await restoreRow(db, "for-update");
    if (!row.content_required || row.content_binding)
      throw Error("RESTORE_CONTENT_ALREADY_BOUND");
    const b = bindingSchema.parse({
      ...(await directoryIdentity(root)),
      targetDatabase: row.target_database,
      targetSystem: row.target_system,
      backupId: row.backup_id,
      databaseSha256: row.preview_hash,
      files: [...files].map(([sha256, size]) => ({ sha256, size })),
    });
    await inspect(db, b, false);
    await db.query(
      "UPDATE operations_recovery_releases SET content_binding=$1,content_verified=true WHERE id='restore-binding'",
      [JSON.stringify(b)],
    );
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
