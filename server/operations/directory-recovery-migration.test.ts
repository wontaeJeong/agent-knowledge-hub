import { test, expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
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

test.each([
  "identity_recovery_revoke_override()",
  "operations_privileged_product_redaction(text,tid,jsonb)",
])("recorded migration with missing %s fails closed", async (signature) => {
  const f = await fixture();
  const renamed = "akh_missing_" + randomUUID().replaceAll("-", "");
  const originalName = signature.slice(0, signature.indexOf("("));
  const argumentsPart = signature.slice(signature.indexOf("("));
  try {
    // Only the test runner's UUID database is changed; restore the name in
    // finally. Renaming models a partial restore without dropping objects.
    await f.pool.query(`ALTER FUNCTION public.${signature} RENAME TO "${renamed}"`);
    const { assertRestrictedRecoveryDefinerAcl, migrate } = await import("../database");
    await expect(assertRestrictedRecoveryDefinerAcl(f.pool)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
    await expect(migrate(f.pool)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
    const roleSql = await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8");
    await expect(f.pool.query(roleSql)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
  } finally {
    await f.pool.query(`ALTER FUNCTION public."${renamed}"${argumentsPart} RENAME TO "${originalName}"`);
    await f.pool.end();
  }
}, 30000);

test("required function check uses the installed schema, not a public fallback", async () => {
  const f = await fixture(), schema = "akh_installed_" + randomUUID().replaceAll("-", "");
  const scoped = new Pool({ connectionString: process.env.TEST_DATABASE_URL!, options: `-c search_path=${schema},public` });
  try {
    await f.pool.query(`CREATE SCHEMA "${schema}"`);
    await f.pool.query(`CREATE TABLE "${schema}".schema_migrations AS TABLE public.schema_migrations`);
    await f.pool.query(`ALTER TABLE "${schema}".schema_migrations ADD PRIMARY KEY(version)`);
    for (const [signature, prefix] of [
      ["public.identity_recovery_revoke_override()", "identity_recovery_revoke_override("],
      ["public.operations_privileged_product_redaction(text,tid,jsonb)", "operations_privileged_product_redaction("],
    ]) {
      const canonical = (await f.pool.query("SELECT pg_get_functiondef($1::regprocedure) AS sql", [signature])).rows[0].sql as string;
      const clone = canonical.replace(`public.${prefix}`, `"${schema}".${prefix}`);
      if (clone === canonical) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await f.pool.query(clone);
      const local = signature.replace("public.", `"${schema}".`);
      await f.pool.query(`REVOKE ALL ON FUNCTION ${local} FROM PUBLIC`);
    }
    await f.pool.query(`CREATE TABLE "${schema}".access_principals(id text,active boolean)`);
    await f.pool.query(`CREATE TABLE "${schema}".identity_event_subjects(principal_id text,manual_disabled boolean)`);
    await f.pool.query(`CREATE TRIGGER identity_recovery_principal_revoke AFTER UPDATE OF active ON "${schema}".access_principals FOR EACH ROW EXECUTE FUNCTION "${schema}".identity_recovery_revoke_override()`);
    await f.pool.query(`CREATE TRIGGER identity_recovery_subject_revoke AFTER UPDATE OF manual_disabled ON "${schema}".identity_event_subjects FOR EACH ROW EXECUTE FUNCTION "${schema}".identity_recovery_revoke_override()`);
    const { assertRestrictedRecoveryDefinerAcl, migrate } = await import("../database");
    await expect(assertRestrictedRecoveryDefinerAcl(scoped)).resolves.toBeUndefined();
    await f.pool.query(`ALTER FUNCTION "${schema}".identity_recovery_revoke_override() RENAME TO missing_synthetic`);
    await expect(assertRestrictedRecoveryDefinerAcl(scoped)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
    await expect(migrate(scoped)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
    const roleSql = await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8");
    await expect(scoped.query(roleSql)).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
  } finally {
    await scoped.end();
    await f.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await f.pool.end();
  }
}, 30000);

test.each([
  "identity_recovery_revoke_override()",
  "operations_privileged_product_redaction(text,tid,jsonb)",
])("partial dump missing %s remains quarantined", async (signature) => {
  const f = await fixture(), database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const renamed = "akh_missing_" + randomUUID().replaceAll("-", "");
  const originalName = signature.slice(0, signature.indexOf("("));
  const argumentsPart = signature.slice(signature.indexOf("("));
  const key = "synthetic-partial-ledger".repeat(4), signing = "synthetic-partial-signing".repeat(4);
  let restored: Pool | undefined, created = false, renamedFunction = false;
  try {
    const source = (await f.pool.query("SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system")).rows[0];
    const ledger = readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    await f.pool.query(`ALTER FUNCTION public.${signature} RENAME TO "${renamed}"`);
    renamedFunction = true;
    const dump = run(["pg_dump","-U","knowledge","-d",source.name,"-Fc"]);
    await f.pool.query(`ALTER FUNCTION public."${renamed}"${argumentsPart} RENAME TO "${originalName}"`);
    renamedFunction = false;
    run(["createdb","-U","knowledge",database]);
    created = true;
    run(["pg_restore","-U","knowledge","--no-owner","--no-acl","--exit-on-error","-d",database],dump);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = "/" + database;
    restored = new Pool({connectionString:url.href});
    await expect(secureRestoredDatabase(restored,ledger,{
      backupId:"synthetic-partial",database:source.name,systemIdentifier:source.system,
      databaseSha256:createHash("sha256").update(dump).digest("hex"),
    })).rejects.toThrow("RECOVERY_FUNCTION_MISSING");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
  } finally {
    if (renamedFunction) await f.pool.query(`ALTER FUNCTION public."${renamed}"${argumentsPart} RENAME TO "${originalName}"`);
    await restored?.end();
    if (created) run(["dropdb","-U","knowledge",database]);
    await f.pool.end();
  }
},30000);

test.each([
  ["access_principals", "identity_recovery_principal_revoke", "active"],
  ["identity_event_subjects", "identity_recovery_subject_revoke", "manual_disabled"],
] as const)("recorded migration requires an enabled correctly bound trigger on %s", async (table, trigger, column) => {
  const f = await fixture(), suffix = randomUUID().replaceAll("-", "");
  const saved = `akh_saved_${suffix}`, forged = `akh_forged_${suffix}`;
  let renamed = false, forgedTrigger = false, disabled = false;
  try {
    const { assertRestrictedRecoveryDefinerAcl, migrate } = await import("../database");
    await f.pool.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`);
    disabled = true;
    await expect(assertRestrictedRecoveryDefinerAcl(f.pool)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    await expect(migrate(f.pool)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    await f.pool.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
    disabled = false;
    await f.pool.query(`ALTER TRIGGER ${trigger} ON public.${table} RENAME TO ${saved}`);
    renamed = true;
    await expect(assertRestrictedRecoveryDefinerAcl(f.pool)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    await f.pool.query(`CREATE FUNCTION public.${forged}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
    await f.pool.query(`CREATE TRIGGER ${trigger} AFTER UPDATE OF ${column} ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.${forged}()`);
    forgedTrigger = true;
    await expect(assertRestrictedRecoveryDefinerAcl(f.pool)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    const roleSql = await readFile(new URL("../runtime/database-roles.sql", import.meta.url), "utf8");
    await expect(f.pool.query(roleSql)).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
  } finally {
    if (disabled) await f.pool.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
    if (forgedTrigger) await f.pool.query(`DROP TRIGGER ${trigger} ON public.${table}`);
    if (renamed) await f.pool.query(`ALTER TRIGGER ${saved} ON public.${table} RENAME TO ${trigger}`);
    await f.pool.query(`DROP FUNCTION IF EXISTS public.${forged}()`);
    await f.pool.end();
  }
}, 30000);

test.each([
  ["access_principals", "identity_recovery_principal_revoke"],
  ["identity_event_subjects", "identity_recovery_subject_revoke"],
] as const)("dump with a disabled recovery trigger on %s remains quarantined", async (table, trigger) => {
  const f = await fixture(), database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const key = "synthetic-disabled-ledger".repeat(4), signing = "synthetic-disabled-signing".repeat(4);
  let restored: Pool | undefined, created = false, disabled = false;
  try {
    const source = (await f.pool.query("SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system")).rows[0];
    const ledger = readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    await f.pool.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`);
    disabled = true;
    const dump = run(["pg_dump","-U","knowledge","-d",source.name,"-Fc"]);
    await f.pool.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
    disabled = false;
    run(["createdb","-U","knowledge",database]);
    created = true;
    run(["pg_restore","-U","knowledge","--no-owner","--no-acl","--exit-on-error","-d",database],dump);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = "/" + database;
    restored = new Pool({connectionString:url.href});
    await expect(secureRestoredDatabase(restored,ledger,{
      backupId:"synthetic-disabled",database:source.name,systemIdentifier:source.system,
      databaseSha256:createHash("sha256").update(dump).digest("hex"),
    })).rejects.toThrow("RECOVERY_TRIGGER_UNSAFE");
    await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
  } finally {
    if (disabled) await f.pool.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
    await restored?.end();
    if (created) run(["dropdb","-U","knowledge",database]);
    await f.pool.end();
  }
},30000);

test("a pre-028 dump may migrate before required recovery functions are checked", async () => {
  const sourceName = "akh_pre028_" + randomUUID().replaceAll("-", "");
  const targetName = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const key = "synthetic-early-ledger".repeat(4), signing = "synthetic-early-signing".repeat(4);
  let source: Pool | undefined, target: Pool | undefined, sourceCreated = false, targetCreated = false;
  try {
    run(["createdb","-U","knowledge",sourceName]); sourceCreated = true;
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = "/" + sourceName;
    source = new Pool({connectionString:url.href});
    await source.query("CREATE TABLE schema_migrations(version integer PRIMARY KEY, hash text NOT NULL)");
    const directory = new URL("../migrations/", import.meta.url);
    for (const name of (await readdir(directory)).filter(name => /^\d+-.*\.sql$/.test(name) && Number(name.split("-")[0]) <= 27).sort()) {
      const sql = await readFile(new URL(name,directory),"utf8");
      await source.query(sql);
      await source.query("INSERT INTO schema_migrations VALUES($1,$2)",[Number(name.split("-")[0]),createHash("sha256").update(sql).digest("hex")]);
    }
    await source.query("INSERT INTO workspaces(id) VALUES('synthetic-early')");
    expect((await source.query("SELECT to_regprocedure('public.identity_recovery_revoke_override()') AS fence,to_regprocedure('public.operations_privileged_product_redaction(text,tid,jsonb)') AS redact")).rows[0]).toEqual({fence:null,redact:null});
    const dump = run(["pg_dump","-U","knowledge","-d",sourceName,"-Fc"]);
    const { migrate } = await import("../database");
    await migrate(source);
    const sourceSystem = (await source.query("SELECT system_identifier::text AS system FROM pg_control_system()")).rows[0].system;
    const ledger = readRecoveryLedger(await captureRecoveryLedger(source,key,signing),key,signing);
    run(["createdb","-U","knowledge",targetName]); targetCreated = true;
    run(["pg_restore","-U","knowledge","--no-owner","--no-acl","--exit-on-error","-d",targetName],dump);
    url.pathname = "/" + targetName; target = new Pool({connectionString:url.href});
    await secureRestoredDatabase(target,ledger,{backupId:"synthetic-pre028",database:sourceName,systemIdentifier:sourceSystem,databaseSha256:createHash("sha256").update(dump).digest("hex")});
    await expect(assertOperationalStartup(target)).rejects.toThrow("QUARANTINED");
    expect((await target.query("SELECT version FROM schema_migrations WHERE version IN (28,111,163) ORDER BY version")).rows.map(row=>row.version)).toEqual([28,111,163]);
  } finally {
    await target?.end(); await source?.end();
    if (targetCreated) run(["dropdb","-U","knowledge",targetName]);
    if (sourceCreated) run(["dropdb","-U","knowledge",sourceName]);
  }
}, 30000);
