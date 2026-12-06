import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { fixture } from "../test-support";
import { captureRecoveryLedger, assertOperationalStartup } from "./recovery";
import { runTestPgTool } from "./test-pg-tools";
const backupModulePath: string = "../../scripts/k8s/operations-backup.mjs";
const streamCoordinatorPath: string = "../../scripts/k8s/operations-stream-coordinator.mjs";

const targetUrl = process.env.AKH_TEST_ISOLATED_RESTORE_URL;
const targetContainer = process.env.AKH_TEST_ISOLATED_RESTORE_CONTAINER;
const isolatedTest = targetUrl && targetContainer ? test : test.skip;

isolatedTest.each(["legacy", "AKH3"] as const)(
  "official isolated verify-restore: %s retains a private UUID DB and hardened no-acl functions",
  async (format) => {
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
      root = await mkdtemp(
        join(await realpath(tmpdir()), "akh-official-no-acl-"),
      ),
      content = join(root, "content"),
      wrappers = join(root, "wrappers"),
      staging = join(root, "staging");
    let restoredName: string | undefined, restored: Pool | undefined;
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
      const stdout = execFileSync(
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
      await f.pool.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  150000,
);
