import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  rm,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fixture, adoptFixture } from "../test-support";
import { SourceSyncService } from "./service";
import { KnowledgeService, type Context } from "../service";
import { inventory } from "../retention/inventory";
import { RuntimeService } from "../runtime/knowledge";
import { authorizeInTransaction } from "../access";
import { WorkflowService } from "../workflows/service";
let f: Awaited<ReturnType<typeof fixture>>,
  root: string,
  svc: SourceSyncService,
  config: any,
  ctx: Context;
const git = (...args: string[]) =>
  execFileSync("/usr/bin/git", ["-C", root, ...args], {
    encoding: "utf8",
  }).trim();
const commit = () => {
  git("add", "-A");
  git("commit", "-m", "synthetic");
  return git("rev-parse", "HEAD");
};
const acl = async (groups = ["staff"]) =>
  writeFile(join(root, "acl.json"), JSON.stringify({ "docs/a.md": groups }));
beforeEach(async () => {
  f = await fixture();
  await f.pool.query(
    "UPDATE access_principals SET active=true WHERE id='reviewer'",
  );
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "UPDATE access_principals SET issuer='https://synthetic.invalid',subject=id WHERE id='reviewer'",
  );
  root = await realpath(await mkdtemp(join(tmpdir(), "akh-source-db-")));
  git("init", "-b", "main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs/a.md"), "## 지식: 동기화\nfirst content");
  await acl();
  commit();
  config = [
    {
      id: "approved",
      workspaceId: f.workspaceId,
      principalId: "reviewer",
      issuer: "https://synthetic.invalid",
      subject: "reviewer",
      root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
      groups: {
        staff: ["editor", "reviewer", "reader"],
        restricted: ["reviewer", "editor"],
      },
      scope: "team",
      project: "synthetic",
      targetPageId: "topic",
    },
  ];
  ctx = {
    ...f.ctx,
    authorization: {
      verifiedIssuer: "https://synthetic.invalid",
      revalidate: async () => {},
      assertSession: async () => {},
    },
  };
  svc = new SourceSyncService(f.pool, config);
  await svc.initialize();
});
afterEach(async () => {
  await f?.pool.end();
  if (root) await rm(root, { recursive: true, force: true });
});
async function publish(sourceId: string) {
  const k = new KnowledgeService(f.pool);
  const b = await k.propose(
    f.editor,
    [
      {
        id: "synced",
        title: "Synced",
        summary: "synthetic",
        content: "first content",
        scope: "team",
        links: [],
        facts: [],
        sourceIds: [sourceId],
        baseVersion: 0,
      },
    ],
    [sourceId],
  );
  await k.approve(f.ctx, b.id, b.hash);
  await k.publish(f.ctx, b.id, b.hash, "sync-publication");
  return k;
}
test("atomic registration, duplicate restart, immutable correction and real impact review", async () => {
  const a = await svc.sync(ctx, "approved");
  expect(a.status).toBe("review-required");
  expect(a.created).toHaveLength(1);
  const old = a.created[0];
  const k = await publish(old);
  expect(await k.readPage(f.reader, "synced")).toBeTruthy();
  expect(
    (
      await Promise.all([
        svc.sync(ctx, "approved"),
        new SourceSyncService(f.pool, config).sync(ctx, "approved"),
      ])
    ).every((x) => x.status === "unchanged"),
  ).toBe(true);
  await writeFile(join(root, "docs/a.md"), "corrected content");
  const next = commit();
  const b = await svc.sync(ctx, "approved");
  expect(b.commit).toBe(next);
  expect(b.created).toHaveLength(1);
  expect(b.withdrawn).toContain(old);
  expect((await svc.inspect(ctx, "approved")).receipt).toMatchObject({
    created: [b.created[0]],
    withdrawn: [old],
    reviewState: "withdrawn-context-requires-human-review",
    published: false,
  });
  expect((await f.pool.query(
    "SELECT data FROM workflow_events WHERE workspace_id=$1 AND kind='source.correct' AND resource_id=$2",
    [ctx.workspaceId, old],
  )).rows).toEqual([{
    data: { replacementId: b.created[0], reason: "source-system content revision" },
  }]);
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, old],
      )
    ).rows[0].data.content,
  ).toContain("first content");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM refinement_requests WHERE workspace_id=$1 AND data->>'reason'='source-correction'",
        [f.workspaceId],
      )
    ).rows.some(
      (r) => r.data.sourceId === old && r.data.replacementId === b.created[0],
    ),
  ).toBe(true);
  await expect(k.readPage(f.reader, "synced")).rejects.toThrow("NOT_FOUND");
  const db = await f.pool.connect();
  try {
    expect(
      (await inventory(db, f.workspaceId)).some(
        (r) => r.table === "source_sync_files",
      ),
    ).toBe(true);
  } finally {
    db.release();
  }
});
test("ACL removals restrict all derived reads and never automatically widen on later commits", async () => {
  const a = await svc.sync(ctx, "approved");
  const k = await publish(a.created[0]);
  await acl(["restricted"]);
  commit();
  const b = await svc.sync(ctx, "approved");
  expect(b.restricted).toContain(a.created[0]);
  await expect(k.readPage(f.reader, "synced")).rejects.toThrow("NOT_FOUND");
  expect(await k.readPage(f.editor, "synced")).toBeTruthy();
  await acl(["staff"]);
  commit();
  await svc.sync(ctx, "approved");
  await expect(k.readPage(f.reader, "synced")).rejects.toThrow("NOT_FOUND");
  expect(
    (
      await f.pool.query(
        "SELECT allowed_readers FROM operations_tombstones WHERE workspace_id=$1 AND id LIKE 'source-sync%'",
        [f.workspaceId],
      )
    ).rows.every((r) => !r.allowed_readers.includes("reader")),
  ).toBe(true);
});
test("deletion fences old and new snapshots, failed read and backward ref leave checkpoint unchanged", async () => {
  const a = await svc.sync(ctx, "approved");
  const k = await publish(a.created[0]);
  const initial = a.commit;
  await unlink(join(root, "docs/a.md"));
  await writeFile(join(root, "acl.json"), "{}");
  const deleted = commit();
  await svc.sync(ctx, "approved");
  await expect(k.readPage(f.editor, "synced")).rejects.toThrow("NOT_FOUND");
  git("update-ref", "refs/heads/main", initial);
  await expect(svc.sync(ctx, "approved")).rejects.toThrow(
    "SOURCE_SYNC_NON_FORWARD",
  );
  expect((await svc.inspect(ctx, "approved")).commit).toBe(deleted);
  git("update-ref", "refs/heads/main", deleted);
  await writeFile(join(root, "docs/a.md"), "reappeared");
  await acl();
  commit();
  await expect(svc.sync(ctx, "approved")).rejects.toThrow(
    "SOURCE_SYNC_REGRANT_REQUIRED",
  );
  expect((await svc.inspect(ctx, "approved")).commit).toBe(deleted);
  git("update-ref", "-d", "refs/heads/main");
  await expect(svc.sync(ctx, "approved")).rejects.toThrow(
    "SOURCE_SYNC_READ_FAILED",
  );
  expect((await svc.inspect(ctx, "approved")).commit).toBe(deleted);
});

test("manual source correction cannot copy managed Git provenance or readers", async () => {
  const receipt = await svc.sync(ctx, "approved");
  const workflow = new WorkflowService(
    f.pool, new RuntimeService(f.pool), authorizeInTransaction,
  );
  await expect(workflow.correctSource(ctx, receipt.created[0], {
    id: "manual-copy", content: "different bytes", reason: "manual correction",
  })).rejects.toThrow("SOURCE_SYNC_CORRECTION_REQUIRED");
  const copy = await f.pool.query(
    "SELECT 1 FROM sources WHERE workspace_id=$1 AND id='manual-copy'",
    [ctx.workspaceId],
  );
  expect(copy.rowCount).toBe(0);
});

test("an explicitly withdrawn Git path does not block an active sibling's next revision", async () => {
  await writeFile(join(root, "docs/b.md"), "another source");
  await writeFile(join(root, "acl.json"), JSON.stringify({
    "docs/a.md": ["staff"], "docs/b.md": ["staff"],
  }));
  commit();
  const initial = await svc.sync(ctx, "approved");
  await writeFile(join(root, "acl.json"), JSON.stringify({
    "docs/a.md": [], "docs/b.md": ["staff"],
  }));
  commit();
  const withdrawn = await svc.sync(ctx, "approved");
  expect(withdrawn.withdrawn).toEqual([initial.created[0]]);
  await writeFile(join(root, "docs/b.md"), "updated sibling");
  const next = commit();
  const refreshed = await svc.sync(ctx, "approved");
  expect(refreshed.commit).toBe(next);
  expect(refreshed.created).toHaveLength(1);
  const replacement = await publish(refreshed.created[0]);
  expect(await replacement.readPage(f.reader, "synced")).toBeTruthy();
});

test("a currently disabled connector cannot import a new Git revision", async () => {
  const initial = await svc.sync(ctx, "approved");
  await f.pool.query(
    "INSERT INTO feature_policies(workspace_id, feature, enabled, revision) VALUES($1,'connectors',false,1)",
    [ctx.workspaceId],
  );
  await writeFile(join(root, "docs/a.md"), "updated Git content");
  commit();
  await expect(svc.sync(ctx, "approved")).rejects.toThrow("FEATURE_DISABLED");
  expect((await svc.inspect(ctx, "approved")).commit).toBe(initial.commit);
});
test("configuration is trusted and current operator grant is checked on replay", async () => {
  await svc.sync(ctx, "approved");
  await expect(
    svc.sync({ ...ctx, principalId: "editor" }, "approved"),
  ).rejects.toThrow("NOT_FOUND");
  await f.pool.query(
    "UPDATE access_principals SET active=false WHERE id='reviewer'",
  );
  await expect(svc.sync(ctx, "approved")).rejects.toThrow();
});
test("saved answers, search and shares obey current source restrictions; signed recovery replays the same fences", async () => {
  const a = await svc.sync(ctx, "approved");
  await publish(a.created[0]);
  const runtime = new (await import("../runtime/knowledge")).RuntimeService(
    f.pool,
  );
  const { readStoredAnswer } = await import("../workflows/answers");
  const { AccessService } = await import("../access/index");
  const access = new AccessService(f.pool);
  const answer = await runtime.query(f.reader, "first content", "offline");
  expect(answer.citations.some((c) => c.pageId === "synced")).toBe(true);
  expect(
    await readStoredAnswer(f.pool, runtime, f.reader, answer.id),
  ).toBeTruthy();
  const owner = { workspaceId: f.workspaceId, principalId: "fixture-owner" };
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const share = await access.createShare(owner, {
    pageId: "synced",
    version: 1,
    principalId: "reader",
    actions: ["knowledge.read"],
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    expectedVersion: (await access.effective(owner)).space.policyVersion,
  });
  expect(await access.readShare(f.reader, share.id)).toBeTruthy();
  await acl(["restricted"]);
  commit();
  await svc.sync(ctx, "approved");
  await expect(
    readStoredAnswer(f.pool, runtime, f.reader, answer.id),
  ).rejects.toThrow("NOT_FOUND");
  await expect(access.readShare(f.reader, share.id)).rejects.toThrow();
  expect(
    (await runtime.query(f.reader, "first content", "offline")).citations.some(
      (c) => c.pageId === "synced",
    ),
  ).toBe(false);
  expect((await runtime.pages(f.reader)).some((p) => p.id === "synced")).toBe(
    false,
  );
  const { captureRecoveryLedger, readRecoveryLedger } =
    await import("../operations/recovery");
  const { replayTombstones } = await import("../operations/service");
  const sealed = await captureRecoveryLedger(
    f.pool,
    "a".repeat(32),
    "b".repeat(32),
  );
  const ledger = readRecoveryLedger(sealed, "a".repeat(32), "b".repeat(32));
  expect(
    ledger.tombstones.some(
      (t) =>
        t.resource_id === a.created[0] && !t.allowed_readers.includes("reader"),
    ),
  ).toBe(true);
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'source',$2,'reader') ON CONFLICT DO NOTHING",
    [f.workspaceId, a.created[0]],
  );
  await replayTombstones(f.pool, ledger.tombstones);
  await expect(access.readShare(f.reader, share.id)).rejects.toThrow();
});
test("source sync lineage is typed in erasure previews and unknown future schemas fail closed", async () => {
  await svc.sync(ctx, "approved");
  const { OperationsService } = await import("../operations/service");
  const { previewErasure } = await import("../operations/erasure");
  const { authorizeInTransaction } = await import("../access/index");
  const preview = await previewErasure(
    new OperationsService(f.pool, authorizeInTransaction),
    { workspaceId: f.workspaceId, principalId: "fixture-owner" },
    { scope: "workspace" },
  );
  expect(preview.counts.source_sync_connections).toBe(1);
  expect(preview.counts.source_sync_files).toBe(1);
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "ALTER TABLE source_sync_files ADD COLUMN unclassified text",
    );
    await expect(inventory(db, f.workspaceId)).rejects.toThrow(
      "RETENTION_GRAPH_UNSUPPORTED",
    );
    await db.query("ROLLBACK");
  } finally {
    db.release();
  }
});
test("removing the operator or every external group withdraws old derived access without requiring that operator to retain read access", async () => {
  const a = await svc.sync(ctx, "approved");
  const k = await publish(a.created[0]);
  await acl([]);
  commit();
  const result = await svc.sync(ctx, "approved");
  expect(result.withdrawn).toContain(a.created[0]);
  await expect(k.readPage(f.reader, "synced")).rejects.toThrow("NOT_FOUND");
  await expect(k.readPage(f.ctx, "synced")).rejects.toThrow("NOT_FOUND");
});
test("invalid second file rolls back earlier source registration and checkpoint; current authorization is rechecked after Git reads", async () => {
  await writeFile(join(root, "docs/z.md"), "second content");
  await writeFile(
    join(root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"], "docs/z.md": ["unknown"] }),
  );
  commit();
  await expect(svc.sync(ctx, "approved")).rejects.toThrow(
    "SOURCE_SYNC_INVALID_ACL",
  );
  expect((await svc.inspect(ctx, "approved")).commit).toBeNull();
  expect(
    (
      await f.pool.query("SELECT count(*) FROM sources WHERE workspace_id=$1", [
        f.workspaceId,
      ])
    ).rows[0].count,
  ).toBe("1");
  await rm(join(root, "docs/z.md"));
  await acl();
  commit();
  let checks = 0;
  const stale = {
    ...ctx,
    authorization: {
      ...ctx.authorization!,
      revalidate: async () => {
        if (++checks === 2)
          await f.pool.query(
            "UPDATE access_principals SET active=false WHERE id='reviewer'",
          );
      },
    },
  };
  await expect(svc.sync(stale, "approved")).rejects.toThrow();
  expect(
    (
      await f.pool.query(
        "SELECT commit_id FROM source_sync_connections WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].commit_id,
  ).toBeNull();
});
test("expired external ACL evidence denies derived data until a successful current-authorized Git read refreshes it", async () => {
  const a = await svc.sync(ctx, "approved");
  const k = await publish(a.created[0]);
  await f.pool.query(
    "UPDATE source_sync_connections SET data=jsonb_set(data,'{syncedAt}',to_jsonb((clock_timestamp()-interval '1 day')::text)) WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await expect(k.readPage(f.reader, "synced")).rejects.toThrow("NOT_FOUND");
  expect((await svc.sync(ctx, "approved")).status).toBe("unchanged");
  expect(await k.readPage(f.reader, "synced")).toBeTruthy();
});
