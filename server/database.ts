import type { Pool, PoolClient } from "pg";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { acquireSharedMutationGate } from "./operations/gate.ts";

// Exact released definitions. A lookalike with another body, owner or
// execution context is never rewritten; recovery remains quarantined.
const recoveryTriggerBodies = [
  "79035eb747c64ea44185ce729ce610e74fa6a0487449fcf9d177b49fccbb5c81",
  "d4d9a076ca6d71dd8538e8fc17b38edfcb9f3ca34f882c2794a72b61b554020c",
];
const recoveryRedactionBodies = [
  "47ed15746611845c0e301d48615b316b78be6d07694c412a37237506b94ba5aa",
  "77bd0fb2e7b5df1d4afcaea75981c23bcae2ae3077b478d28c91a4e72f68ac22",
];
async function restrictedRecoverySignatures(db: Pick<PoolClient, "query">) {
  const candidates = await db.query(`SELECT
    CASE WHEN p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override'
      THEN pg_catalog.format('%I.%I()',n.nspname,p.proname)
      ELSE pg_catalog.format('%I.%I(text,tid,jsonb)',n.nspname,p.proname) END AS signature,
    p.proowner OPERATOR(pg_catalog.=) current_user::pg_catalog.regrole AS owned,
    p.prokind OPERATOR(pg_catalog.=) 'f' AND p.prosecdef
      AND p.prolang OPERATOR(pg_catalog.=) (SELECT oid FROM pg_catalog.pg_language WHERE lanname OPERATOR(pg_catalog.=) 'plpgsql') AND
      CASE WHEN p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override' THEN
        p.prorettype OPERATOR(pg_catalog.=) 'pg_catalog.trigger'::pg_catalog.regtype AND p.proconfig OPERATOR(pg_catalog.=) ARRAY['search_path=pg_catalog']::pg_catalog.text[]
        AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') OPERATOR(pg_catalog.=) ANY($1::pg_catalog.text[])
      ELSE p.prorettype OPERATOR(pg_catalog.=) 'pg_catalog.void'::pg_catalog.regtype AND p.proconfig OPERATOR(pg_catalog.=) ARRAY['search_path=pg_catalog, public']::pg_catalog.text[]
        AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') OPERATOR(pg_catalog.=) ANY($2::pg_catalog.text[]) END AS authentic
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
    WHERE ((p.proname OPERATOR(pg_catalog.=) 'identity_recovery_revoke_override' AND p.pronargs OPERATOR(pg_catalog.=) 0)
      OR (p.proname OPERATOR(pg_catalog.=) 'operations_privileged_product_redaction' AND p.proargtypes OPERATOR(pg_catalog.=) '25 27 3802'::pg_catalog.oidvector))
      AND pg_catalog.left(n.nspname,3) OPERATOR(pg_catalog.<>) 'pg_' AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema'
    ORDER BY n.nspname,p.proname`, [recoveryTriggerBodies,recoveryRedactionBodies]);
  if (candidates.rows.some(row => !row.owned || !row.authentic))
    throw Error("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
  return candidates.rows.map(row => row.signature as string);
}

/** After migration both functions must exist in the actual installation schema;
 * search-path fallback to another schema is not evidence of a complete restore. */
async function assertRequiredRecoveryFunctions(db: Pick<PoolClient, "query">) {
  const result = await db.query(`SELECT pg_catalog.current_schema() AS installation,
    CASE WHEN pg_catalog.current_schema() IS NULL THEN false ELSE
      pg_catalog.to_regprocedure(pg_catalog.format('%I.identity_recovery_revoke_override()',pg_catalog.current_schema())) IS NOT NULL
      AND pg_catalog.to_regprocedure(pg_catalog.format('%I.operations_privileged_product_redaction(text,tid,jsonb)',pg_catalog.current_schema())) IS NOT NULL
    END AS present`);
  if (!result.rows[0].present) throw Error("RECOVERY_FUNCTION_MISSING");
}

/** The signed fence is ineffective if either normal-update trigger was lost,
 * disabled or rebound in a partial restore. */
async function assertRequiredRecoveryTriggers(db: Pick<PoolClient, "query">) {
  const result = await db.query(`SELECT pg_catalog.count(*)::int AS valid
    FROM (VALUES ('access_principals','identity_recovery_principal_revoke','active'),
                 ('identity_event_subjects','identity_recovery_subject_revoke','manual_disabled')) AS required(table_name,trigger_name,column_name)
    JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) pg_catalog.current_schema()
    JOIN pg_catalog.pg_class c ON c.relnamespace OPERATOR(pg_catalog.=) n.oid AND c.relname OPERATOR(pg_catalog.=) required.table_name AND c.relkind OPERATOR(pg_catalog.=) ANY(ARRAY['r','p']::pg_catalog."char"[])
    JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) c.oid AND a.attname OPERATOR(pg_catalog.=) required.column_name AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_trigger t ON t.tgrelid OPERATOR(pg_catalog.=) c.oid AND t.tgname OPERATOR(pg_catalog.=) required.trigger_name
    WHERE NOT t.tgisinternal AND t.tgenabled OPERATOR(pg_catalog.=) ANY(ARRAY['O','A']::pg_catalog."char"[]) AND t.tgtype OPERATOR(pg_catalog.=) 17
      AND t.tgqual IS NULL AND t.tgnargs OPERATOR(pg_catalog.=) 0 AND t.tgattr::pg_catalog.text OPERATOR(pg_catalog.=) a.attnum::pg_catalog.text
      AND t.tgfoid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure(pg_catalog.format('%I.identity_recovery_revoke_override()',pg_catalog.current_schema()))`);
  if (result.rows[0].valid !== 2) throw Error("RECOVERY_TRIGGER_UNSAFE");
}

/** A no-acl restore resets PUBLIC EXECUTE, including in private schemas. */
export async function revokePublicRecoveryDefiners(db: Pick<PoolClient, "query">) {
  for (const signature of await restrictedRecoverySignatures(db)) {
    const exists = (await db.query("SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS present", [signature])).rows[0].present;
    if (!exists) continue;
    // The identifier is either formatted by PostgreSQL %I or fixed above.
    await db.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
    const unsafe = await db.query(`SELECT 1 FROM pg_catalog.pg_proc p CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a WHERE p.oid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure($1) AND a.grantee OPERATOR(pg_catalog.=) 0 AND a.privilege_type OPERATOR(pg_catalog.=) 'EXECUTE'`, [signature]);
    if (unsafe.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
  }
}

/** Retained restores must not be promoted with additional function executors.
 * The provisioned app role has only the non-delegable redaction grant. */
export async function assertRestrictedRecoveryDefinerAcl(db: Pick<PoolClient, "query">, requireInstalled = true) {
  const signatures = await restrictedRecoverySignatures(db);
  if (requireInstalled) await assertRequiredRecoveryFunctions(db);
  for (const signature of signatures) {
    const unsafe = await db.query(`SELECT 1 FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
      LEFT JOIN pg_catalog.pg_roles r ON r.oid OPERATOR(pg_catalog.=) a.grantee
      WHERE p.oid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure($1) AND a.privilege_type OPERATOR(pg_catalog.=) 'EXECUTE'
        AND a.grantee OPERATOR(pg_catalog.<>) p.proowner
        AND NOT ($1 OPERATOR(pg_catalog.=) 'public.operations_privileged_product_redaction(text,tid,jsonb)'
          AND coalesce(r.rolname OPERATOR(pg_catalog.=) 'knowledge_app',false) AND NOT a.is_grantable)`, [signature]);
    if (unsafe.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
    const members = await db.query(`SELECT 1 FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_auth_members m ON m.roleid OPERATOR(pg_catalog.=) p.proowner OR (
        $1 OPERATOR(pg_catalog.=) 'public.operations_privileged_product_redaction(text,tid,jsonb)' AND
        m.roleid OPERATOR(pg_catalog.=) (SELECT oid FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'knowledge_app') AND
        EXISTS (SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
          WHERE a.grantee OPERATOR(pg_catalog.=) m.roleid AND a.privilege_type OPERATOR(pg_catalog.=) 'EXECUTE'))
      WHERE p.oid OPERATOR(pg_catalog.=) pg_catalog.to_regprocedure($1) LIMIT 1`, [signature]);
    if (members.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
  }
  if (requireInstalled) await assertRequiredRecoveryTriggers(db);
}

const migrationDirectory = new URL("./migrations/", import.meta.url);
async function migrationManifest() {
  const names = (await readdir(migrationDirectory)).filter(name => /^\d+-.*\.sql$/.test(name));
  return Promise.all(names.map(async name => ({
    version: Number(name.split("-")[0]),
    hash: createHash("sha256").update(await readFile(new URL(name, migrationDirectory))).digest("hex"),
  })));
}
let manifest: ReturnType<typeof migrationManifest> | undefined;

/** Compare live DB state each time. The release image's local SQL files are immutable. */
export async function assertSchemaCurrent(
  pool: Pick<Pool, "query">, checkQuarantine = false,
): Promise<void> {
  try {
    const expected = await (manifest ??= migrationManifest());
    const filter = checkQuarantine
      ? " WHERE NOT EXISTS (SELECT 1 FROM operations_tombstones WHERE id='restore-quarantine')"
      : "";
    const query = {
      text: "SELECT version,hash FROM schema_migrations" + filter + " LIMIT $1",
      values: [expected.length + 1], query_timeout: 1500,
    };
    const actual = await pool.query(query);
    if (
      actual.rows.length !== expected.length ||
      expected.some(
        (item) =>
          !actual.rows.some(
            (row) => row.version === item.version && row.hash === item.hash,
          ),
      )
    )
      throw Error("SCHEMA_NOT_CURRENT");
  } catch {
    throw Error("SCHEMA_NOT_CURRENT");
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(720291)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(version integer PRIMARY KEY, hash text NOT NULL)",
    );
    const directory = new URL("./migrations/", import.meta.url);
    for (const name of (await readdir(directory))
      .filter((n) => /^\d+-.*\.sql$/.test(n))
      .sort()) {
      const version = Number(name.split("-")[0]);
      const sql = await readFile(new URL(name, directory), "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      const previous = await db.query(
        "SELECT hash FROM schema_migrations WHERE version=$1",
        [version],
      );
      if (previous.rowCount && previous.rows[0].hash !== hash)
        throw Error("Migration checksum mismatch");
      if (!previous.rowCount) {
        if (version === 10) {
          // Capture before the released transition removes session evidence. The
          // transaction-local table cannot be reconstructed from post-upgrade FK rows.
          const old = await db.query(
            "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='access_principals' AND column_name='enabled'",
          );
          if (old.rowCount) {
            await db.query(
              "LOCK TABLE memberships,runtime_sessions,access_principals IN SHARE ROW EXCLUSIVE MODE",
            );
            await db.query(`CREATE TEMP TABLE legacy_preupgrade_memberships ON COMMIT DROP AS
            SELECT m.workspace_id,m.principal_id,m.role,min(s.subject) AS subject
            FROM memberships m JOIN runtime_sessions s ON s.workspace_id=m.workspace_id AND s.principal_id=m.principal_id
            JOIN access_principals p ON p.id=m.principal_id AND p.enabled
            GROUP BY m.workspace_id,m.principal_id,m.role HAVING count(DISTINCT s.subject)=1`);
          }
        }
        await db.query(sql);
        await db.query("INSERT INTO schema_migrations VALUES($1,$2)", [
          version,
          hash,
        ]);
      }
    }
    // Re-run even when all migration checksums were already present.
    await revokePublicRecoveryDefiners(db);
    await assertRequiredRecoveryFunctions(db);
    const { rows } = await db.query("SELECT current_user AS role");
    if (rows[0].role === "knowledge_migrator") {
      const grants = await readFile(new URL("./runtime/database-roles.sql", import.meta.url), "utf8");
      await db.query(grants);
    }
    await assertRequiredRecoveryTriggers(db);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}
export async function transaction<T>(
  pool: Pool,
  workspaceId: string,
  operation: (client: PoolClient) => Promise<T>,
  usage?: { principalId: string; operation: string },
  workspaceLock: "exclusive" | "shared" = "exclusive",
): Promise<T> {
  const db = await pool.connect();
  const start = performance.now();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '15s'");
    await acquireSharedMutationGate(db);
    const workspace = await db.query(
      workspaceLock === "shared"
        ? "SELECT id FROM workspaces WHERE id=$1 FOR SHARE"
        : "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE",
      [workspaceId],
    );
    if (!workspace.rowCount) throw Error("NOT_FOUND");
    const result = await operation(db);
    if (usage)
      await db.query(
        "INSERT INTO usage_events(workspace_id,principal_id,operation,succeeded,duration_ms) VALUES($1,$2,$3,true,$4)",
        [
          workspaceId,
          usage.principalId,
          usage.operation,
          performance.now() - start,
        ],
      );
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    if (usage) {
      try {
        // Record only known members, not untrusted identities or arbitrary workspace names.
        await db.query(
          "INSERT INTO usage_events(workspace_id,principal_id,operation,succeeded,duration_ms) SELECT workspace_id,principal_id,$3,false,$4 FROM memberships WHERE workspace_id=$1 AND principal_id=$2",
          [
            workspaceId,
            usage.principalId,
            usage.operation,
            performance.now() - start,
          ],
        );
      } catch {
        throw Error("USAGE_UNAVAILABLE");
      }
    }
    throw error;
  } finally {
    db.release();
  }
}
