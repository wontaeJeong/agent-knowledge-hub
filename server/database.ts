import type { Pool, PoolClient } from "pg";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { acquireSharedMutationGate } from "./operations/gate.ts";

/** Restores with --no-acl recreate SECURITY DEFINER functions with PUBLIC
 * EXECUTE. Revoke and verify before a recovered database can be promoted. */
export async function revokePublicRecoveryDefiners(db: Pick<PoolClient, "query">) {
  for (const signature of [
    "public.identity_recovery_revoke_override()",
    "public.operations_privileged_product_redaction(text,tid,jsonb)",
  ]) {
    const exists = (await db.query("SELECT to_regprocedure($1) IS NOT NULL AS present", [signature])).rows[0].present;
    if (!exists) continue;
    // Both identifiers are fixed above, not caller-controlled SQL.
    await db.query(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
    const unsafe = await db.query(`SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=to_regprocedure($1) AND a.grantee=0 AND a.privilege_type='EXECUTE'`, [signature]);
    if (unsafe.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
  }
}

/** Retained restores must not be promoted with additional function executors.
 * The provisioned app role has only the non-delegable redaction grant. */
export async function assertRestrictedRecoveryDefinerAcl(db: Pick<PoolClient, "query">) {
  for (const signature of [
    "public.identity_recovery_revoke_override()",
    "public.operations_privileged_product_redaction(text,tid,jsonb)",
  ]) {
    const unsafe = await db.query(`SELECT 1 FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      LEFT JOIN pg_roles r ON r.oid=a.grantee
      WHERE p.oid=to_regprocedure($1) AND a.privilege_type='EXECUTE'
        AND a.grantee<>p.proowner
        AND NOT ($1='public.operations_privileged_product_redaction(text,tid,jsonb)'
          AND coalesce(r.rolname='knowledge_app',false) AND NOT a.is_grantable)`, [signature]);
    if (unsafe.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
    // Any member can inherit or SET ROLE into a privileged function owner or
    // the app executor. A single direct edge also catches longer role chains.
    const members = await db.query(`SELECT 1 FROM pg_proc p
      JOIN pg_auth_members m ON m.roleid=p.proowner OR (
        $1='public.operations_privileged_product_redaction(text,tid,jsonb)' AND
        m.roleid=(SELECT oid FROM pg_roles WHERE rolname='knowledge_app') AND
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          WHERE a.grantee=m.roleid AND a.privilege_type='EXECUTE'))
      WHERE p.oid=to_regprocedure($1) LIMIT 1`, [signature]);
    if (members.rowCount) throw Error("RECOVERY_FUNCTION_ACL_UNSAFE");
  }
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
    const { rows } = await db.query("SELECT current_user AS role");
    if (rows[0].role === "knowledge_migrator") {
      const grants = await readFile(new URL("./runtime/database-roles.sql", import.meta.url), "utf8");
      await db.query(grants);
    }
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
