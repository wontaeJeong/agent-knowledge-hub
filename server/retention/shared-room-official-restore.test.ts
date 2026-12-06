import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Pool, type PoolClient } from "pg";
import { fixture, adoptFixture, source } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { RuntimeService } from "../runtime/knowledge";
import { WorkflowService } from "../workflows/service";
import { RealtimeDraftService } from "../workflows/realtime/service";
import { ContentRetentionService } from "./service";
import { assertOperationalStartup, captureRecoveryLedger } from "../operations/recovery";
import { runTestPgTool } from "../operations/test-pg-tools";

const targetUrl = process.env.AKH_TEST_ISOLATED_RESTORE_URL;
const targetContainer = process.env.AKH_TEST_ISOLATED_RESTORE_CONTAINER;
const isolatedTest = targetUrl && targetContainer ? test : test.skip;

isolatedTest("official legacy and AKH3 restores replay independent room and attachment retirement on a separate cluster", async () => {
  if (!targetUrl || !targetContainer || !/^[a-zA-Z0-9_.-]+$/.test(targetContainer)) throw Error("SYNTHETIC_RESTORE_TARGET_REQUIRED");
  const target = new URL(targetUrl), sourceName = new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1);
  if (target.hostname !== "127.0.0.1" || target.username !== "knowledge_restore" || target.pathname !== "/postgres" || target.search || target.hash || !/^akh_server_test_[a-f0-9]{32}$/.test(sourceName)) throw Error("SYNTHETIC_RESTORE_TARGET_REQUIRED");
  const docker = execFileSync("which", ["docker"], { encoding: "utf8" }).trim();
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(docker)) throw Error("SYNTHETIC_DOCKER_REQUIRED");
  const f = await fixture(), root = await mkdtemp(join(await realpath(tmpdir()), "akh-shared-official-restore-"));
  const content = join(root, "content"), wrappers = join(root, "wrappers"), staging = join(root, "staging"), ledgerPath = join(root, "ledger");
  const admin = new Pool({ connectionString: target.href });
  const restoredNames: string[] = [];
  let restored: Pool | undefined;
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const session = async (principalId: string) => {
      const sessionId = `${f.workspaceId}-${principalId}`;
      await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour',$3,'fixture')", [sessionId, f.workspaceId, principalId]);
      return { workspaceId: f.workspaceId, principalId, authorization: { sessionId, revalidate: async () => {}, assertSession: async (db: PoolClient) => {
        if (!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND workspace_id=$2 AND principal_id=$3 AND expires_at>now()", [sessionId, f.workspaceId, principalId])).rowCount) throw Error("UNAUTHENTICATED");
      } } };
    };
    const editor = await session("editor"), owner = await session("fixture-owner"), reviewer = await session("reviewer");
    const access = new AccessService(f.pool), state = await access.effective(owner);
    await access.setGrant(owner, { principalId: "reviewer", role: "admin", expectedVersion: state.space.policyVersion });
    await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING", [f.workspaceId]);
    await f.pool.query("INSERT INTO resources VALUES($1,'source','independent-source')", [f.workspaceId]);
    await f.pool.query("INSERT INTO resource_readers SELECT $1,'source','independent-source',principal_id FROM unnest(ARRAY['fixture-owner','editor','reviewer']) AS principal_id", [f.workspaceId]);
    await f.pool.query("INSERT INTO sources(workspace_id,id,data) VALUES($1,'independent-source',$2)", [f.workspaceId, { ...source, id: "independent-source", content: "synthetic independent source" }]);
    await mkdir(content, { mode: 0o700 }); await mkdir(wrappers, { mode: 0o700 }); await mkdir(staging, { mode: 0o700 });
    await writeFile(join(wrappers, "pg_restore"), `#!/bin/sh\nexec '${docker}' exec -i -e PGUSER -e PGPASSWORD '${targetContainer}' pg_restore "$@"\n`, { mode: 0o700 });
    const refs: Array<{ sha256: string; size: number }> = [];
    for (const [id, suffix] of [["old-file", "old"], ["head-file", "new"]]) {
      const bytes = Buffer.from(f.workspaceId + suffix), sha256 = createHash("sha256").update(bytes).digest("hex");
      await f.pool.query("INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,$2,'source','independent-source',$3,$4,'text/plain','fixture.txt','clean','editor')", [f.workspaceId, id, sha256, bytes.length]);
      await writeFile(join(content, sha256), bytes, { mode: 0o600, flag: "wx" }); refs.push({ sha256, size: bytes.length });
    }
    await f.pool.query("INSERT INTO storage_attachment_slots VALUES($1,'file-slot','source','independent-source','head-file',2,false)", [f.workspaceId]);
    await f.pool.query("INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')", [f.workspaceId]);
    const rooms = new RealtimeDraftService(new WorkflowService(f.pool, new RuntimeService(f.pool), authorizeInTransaction));
    const room = await rooms.create(editor, { pageId: "topic", baseVersion: 1 });
    const sourceInfo = (await f.pool.query("SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system")).rows[0];
    const dump = runTestPgTool(["pg_dump", "-d", sourceName, "-Fc"]);
    const backupKey = "synthetic-shared-backup-key".repeat(3), ledgerKey = "synthetic-shared-ledger-key".repeat(3), signing = "independent-shared-signing-key".repeat(3);
    const metadata = { backupId: randomUUID(), database: sourceInfo.name, systemIdentifier: sourceInfo.system };
    const legacyPath = join(root, "legacy"), streamingPath = join(root, "streaming");
    const backupModule: string = "../../scripts/k8s/operations-backup.mjs", streamingModule: string = "../../scripts/k8s/operations-stream.mjs";
    const { createBundle } = await import(backupModule) as { createBundle: (input: Record<string, unknown>) => Promise<string> };
    const { createArchive } = await import(streamingModule) as { createArchive: (input: Record<string, unknown>) => Promise<void> };
    await writeFile(legacyPath, await createBundle({ dump, contentDirectory: content, refs, key: backupKey, keyId: "v1", metadata }), { mode: 0o600, flag: "wx" });
    await createArchive({ file: streamingPath, key: backupKey, keyId: "v1", contentDirectory: content, refs, dumpDatabase: async function* () { yield dump; }, maxStagingBytes: 268435456, metadata });
    const service = new ContentRetentionService(f.pool, authorizeInTransaction), selected = { kind: "attachment-version", slotId: "file-slot", revision: 1 };
    const preview = await service.previewPruning(owner, { selection: [selected] }); expect(preview.records[0].eligible).toBe(true);
    const plan = await service.planPruning(owner, { selection: [selected], previewHash: preview.hash, policyRevision: preview.policyRevision });
    await service.reviewPruning(reviewer, { planId: plan.id, previewHash: preview.hash, decision: "approve" });
    expect((await service.executePruning(owner, { planId: plan.id, previewHash: preview.hash })).deleted).toBe(1);
    await writeFile(ledgerPath, await captureRecoveryLedger(f.pool, ledgerKey, signing), { mode: 0o600, flag: "wx" });
    for (const archivePath of [legacyPath, streamingPath]) {
      const stdout = execFileSync(process.execPath, ["scripts/k8s/verify-restore.mjs", archivePath, "--retain-quarantined"], {
        env: { ...process.env, PATH: wrappers + ":" + process.env.PATH, DATABASE_URL: target.href, RESTORE_TARGET: "ISOLATED_RECOVERY_CLUSTER", RESTORE_STAGING_DIRECTORY: staging, CONFIRM_RETAIN_ISOLATED_RESTORE: "KEEP_QUARANTINED_FOR_CURRENT_POLICY", RECOVERY_LEDGER_FILE: ledgerPath, AUDIT_EXPORT_KEY: ledgerKey, AUDIT_SIGNING_KEY: signing, BACKUP_KEYS_JSON: JSON.stringify({ v1: backupKey }), BACKUP_MAX_PLAINTEXT_BYTES: "268435456" },
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
      });
      const match = stdout.match(/격리 보존: (akh_ops_restore_[a-f0-9]{32}), /);
      if (!match) throw Error("SYNTHETIC_RESTORE_RECEIPT_MISSING");
      const restoredName = match[1]; restoredNames.push(restoredName);
      const restoredUrl = new URL(target.href); restoredUrl.pathname = "/" + restoredName;
      restored = new Pool({ connectionString: restoredUrl.href });
      await expect(assertOperationalStartup(restored)).rejects.toThrow("QUARANTINED");
      expect((await restored.query("SELECT revision,blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot'", [f.workspaceId])).rows).toEqual([{ revision: 2, blob_id: "head-file" }]);
      expect((await restored.query("SELECT count(*)::int AS n FROM workflow_shared_rooms WHERE workspace_id=$1 AND id=$2", [f.workspaceId, room.id])).rows[0].n).toBe(1);
      await expect(restored.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{content}',to_jsonb('old server'::text)) WHERE workspace_id=$1 AND id=$2", [f.workspaceId, room.id])).rejects.toThrow("SHARED_ROOM_FENCE_REQUIRED");
      await restored.end(); restored = undefined;
    }
  } finally {
    await restored?.end();
    for (const name of restoredNames) if (/^akh_ops_restore_[a-f0-9]{32}$/.test(name)) await admin.query(`DROP DATABASE "${name}"`);
    await admin.end(); await f.pool.end(); await rm(root, { recursive: true, force: true });
  }
}, 180000);
