import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, realpath, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { migrate } from "../../server/database.ts";
import {
  coordinatedBackup,
  openBundle,
  restoreFiles,
  FileTarget,
  MUTATION_GATE,
  retainBackups,
} from "./operations-backup.mjs";
import { releaseGate } from "./operations-release.mjs";
import { withBackupRetentionPolicy } from "./operations-retention-policy.mjs";
import {operationalSiteFixture} from './operations-site-fixture.mjs';
const base = [
  "--context",
  "kind-knowledge-hub-dev",
  "-n",
  "agent-knowledge-hub-local",
  "exec",
  "-i",
  "knowledge-db-0",
  "--",
];
const run = (args, input) =>
  execFileSync("kubectl", [...base, ...args], {
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
test("actual PostgreSQL dump + filesystem, quiescence blocks concurrent mutation, restore & fault", async () => {
  assert.ok(process.env.TEST_DATABASE_URL?.includes("/akh_operations_test"));
  const sourceDatabase = new URL(process.env.TEST_DATABASE_URL).pathname.slice(
    1,
  );
  const pool = new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    max: 4,
  });
  const { MUTATION_GATE: serverGate, acquireSharedMutationGate } =
    await import("../../server/operations/gate.ts");
  assert.equal(serverGate, MUTATION_GATE);
  const root = await mkdtemp(join(await realpath(tmpdir()), "akh-db-backup-")),
    content = process.env.OPERATIONS_TEST_BLOB_ROOT ?? join(root, "content");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(content, { recursive: true });
  const bytes = Buffer.from("private real blob"),
    sha = createHash("sha256").update(bytes).digest("hex"),
    ws = randomUUID();
  const target = new FileTarget(
      join(root, "independent-mount-fixture"),
      content,
    ),
    key = "backup-key".repeat(6);
  const restore = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  let created = false;
  try {
    await migrate(pool);
    await pool.query("INSERT INTO workspaces VALUES($1)", [ws]);
    await pool.query("INSERT INTO resources VALUES($1,'source','s')", [ws]);
    await pool.query(
      "INSERT INTO sources(workspace_id,id,data) VALUES($1,'s',$2)",
      [ws, { id: "s", content: "real source" }],
    );
    await pool.query(
      "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'b','source','s',$2,$3,'text/plain','a.txt','clean','test')",
      [ws, sha, bytes.length],
    );
    await writeFile(join(content, sha), bytes);
    let writer;
    let wrote = false;
    const result = await coordinatedBackup({
      pool,
      contentDirectory: content,
      target,
      key,
      keyId: "v1",
      gateConfirmed: true,
      dumpDatabase: async () => {
        writer = (async () => {
          const db = await pool.connect();
          try {
            await db.query("BEGIN");
            await acquireSharedMutationGate(db);
            await db.query(
              "UPDATE sources SET data=jsonb_set(data,'{content}','\"later\"') WHERE workspace_id=$1",
              [ws],
            );
            await db.query("COMMIT");
            wrote = true;
          } finally {
            db.release();
          }
        })();
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(wrote, false);
        return run(["pg_dump", "-U", "knowledge", "-d", sourceDatabase, "-Fc"]);
      },
    });
    await writer;
    assert.equal(wrote, true);
    const image = "registry.example/akh@sha256:" + "a".repeat(64);
    const release = {
      image,
      pool,
      backup: {
        verifiedAt: new Date().toISOString(),
        checksum: result.checksum,
      },
      resources: await operationalSiteFixture(image),
    };
    assert.equal((await releaseGate(release)).allowed, true);
    const expected = (
      await pool.query("SELECT hash FROM schema_migrations WHERE version=25")
    ).rows[0].hash;
    try {
      await pool.query(
        "UPDATE schema_migrations SET hash='tampered' WHERE version=25",
      );
      await assert.rejects(releaseGate(release), /SCHEMA_NOT_CURRENT/);
    } finally {
      await pool.query(
        "UPDATE schema_migrations SET hash=$1 WHERE version=25",
        [expected],
      );
    }
    const bundle = openBundle(await target.get(result.name), { v1: key });
    await restoreFiles(bundle, join(root, "restored"), []);
    assert.deepEqual(await readFile(join(root, "restored", sha)), bytes);
    run(["createdb", "-U", "knowledge", restore]);
    created = true;
    run(
      [
        "pg_restore",
        "-U",
        "knowledge",
        "--exit-on-error",
        "--no-owner",
        "-d",
        restore,
      ],
      bundle.dump,
    );
    const restoredUrl = new URL(process.env.TEST_DATABASE_URL);
    restoredUrl.pathname = "/" + restore;
    const restored = new pg.Pool({ connectionString: restoredUrl.href });
    try {
      assert.equal(
        (
          await restored.query(
            "SELECT data->>'content' AS content FROM sources WHERE workspace_id=$1",
            [ws],
          )
        ).rows[0].content,
        "real source",
      );
      assert.equal(
        (
          await restored.query(
            "SELECT sha256 FROM storage_blobs WHERE workspace_id=$1",
            [ws],
          )
        ).rows[0].sha256,
        sha,
      );
      const {
        secureRestoredDatabase,
        readRecoveryLedger,
        assertOperationalStartup,
        captureRecoveryLedger,
      } = await import("../../server/operations/recovery.ts");
      const { sealExport, openExport } = await import("../../server/operations/service.ts");
      const signing = "independent-signing".repeat(4),
        ledger = {
          ...openExport(await captureRecoveryLedger(pool,key,signing),key,signing),
          readers: [],
          tombstones: [
            {
              workspace_id: ws,
              id: randomUUID(),
              resource_kind: "source",
              resource_id: "s",
              blob_hashes: [sha],
              allowed_readers: [],
              delete_content: true,
              approved_by: "fixture-admin",
            },
          ],
        };
      const current = readRecoveryLedger(
        sealExport(ledger, key, signing),
        key,
        signing,
      );
      const existing = openExport(
        await captureRecoveryLedger(pool, key, signing),
        key,
        signing,
      );
      const ledgerFile = join(root, "current-recovery-ledger");
      await writeFile(
        ledgerFile,
        sealExport(
          {
            ...ledger,
            tombstones: [...existing.tombstones, ...ledger.tombstones],
          },
          key,
          signing,
        ),
        { mode: 0o600 },
      );
      const cli = execFileSync(
        process.execPath,
        ["scripts/k8s/verify-restore.mjs", join(target.root, result.name)],
        {
          env: {
            ...process.env,
            DATABASE_URL: process.env.TEST_DATABASE_URL,
            RECOVERY_LEDGER_FILE: ledgerFile,
            AUDIT_EXPORT_KEY: key,
            AUDIT_SIGNING_KEY: signing,
            BACKUP_KEYS_JSON: JSON.stringify({ v1: key }),
          },
          encoding: "utf8",
          stdio: "pipe",
        },
      );
      assert.match(cli, /삭제\/권한 제한 재적용 검증/);
      const secured = await secureRestoredDatabase(restored, current);
      assert.equal(secured.quarantined, true);
      await assert.rejects(assertOperationalStartup(restored), /QUARANTINED/);
      assert.equal(
        (
          await restored.query(
            "SELECT data->>'content' AS content FROM sources WHERE workspace_id=$1",
            [ws],
          )
        ).rows[0].content,
        "[법정 삭제]",
      );
      assert.equal(
        Number(
          (await restored.query("SELECT count(*) FROM resource_readers"))
            .rows[0].count,
        ),
        0,
      );
      const deletionRoot = join(root, "deleted-replay");
      await restoreFiles(bundle, deletionRoot, secured.deletedHashes);
      await assert.rejects(readFile(join(deletionRoot, sha)));
      assert.throws(
        () =>
          readRecoveryLedger(
            sealExport({ ...ledger, at: "2020-01-01T00:00:00Z" }, key, signing),
            key,
            signing,
          ),
        /STALE/,
      );
      await assert.rejects(secureRestoredDatabase(pool, current), /ISOLATED/);
    } finally {
      await restored.end();
    }
    const backupCli = execFileSync(
      process.execPath,
      [
        "scripts/k8s/backup.mjs",
        "kind-knowledge-hub-dev",
        "agent-knowledge-hub-local",
        target.root,
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: process.env.TEST_DATABASE_URL,
          CONTENT_DIRECTORY: content,
          AGENT_KNOWLEDGE_HUB_BACKUP_KEY: key,
          BACKUP_KEY_ID: "cli-v1",
          BACKUP_MUTATION_GATE_CONFIRMED: "true",
          BACKUP_RETENTION_DAYS: "",
          BACKUP_MAX_PLAINTEXT_BYTES: String(64 * 1024 * 1024),
        },
        encoding: "utf8",
        stdio: "pipe",
      },
    );
    assert.match(backupCli, /DB\+파일 백업 검증 완료/);
    const newest = (await target.list()).find(
      (r) => r.name !== result.name,
    ).name;
    const { captureRecoveryLedger } = await import("../../server/operations/recovery.ts");
    const v3Signing = "independent-stream-signing".repeat(3),
      v3Ledger = join(root, "v3-current-ledger");
    await writeFile(
      v3Ledger,
      await captureRecoveryLedger(pool, key, v3Signing),
      { mode: 0o600 },
    );
    const v3Restore = execFileSync(
      process.execPath,
      ["scripts/k8s/verify-restore.mjs", target.name(newest)],
      {
        env: {
          ...process.env,
          DATABASE_URL: process.env.TEST_DATABASE_URL,
          RECOVERY_LEDGER_FILE: v3Ledger,
          AUDIT_EXPORT_KEY: key,
          AUDIT_SIGNING_KEY: v3Signing,
          BACKUP_KEYS_JSON: JSON.stringify({ "cli-v1": key }),
          BACKUP_MAX_PLAINTEXT_BYTES: String(64 * 1024 * 1024),
        },
        encoding: "utf8",
        stdio: "pipe",
      },
    );
    assert.match(v3Restore, /삭제\/권한 제한 재적용 검증/);
    const cleaned = v3Restore.match(/정리한 복원 디렉터리: (.+)/)[1].trim();
    await assert.rejects(readFile(cleaned), {code:"ENOENT"});
    // Explicitly create distinct policies; do not depend on prior suites' persistent workspaces.
    await pool.query('INSERT INTO workspaces VALUES($1)',[randomUUID()]);
    await pool.query('INSERT INTO operations_policy(workspace_id,backup_days) VALUES($1,60)',[ws]);
    await assert.rejects(
      withBackupRetentionPolicy(pool, 30, async () => null),
      /POLICY_CONFLICT/,
    );
    await pool.query("UPDATE operations_policy SET backup_days=30");
    await pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'retention-hold','workspace',$1,'fixture-operator')",
      [ws],
    );
    await assert.rejects(
      withBackupRetentionPolicy(pool, 30, async () => null),
      /LEGAL_HOLD/,
    );
    await pool.query(
      "UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1 AND id='retention-hold'",
      [ws],
    );
    const { utimes } = await import("node:fs/promises");
    const expired = new Date(Date.now() - 31 * 86400000);
    await utimes(target.name(result.name), expired, expired);
    assert.deepEqual(
      await withBackupRetentionPolicy(pool, 30, (days) =>
        retainBackups(target, days),
      ),
      [result.name],
    );
    await assert.rejects(readFile(target.name(result.name)));
    assert.ok((await target.list()).length >= 1);
    await assert.rejects(
      coordinatedBackup({
        pool,
        contentDirectory: content,
        target,
        key,
        keyId: "v1",
        gateConfirmed: false,
        dumpDatabase: async () => Buffer.from("x"),
      }),
      /GATE/,
    );
    await assert.rejects(
      coordinatedBackup({
        pool,
        contentDirectory: content,
        target,
        key,
        keyId: "v1",
        gateConfirmed: true,
        dumpDatabase: async () => {
          throw Error("DUMP_FAULT");
        },
      }),
      /DUMP_FAULT/,
    );
    const failure = (
      await pool.query(
        "SELECT count(*) FROM operations_backups WHERE status='failed'",
      )
    ).rows[0].count;
    assert.ok(Number(failure) > 0);
  } finally {
    if (created) run(["dropdb", "-U", "knowledge", restore]);
    await pool.end();
  }
});

test("both backup formats require and extract held attachment bytes after the live row is gone", async () => {
  const { mkdir, rm } = await import("node:fs/promises");
  const { Readable } = await import("node:stream");
  const { runTestPgTool } =
    await import("../../server/operations/test-pg-tools.ts");
  const { coordinatedArchiveBackup } =
    await import("./operations-stream-coordinator.mjs");
  const { verifyArchive, promoteVerifiedArchive } =
    await import("./operations-stream.mjs");
  const base = new URL(process.env.TEST_DATABASE_URL);
  assert.match(base.pathname, /test/i);
  const admin = new pg.Pool({ connectionString: base.href });
  const name = "akh_server_test_" + randomUUID().replaceAll("-", "");
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "akh-held-archive-"),
  );
  let pool,
    created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    base.pathname = "/" + name;
    pool = new pg.Pool({ connectionString: base.href });
    await migrate(pool);
    const ws = randomUUID();
    const bytes = Buffer.from("synthetic held file " + ws);
    const sha = createHash("sha256").update(bytes).digest("hex");
    await pool.query("INSERT INTO workspaces VALUES($1)", [ws]);
    await pool.query(
      "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage,purge_size) VALUES($1,'attachment-version','slot/1/old',$2,'test','owner',$3,$4)",
      [
        ws,
        JSON.stringify([sha]),
        JSON.stringify([{ kind: "page", id: "topic" }]),
        bytes.length,
      ],
    );
    await pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'late','page','topic','owner')",
      [ws],
    );
    const contentDirectory = join(root, "content"),
      key = "synthetic-test-key".repeat(3);
    await mkdir(contentDirectory);
    const pathname = join(contentDirectory, sha);
    const target = new FileTarget(join(root, "archives"), contentDirectory);
    const options = {
      pool,
      contentDirectory,
      key,
      keyId: "v1",
      target,
      gateConfirmed: true,
      maxStagingBytes: 64 * 1024 * 1024,
    };
    const dump = () =>
      process.env.AKH_TEST_PG_NATIVE === "1"
        ? runTestPgTool(["pg_dump", "-Fc", "-d", name])
        : run(["pg_dump", "-U", "knowledge", "-Fc", "-d", name]);
    const {requireRestoredBlobReferences} = await import("./operations-storage-graph.mjs");
    for (const streaming of [false, true]) {
      const backup = () =>
        streaming
          ? coordinatedArchiveBackup({
              ...options,
              dumpDatabase: () => Readable.from([dump()]),
            })
          : coordinatedBackup({ ...options, dumpDatabase: dump });
      await writeFile(pathname, bytes);
      const saved = await backup();
      assert.equal(saved.blobCount, 1);
      const extracted = join(
        root,
        streaming ? "stream-extraction" : "legacy-extraction",
      );
      if (streaming) {
        const verified = await verifyArchive({
          file: target.name(saved.name),
          keys: { v1: key },
          stagingRoot: root,
          maxStagingBytes: options.maxStagingBytes,
        });
        await promoteVerifiedArchive(verified, extracted);
      } else {
        await restoreFiles(
          openBundle(await target.get(saved.name), { v1: key }),
          extracted,
          [],
        );
      }
      // The same required-file check runs after authentication and replay in
      // verify-restore for both manifest formats.
      const client = await pool.connect();
      try {
        await requireRestoredBlobReferences(client,new Map([[sha,bytes.length]]),[]);
        await assert.rejects(requireRestoredBlobReferences(client,new Map(),[]), /RESTORED_BLOB_MISSING/);
        await assert.rejects(requireRestoredBlobReferences(client,new Map([[sha,bytes.length+1]]),[]), /RESTORED_BLOB_MISSING/);
      } finally { client.release(); }
      assert.deepEqual(await readFile(join(extracted, sha)), bytes);
      await writeFile(pathname, Buffer.alloc(bytes.length));
      await assert.rejects(backup);
      await rm(pathname);
      await assert.rejects(backup);
    }
    await pool.query("INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,'attachment-version','legacy/1/unknown','[]','legacy','owner')",[ws]);
    await assert.rejects(
      coordinatedBackup({...options,dumpDatabase:dump}),
      /MANIFEST_REFERENCE_INTEGRITY/,
    );
  } finally {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE "${name}"`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
