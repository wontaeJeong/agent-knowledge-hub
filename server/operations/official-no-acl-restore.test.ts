import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { fixture } from "../test-support";
import { assertRestrictedRecoveryDefinerAcl } from "../database";
import { captureRecoveryLedger, assertOperationalStartup } from "./recovery";
import { runTestPgTool } from "./test-pg-tools";
const backupModulePath: string = "../../scripts/k8s/operations-backup.mjs";
const streamCoordinatorPath: string = "../../scripts/k8s/operations-stream-coordinator.mjs";

const targetUrl = process.env.AKH_TEST_ISOLATED_RESTORE_URL;
const targetContainer = process.env.AKH_TEST_ISOLATED_RESTORE_CONTAINER;
const isolatedTest = targetUrl && targetContainer ? test : test.skip;

isolatedTest.each(["legacy-valid", "AKH3-valid", "legacy-poisoned", "AKH3-poisoned"] as const)(
  "official isolated verify-restore: %s",
  async (scenario) => {
    const format = scenario.startsWith("legacy") ? "legacy" : "AKH3";
    const poisoned = scenario.endsWith("poisoned");
    if (
      !targetUrl ||
      !targetContainer ||
      !/^[a-zA-Z0-9_.-]+$/.test(targetContainer)
    )
      throw Error("SYNTHETIC_RESTORE_TARGET_REQUIRED");
    const target = new URL(targetUrl);
    if (
      target.hostname !== "127.0.0.1" ||
      target.username !== "knowledge_restore" ||
      target.pathname !== "/postgres" ||
      target.search ||
      target.hash
    )
      throw Error("SYNTHETIC_RESTORE_TARGET_REQUIRED");
    const { createBundle, FileTarget } = (await import(backupModulePath)) as {
      FileTarget: new (directory: string, contentDirectory: string) => { root: string; name: (name: string) => string };
      createBundle: (input: {
        dump: Buffer;
        contentDirectory: string;
        refs: Array<{ sha256: string; size: number }>;
        key: string;
        keyId: string;
        metadata: Record<string, unknown>;
      }) => Promise<string>;
    };
    const { coordinatedArchiveBackup } = (await import(streamCoordinatorPath)) as {
      coordinatedArchiveBackup: (input: Record<string, unknown>) => Promise<{ name: string }>;
    };
    const docker = execFileSync("which", ["docker"], {
      encoding: "utf8",
    }).trim();
    if (!/^\/[a-zA-Z0-9._/-]+$/.test(docker))
      throw Error("SYNTHETIC_DOCKER_REQUIRED");
    const f = await fixture(),
      schema = "akh_private_" + randomUUID().replaceAll("-", ""),
      schemaAware = "akh_aware_" + randomUUID().replaceAll("-", ""),
      root = await mkdtemp(
        join(await realpath(tmpdir()), "akh-official-no-acl-"),
      ),
      content = join(root, "content"),
      wrappers = join(root, "wrappers"),
      staging = join(root, "staging");
    let restoredName: string | undefined, restored: Pool | undefined, fakeSchema: string | undefined;
    const admin = new Pool({ connectionString: target.href });
    try {
      await mkdir(content, { mode: 0o700 });
      await mkdir(wrappers, { mode: 0o700 });
      await mkdir(staging, { mode: 0o700 });
      // The isolated CLI supplies only PGUSER/PGPASSWORD/PATH to its child.
      // The container name is constrained above and contains no shell syntax.
      await writeFile(
        join(wrappers, "pg_restore"),
        `#!/bin/sh\nexec '${docker}' exec -i -e PGUSER -e PGPASSWORD '${targetContainer}' pg_restore "$@"\n`,
        { mode: 0o700 },
      );
      await f.pool.query(`CREATE SCHEMA "${schema}"`);
      const definition = (await f.pool.query("SELECT pg_get_functiondef('public.identity_recovery_revoke_override()'::regprocedure) AS sql")).rows[0].sql as string;
      const privateDefinition = definition.replace("public.identity_recovery_revoke_override()", `"${schema}".identity_recovery_revoke_override()`);
      if (privateDefinition === definition) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await f.pool.query(privateDefinition);
      await f.pool.query(`REVOKE ALL ON FUNCTION "${schema}".identity_recovery_revoke_override() FROM PUBLIC`);
      const redaction = (await f.pool.query("SELECT pg_get_functiondef('public.operations_privileged_product_redaction(text,tid,jsonb)'::regprocedure) AS sql")).rows[0].sql as string;
      const privateRedaction = redaction.replace("public.operations_privileged_product_redaction(", `"${schema}".operations_privileged_product_redaction(`);
      if (privateRedaction === redaction) throw Error("SYNTHETIC_PRIVATE_FUNCTION_SETUP_FAILED");
      await f.pool.query(privateRedaction);
      await f.pool.query(`REVOKE ALL ON FUNCTION "${schema}".operations_privileged_product_redaction(text,tid,jsonb) FROM PUBLIC`);
      await f.pool.query(`CREATE SCHEMA "${schemaAware}"`);
      // Exact separately released schema-aware 163 definition, distinct from
      // the older definition in this standalone worktree.
      await f.pool.query(`CREATE FUNCTION "${schemaAware}".identity_recovery_revoke_override() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 principal text;
BEGIN
 IF TG_TABLE_NAME='access_principals' THEN
  IF OLD.active AND NOT NEW.active THEN principal := NEW.id; END IF;
 ELSIF TG_TABLE_NAME='identity_event_subjects' THEN
  IF NOT OLD.manual_disabled AND NEW.manual_disabled THEN principal := NEW.principal_id; END IF;
 END IF;
 IF principal IS NOT NULL THEN
  EXECUTE pg_catalog.format('UPDATE %I.identity_recovery_fences SET reauthorized=false WHERE principal_id=$1', TG_TABLE_SCHEMA)
  USING principal;
 END IF;
 RETURN NULL;
END $$`);
      await f.pool.query(`REVOKE ALL ON FUNCTION "${schemaAware}".identity_recovery_revoke_override() FROM PUBLIC`);
      const legacyMigration = await readFile(new URL("../migrations/028-operational-recovery-erasure.sql", import.meta.url), "utf8");
      const legacyRedaction = legacyMigration.match(/CREATE FUNCTION operations_privileged_product_redaction\([\s\S]*?AS \$\$[\s\S]*?\$\$;/)?.[0];
      if (!legacyRedaction) throw Error("SYNTHETIC_LEGACY_REDACTION_SETUP_FAILED");
      await f.pool.query(legacyRedaction.replace("CREATE FUNCTION operations_privileged_product_redaction(", `CREATE FUNCTION "${schemaAware}".operations_privileged_product_redaction(`));
      await f.pool.query(`REVOKE ALL ON FUNCTION "${schemaAware}".operations_privileged_product_redaction(text,tid,jsonb) FROM PUBLIC`);
      expect((await f.pool.query("SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed", [`${schema}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(false);
      if (poisoned) {
        fakeSchema = "akh_spoof_" + randomUUID().replaceAll("-", "");
        await f.pool.query(`CREATE SCHEMA "${fakeSchema}"`);
        await f.pool.query(`CREATE FUNCTION "${fakeSchema}".identity_recovery_revoke_override() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NULL; END $$`);
        await expect(assertRestrictedRecoveryDefinerAcl(f.pool)).rejects.toThrow("RECOVERY_FUNCTION_IDENTITY_UNSAFE");
      }
      const source = (
        await f.pool.query(
          "SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system",
        )
      ).rows[0];
      const dump = runTestPgTool([
        "pg_dump",
        "-U",
        "knowledge",
        "-d",
        source.name,
        "-Fc",
      ]);
      const ledgerKey = "synthetic-cli-ledger-encryption".repeat(3),
        ledgerSigning = "synthetic-cli-ledger-signing".repeat(3),
        backupKey = "synthetic-cli-backup-key".repeat(3);
      const ledgerPath = join(root, "current-ledger");
      let archivePath = join(root, "archive");
      await writeFile(
        ledgerPath,
        await captureRecoveryLedger(f.pool, ledgerKey, ledgerSigning),
        { mode: 0o600, flag: "wx" },
      );
      const backupId = randomUUID();
      if (format === "legacy") await writeFile(
        archivePath,
        await createBundle({
          dump,
          contentDirectory: content,
          refs: [],
          key: backupKey,
          keyId: "v1",
          metadata: {
            backupId,
            database: source.name,
            systemIdentifier: source.system,
          },
        }),
        { mode: 0o600, flag: "wx" },
      );
      else {
        const targetRoot = join(root, "backup-target");
        await mkdir(targetRoot, { mode: 0o700 });
        const backupTarget = new FileTarget(targetRoot, content);
        const result = await coordinatedArchiveBackup({
          pool: f.pool, target: backupTarget, contentDirectory: content,
          key: backupKey, keyId: "v1", gateConfirmed: true,
          dumpDatabase: async function* () { yield dump; }, maxStagingBytes: 268435456,
        });
        archivePath = backupTarget.name(result.name);
      }
      let stdout: string;
      try {
        stdout = execFileSync(
        process.execPath,
        ["scripts/k8s/verify-restore.mjs", archivePath, "--retain-quarantined"],
        {
          env: {
            ...process.env,
            PATH: wrappers + ":" + process.env.PATH,
            DATABASE_URL: target.href,
            RESTORE_TARGET: "ISOLATED_RECOVERY_CLUSTER",
            RESTORE_STAGING_DIRECTORY: staging,
            CONFIRM_RETAIN_ISOLATED_RESTORE:
              "KEEP_QUARANTINED_FOR_CURRENT_POLICY",
            RECOVERY_LEDGER_FILE: ledgerPath,
            AUDIT_EXPORT_KEY: ledgerKey,
            AUDIT_SIGNING_KEY: ledgerSigning,
            BACKUP_KEYS_JSON: JSON.stringify({ v1: backupKey }),
            BACKUP_MAX_PLAINTEXT_BYTES: "268435456",
          },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 120000,
        },
        );
      } catch (error) {
        if (!poisoned) throw error;
        expect(error).toMatchObject({ status: 1 });
        expect(String((error as { stderr?: unknown }).stderr)).toContain("복원 검증 실패");
        return;
      }
      if (poisoned) throw Error("POISONED_RESTORE_WAS_ACCEPTED");
      const match = stdout.match(/격리 보존: (akh_ops_restore_[a-f0-9]{32}), /);
      if (!match) throw Error("SYNTHETIC_RESTORE_RECEIPT_MISSING");
      restoredName = match[1];
      const restoredUrl = new URL(target.href);
      restoredUrl.pathname = "/" + restoredName;
      restored = new Pool({ connectionString: restoredUrl.href });
      await expect(assertOperationalStartup(restored)).rejects.toThrow(
        "QUARANTINED",
      );
      const publicDb = await restored.query(
        "SELECT a.privilege_type FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a WHERE d.datname=current_database() AND a.grantee=0 AND a.privilege_type IN ('CONNECT','TEMPORARY')",
      );
      expect(publicDb.rowCount).toBe(0);
      const publicFunctions = await restored.query(
        "SELECT p.proname FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid IN(to_regprocedure('public.identity_recovery_revoke_override()'),to_regprocedure('public.operations_privileged_product_redaction(text,tid,jsonb)')) AND a.grantee=0 AND a.privilege_type='EXECUTE'",
      );
      expect(publicFunctions.rowCount).toBe(0);
      for (const privateSchema of [schema, schemaAware]) expect((await restored.query("SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed", [`${privateSchema}.identity_recovery_revoke_override()`])).rows[0].allowed).toBe(false);
      for (const privateSchema of [schema, schemaAware]) expect((await restored.query("SELECT has_function_privilege('public',$1,'EXECUTE') AS allowed", [`${privateSchema}.operations_privileged_product_redaction(text,tid,jsonb)`])).rows[0].allowed).toBe(false);
      expect(
        (
          await restored.query(
            "SELECT 1 FROM schema_migrations WHERE version=163",
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await restored?.end();
      if (restoredName && /^akh_ops_restore_[a-f0-9]{32}$/.test(restoredName))
        await admin.query(`DROP DATABASE "${restoredName}"`);
      await admin.end();
      for (const ownedSchema of [schema, schemaAware, ...(fakeSchema ? [fakeSchema] : [])])
        await f.pool.query(`DROP SCHEMA IF EXISTS "${ownedSchema}" CASCADE`);
      await f.pool.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  150000,
);
