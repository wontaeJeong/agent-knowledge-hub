import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { fixture } from "../../server/test-support.ts";
import { bindExtractedContent, RESTORE_FILES_GATE } from "../../server/operations/recovery-files.ts";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  refreshRestoredLedger,
  secureRestoredDatabase,
} from "../../server/operations/recovery.ts";
import {
  previewCurrentPolicyRelease,
  releaseCurrentPolicy,
  verifiedRestoreIdentity,
} from "../../server/operations/current-policy.ts";
import { sealExport } from "../../server/operations/service.ts";
import { coordinatedBackup, FileTarget, MUTATION_GATE } from "./operations-backup.mjs";
import { coordinatedArchiveBackup } from "./operations-stream-coordinator.mjs";

// The caller owns this disposable clone of the site schema and its ACLs.
const ownerUrl = new URL(process.env.TEST_DATABASE_URL);
const backupUrl = new URL(process.env.BACKUP_TEST_URL);
assert.match(ownerUrl.pathname, /^\/akh_ops_restore_[0-9a-f]{32}$/);
assert.equal(backupUrl.host + backupUrl.pathname, ownerUrl.host + ownerUrl.pathname);
const backup = new Pool({ connectionString: backupUrl.href });
const { pool: owner, workspaceId } = await fixture();
const root = await mkdtemp(join(await realpath(tmpdir()), "akh-verified-restore-"));
const content = join(root, "content");
const target = new FileTarget(join(root, "archives"), content);
const key = "synthetic-role-test-key".repeat(3);
const bytes = Buffer.from("synthetic retained attachment");
const hash = createHash("sha256").update(bytes).digest("hex");
const dumpBytes = Buffer.from("synthetic dump for writer coordination");
const options = {
  pool: backup,
  contentDirectory: content,
  target,
  key,
  keyId: "current",
  gateConfirmed: true,
  maxStagingBytes: 32 * 1024 ** 2,
};

try {
  const privileges = async () =>
    (
      await backup.query(`
    SELECT has_table_privilege(current_user,'operations_recovery_releases','SELECT') AS read,
           has_table_privilege(current_user,'operations_recovery_releases','UPDATE') AS update,
           has_table_privilege(current_user,'operations_backups','INSERT') AS receipts
  `)
    ).rows[0];
  assert.deepEqual(await privileges(), { read: true, update: false, receipts: true });
  await mkdir(content, { mode: 0o700 });
  await writeFile(join(content, hash), bytes);
  await owner.query(
    `INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by)
    VALUES($1,'role-fixture','page','topic',$2,$3,'text/plain','fixture','clean','editor')`,
    [workspaceId, hash, bytes.length],
  );

  const writers = [
    [
      "legacy",
      (beforeDump) =>
        coordinatedBackup({
          ...options,
          dumpDatabase: async () => {
            await beforeDump();
            return dumpBytes;
          },
        }),
    ],
    [
      "AKH3",
      (beforeDump) =>
        coordinatedArchiveBackup({
          ...options,
          dumpDatabase: async function* () {
            await beforeDump();
            yield dumpBytes;
          },
        }),
    ],
  ];
  for (const [, write] of writers) assert.equal((await write(async () => {})).blobCount, 1);
  const signing = "independent-synthetic-signature".repeat(2);
  const ledger = readRecoveryLedger(await captureRecoveryLedger(owner, key, signing), key, signing);
  await secureRestoredDatabase(
    owner,
    ledger,
    {
      backupId: randomUUID(),
      ...ledger.source,
      databaseSha256: createHash("sha256").update(dumpBytes).digest("hex"),
    },
    false,
    true,
  );
  await bindExtractedContent(owner, content, new Map([[hash, bytes.length]]));
  const issuer = "https://role-test.invalid";
  const principals = ["owner", "reviewer"].map((subject) => ({
    issuer,
    subject,
    principalId: createHash("sha256")
      .update(issuer + "\0" + subject)
      .digest("hex"),
    active: true,
    kind: "human",
    teamCreate: false,
  }));
  const members = principals.map((p) => p.principalId);
  const now = new Date().toISOString();
  const policy = {
    ...(await verifiedRestoreIdentity(owner)),
    version: 2,
    collectedAt: now,
    maxAgeMs: 900000,
    principals,
    operators: [members[0]],
    organization: { id: "test-org", active: true, members },
    teams: [
      {
        id: "role-team",
        slug: "role-team",
        name: "Role test",
        members: members.map((principalId, i) => ({
          principalId,
          role: i ? "member" : "owner",
          active: true,
        })),
      },
    ],
    spaces: (await owner.query("SELECT id FROM workspaces ORDER BY id")).rows.map(({ id }) => ({
      workspaceId: id,
      namespaceId: "role-team",
      kind: "team",
      slug: id,
      visibility: "private",
      owners: [members[0]],
      grants: [{ principalId: members[1], role: "maintain" }],
      reviewers: [{ principalId: members[1], qualified: true, qualifiedAt: now }],
      minimumApprovals: 1,
      readers: [],
    })),
  };
  const policySigning = "independent-current-policy-signature".repeat(2);
  const config = {
    encrypted: sealExport(policy, key, policySigning),
    key,
    signingKey: policySigning,
    operatorId: members[0],
  };
  async function prepareRelease() {
    const { id, previewHash } = await previewCurrentPolicyRelease(owner, config);
    return () =>
      releaseCurrentPolicy(owner, {
        ...config,
        previewId: id,
        previewHash,
        confirm: "IMPORT_CURRENT_POLICY_KEEP_QUARANTINE",
        keepQuarantined: true,
      });
  }
  for (const [format, write] of writers) {
    for (const action of ["replay", "release"]) {
      const start =
        action === "release" ? await prepareRelease() : () => refreshRestoredLedger(owner, ledger, content);
      let pending;
      try {
        const archive = await write(async () => {
          for (const gate of [RESTORE_FILES_GATE, MUTATION_GATE]) {
            assert.equal(
              (await owner.query("SELECT pg_try_advisory_xact_lock($1) AS acquired", [gate])).rows[0]
                .acquired,
              false,
            );
          }
          pending = start();
          // Observe the actual backend waiting, then let the writer finish.
          for (let i = 0; i < 100; i++) {
            const { rowCount } = await owner.query(
              `SELECT 1 FROM pg_locks WHERE locktype='advisory'
              AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
              AND classid=0 AND objid=$1 AND objsubid=1 AND mode='ExclusiveLock' AND NOT granted`,
              [RESTORE_FILES_GATE],
            );
            if (rowCount) return;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.fail(action + " did not queue behind " + format);
        });
        assert.equal(archive.blobCount, 1);
      } finally {
        const result = await pending;
        if (pending && action === "release") assert.equal(result.quarantined, true);
      }
    }
  }
  await writeFile(join(content, hash), Buffer.alloc(bytes.length));
  for (const [, write] of writers)
    await assert.rejects(
      () => write(async () => assert.fail("corrupt content reached dump")),
      /BLOB_INTEGRITY_MISMATCH/,
    );
  assert.equal((await target.list()).length, 6);
  const receipts = await backup.query(
    "SELECT status,count(*)::int AS count FROM operations_backups WHERE target=$1 GROUP BY status ORDER BY status",
    [target.root],
  );
  assert.deepEqual(receipts.rows, [
    { status: "complete", count: 6 },
    { status: "failed", count: 2 },
  ]);
  assert.deepEqual(await readFile(join(content, hash)), Buffer.alloc(bytes.length));
  assert.deepEqual(await privileges(), { read: true, update: false, receipts: true });
  console.log(
    "legacy and AKH3 verified source/retained backups, replay/release contention, content rejection and stable backup grants",
  );
} finally {
  await backup.end();
  await owner.end();
  await rm(root, { recursive: true, force: true });
}
