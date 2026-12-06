import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { fixture } from "../test-support";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
  assertOperationalStartup,
} from "./recovery";
import { runTestPgTool as run } from "./test-pg-tools";

test("a simulated pre-directory backup migrates under quarantine using a current v3 ledger", async () => {
  const f = await fixture();
  const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const key = "synthetic-migration-key".repeat(4),
    signing = "independent-synthetic-migration".repeat(4);
  let restored: Pool | undefined,
    created = false;
  try {
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, key, signing),
      key,
      signing,
    );
    const source = (
      await f.pool.query(
        "SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system",
      )
    ).rows[0];
    // This is the test runner's unique synthetic DB. Remove only the later
    // migrations to model a dump predating directory and audience support.
    await f.pool.query(
      "DROP FUNCTION identity_recovery_revoke_override() CASCADE",
    );
    await f.pool.query("DROP TABLE identity_recovery_fences");
    await f.pool.query(
      "DROP FUNCTION revoke_disabled_audience_identity() CASCADE",
    );
    await f.pool.query(
      "DROP TABLE workflow_audience_sessions,workflow_audience_publications",
    );
    await f.pool.query("DROP FUNCTION identity_event_manual_fence() CASCADE");
    await f.pool.query(
      "DROP TABLE identity_event_receipts,identity_event_memberships,identity_event_subjects,identity_event_connections",
    );
    await f.pool.query(
      "DELETE FROM schema_migrations WHERE version IN (158,159,160,161,163)",
    );
    const dump = run(["pg_dump", "-U", "knowledge", "-d", source.name, "-Fc"]);
    run(["createdb", "-U", "knowledge", database]);
    created = true;
    run(
      [
        "pg_restore",
        "-U",
        "knowledge",
        "--no-owner",
        "--no-acl",
        "--exit-on-error",
        "-d",
        database,
      ],
      dump,
    );
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = "/" + database;
    restored = new Pool({ connectionString: url.href });
    await secureRestoredDatabase(restored, ledger, {
      backupId: "simulated-old-backup",
      database: source.name,
      systemIdentifier: source.system,
      databaseSha256: createHash("sha256").update(dump).digest("hex"),
    });
    expect(
      (
        await restored.query(
          "SELECT version FROM schema_migrations WHERE version IN (158,159,160,161,163) ORDER BY version",
        )
      ).rows.map((r) => r.version),
    ).toEqual([158, 159, 160, 161, 163]);
    expect(
      (await restored.query("SELECT count(*) FROM identity_recovery_fences"))
        .rows[0].count,
    ).toBe("0");
    const publicFunctions = await restored.query(
      `SELECT p.proname FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid IN(to_regprocedure('public.identity_recovery_revoke_override()'),to_regprocedure('public.operations_privileged_product_redaction(text,tid,jsonb)')) AND a.grantee=0 AND a.privilege_type='EXECUTE'`,
    );
    expect(publicFunctions.rowCount).toBe(0);
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
  } finally {
    await restored?.end();
    if (created) run(["dropdb", "-U", "knowledge", database]);
    await f.pool.end();
  }
}, 30000);
