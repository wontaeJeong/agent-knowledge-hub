import { spawnSync } from "node:child_process";
import { previewPruning } from "./granular";
import { AgentService } from "../agents/service";
import { localKnowledge } from "../agents/local-knowledge";
import { RuntimeService } from "../runtime/knowledge";
import { operationsRoutes } from "../operations/routes";
import { previewErasure, replayProductErasure } from "../operations/erasure";
import { beforeEach, afterEach, expect, test } from "bun:test";
import { fixture, adoptFixture } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { ContentRetentionService } from "./service";
import { backupReferenceRows } from "../../scripts/k8s/operations-storage-graph.mjs";
import { PhysicalDeletionStore } from "../operations/filesystem";
import { mkdtemp, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendOperationalAudit, OperationsService, sealExport } from "../operations/service";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { runTestPgTool as run } from "../operations/test-pg-tools";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
  assertOperationalStartup,
} from "../operations/recovery";
import { replayRetentionTombstones } from "./drafts";
let f: Awaited<ReturnType<typeof fixture>>, service: ContentRetentionService;
const actor = () => ({
  workspaceId: f.workspaceId,
  principalId: "fixture-owner",
});
const reviewer = () => ({ ...f.ctx });
beforeEach(async () => {
  f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "INSERT INTO memberships VALUES($1,'fixture-owner','editor') ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const access = new AccessService(f.pool),
    state = await access.effective(actor());
  await access.setGrant(actor(), {
    principalId: "reviewer",
    role: "admin",
    expectedVersion: state.space.policyVersion,
  });
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  service = new ContentRetentionService(f.pool, authorizeInTransaction);
});
afterEach(async () => {
  await f?.pool.end();
});
// The synthetic page's version names source-a. Both are required by its original hold scope.
const attachmentOrigin = [
  { kind: "page", id: "topic" },
  { kind: "source", id: "source-a" },
];
const blobHash = (s: string) =>
  createHash("sha256")
    .update(f.workspaceId + s)
    .digest("hex");
async function attachment(kind: "page" | "source" = "page", parentId = kind === "page" ? "topic" : "source-a", slotId = "file-slot") {
  for (const [id, hash] of [
    ["old-file", "a"],
    ["head-file", "b"],
  ])
    await f.pool.query(
      "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,$2,$4,$5,$3,5,'text/plain','PRIVATE_FILENAME','clean','editor')",
      [f.workspaceId, id, blobHash(hash), kind, parentId],
    );
  await f.pool.query(
    "INSERT INTO storage_attachment_slots VALUES($1,$4,$2,$3,'head-file',2,false)",
    [f.workspaceId, kind, parentId, slotId],
  );
  await f.pool.query(
    "INSERT INTO storage_attachment_versions VALUES($1,$2,1,'old-file'),($1,$2,2,'head-file')",
    [f.workspaceId, slotId],
  );
  return {
    kind: "attachment-version" as const,
    slotId,
    revision: 1,
  };
}
async function plan(selection: unknown[]) {
  const preview = await service.previewPruning(actor(), { selection });
  expect(preview.records.every((r) => r.eligible)).toBe(true);
  const p = await service.planPruning(actor(), {
    selection,
    previewHash: preview.hash,
    policyRevision: preview.policyRevision,
  });
  await service.reviewPruning(reviewer(), {
    planId: p.id,
    previewHash: preview.hash,
    decision: "approve",
  });
  return p;
}
async function registerIndependentSource(content = "Unrelated synthetic work") {
  const access = new AccessService(f.pool);
  const credential = await access.issueCredential(f.editor, {
    actions: ["source.create", "knowledge.read"],
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  const ctx = await access.authenticateCredential(credential.secret);
  const agents = new AgentService(f.pool, new RuntimeService(f.pool), authorizeInTransaction);
  const result = await localKnowledge(agents, ctx, "knowledge-register", {
    idempotency_key: "new-source",
    artifact: {
      title: "Registered source", targetPageId: "topic", scope: "team",
      tool: "local-selected-file", verification: "미검증", content,
      readers: ["editor", "reviewer", "reader", "fixture-owner"],
    },
  });
  return result as { source_id: string };
}

async function independentAttachment(slotId = "file-slot") {
  const parent = "independent-" + randomUUID();
  await f.pool.query("INSERT INTO resources VALUES($1,'source',$2)", [f.workspaceId, parent]);
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) SELECT workspace_id,$2,data||jsonb_build_object('id',$2::text) FROM sources WHERE workspace_id=$1 AND id='source-a'",
    [f.workspaceId, parent],
  );
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,$2,principal_id FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a'",
    [f.workspaceId, parent],
  );
  return { selection: [await attachment("source", parent, slotId)], parent };
}

test("independent knowledge-register needs fresh attachment approval and preserves the head", async () => {
  const { selection } = await independentAttachment();
  const old = await plan(selection);
  await registerIndependentSource();
  const preview = await service.previewPruning(actor(), { selection });
  expect(preview.records[0].reasons).toEqual([]);
  expect(preview.hash).not.toBe(old.previewHash);
  await expect(service.executePruning(actor(), {
    planId: old.id, previewHash: old.previewHash,
  })).rejects.toThrow("RETENTION_PREVIEW_STALE");
  const fresh = await plan(selection);
  expect(await service.executePruning(actor(), {
    planId: fresh.id, previewHash: fresh.previewHash,
  })).toMatchObject({ deleted: 1, physicalPurgePending: 1 });
  expect((await f.pool.query(
    "SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot'",
    [f.workspaceId],
  )).rows).toEqual([{ blob_id: "head-file" }]);
});

test("registration receipts with unknown results, bindings or operations keep an attachment blocked", async () => {
  const { selection } = await independentAttachment();
  await registerIndependentSource();
  const receipt = (await f.pool.query(
    "SELECT operation,result,resources,fingerprint FROM agent_requests WHERE workspace_id=$1",
    [f.workspaceId],
  )).rows[0];
  const validPreview = await service.previewPruning(actor(), { selection });
  expect(validPreview.records[0].eligible).toBe(true);
  const sourceId = receipt.result.source_id;
  await f.pool.query("UPDATE audit SET principal_id='other' WHERE workspace_id=$1 AND operation='source.register' AND resource_id=$2",[f.workspaceId, sourceId]);
  expect((await service.previewPruning(actor(), { selection })).records[0].reasons).toContain("UNKNOWN_REFERENCE");
  await f.pool.query("UPDATE audit SET principal_id='editor' WHERE workspace_id=$1 AND operation='source.register' AND resource_id=$2",[f.workspaceId, sourceId]);
  for (const changes of [
    { result: { ...receipt.result, note: "PRIVATE_RESULT" } },
    { result: { ...receipt.result, schemaVersion: "0.9" } },
    { result: { ...receipt.result, source_id: "source-a" } },
    { resources: [] },
    { resources: [{ kind: "source", id: "source-a" }] },
    { resources: [{ kind: "source", id: sourceId, extra: true }] },
    { resources: [...receipt.resources, { kind: "page", id: "topic" }] },
    { fingerprint: "legacy-digest" },
    { operation: "answer.file" },
  ]) {
    const entry = { ...receipt, ...changes };
    await f.pool.query(
      "UPDATE agent_requests SET operation=$2,result=$3,resources=$4,fingerprint=$5 WHERE workspace_id=$1",
      [f.workspaceId, entry.operation, entry.result, JSON.stringify(entry.resources), entry.fingerprint],
    );
    const blocked = await service.previewPruning(actor(), { selection });
    expect(blocked.records[0].reasons).toContain("UNKNOWN_REFERENCE");
    expect(JSON.stringify(blocked)).not.toContain("PRIVATE_RESULT");
  }
});

test("registration keeps references, shared source lineage, lost access and active holds blocking attachment cleanup", async () => {
  const { selection, parent } = await independentAttachment();
  const registered = await registerIndependentSource("Retain old-file as source evidence");
  const reasons = async () => (await service.previewPruning(actor(), { selection })).records[0].reasons;
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('Retain file-slot revision 1'::text)) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, registered.source_id],
  );
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('Independent source'::text)) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, registered.source_id],
  );
  expect(await reasons()).toEqual([]);
  await ordinaryWorkspaceHold(true);
  expect(await reasons()).toContain("LEGAL_HOLD");
  await ordinaryWorkspaceHold(false);
  await f.pool.query(
    "UPDATE sources SET data=data||jsonb_build_object('manualProvenance',$3::jsonb) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, registered.source_id, { pageIds: [], sourceIds: [parent] }],
  );
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
  await f.pool.query("UPDATE sources SET data=data-'manualProvenance' WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, registered.source_id]);
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id=$2 AND principal_id='fixture-owner'",
    [f.workspaceId, registered.source_id],
  );
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
});

test("registration receipts keep uncertain restored attachments quarantined and allow replay with an independent source", async () => {
  const { parent } = await independentAttachment();
  await registerIndependentSource();
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(822025)");
    await db.query(
      "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage) VALUES($1,'attachment-version','file-slot/1/old-file',$2,$3,'fixture-owner',$4)",
      [f.workspaceId, JSON.stringify([blobHash("a")]), "a".repeat(64),
        JSON.stringify([{ kind: "source", id: parent }])],
    );
    await db.query("SAVEPOINT valid_registration");
    await db.query("UPDATE agent_requests SET resources='[]'::jsonb WHERE workspace_id=$1", [f.workspaceId]);
    await expect(replayRetentionTombstones(db, f.workspaceId)).rejects.toThrow("RETENTION_REPLAY_REFERENCE_CONFLICT");
    const files = async () => (await db.query(
      "SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' ORDER BY revision",
      [f.workspaceId],
    )).rows.map(r => r.blob_id);
    expect(await files()).toEqual(["old-file", "head-file"]);
    await db.query("ROLLBACK TO SAVEPOINT valid_registration");
    await replayRetentionTombstones(db, f.workspaceId);
    expect(await files()).toEqual(["head-file"]);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("legal short slot IDs distinguish canonical schema keys from actual content with or without a registration", async () => {
  const { selection } = await independentAttachment("id");
  const reasons = async () => (await service.previewPruning(actor(), { selection })).records[0].reasons;
  expect(await reasons()).toEqual([]);
  await registerIndependentSource("Ordinary identity and evidence contain no slot reference.");
  expect(await reasons()).toEqual([]);
  await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb('Retain /attachments/id?revision=1'::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId]);
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
});

test("slot-only references in canonical records protect attachments before any registration", async () => {
  const { selection } = await independentAttachment("slot-only");
  const reasons = async () => (await service.previewPruning(actor(), { selection })).records[0].reasons;
  expect(await reasons()).toEqual([]);
  await f.pool.query("UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('Retain slot-only revision 1'::text)) WHERE workspace_id=$1 AND id='source-a'", [f.workspaceId]);
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
});

test("attachment references in URL paths, Markdown, structured values and unclassified maps are protected", async () => {
  const { selection } = await independentAttachment("-edge-");
  const reasons = async () => (await service.previewPruning(actor(), { selection })).records[0].reasons;
  expect(await reasons()).toEqual([]);
  for (const text of ["/api/v1/storage/attachments/-edge-/versions/1", "/api/v1/storage/attachments/-edge-", "__-edge-__"]) {
    await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId,text]);
    expect(await reasons(), text).toContain("UNKNOWN_REFERENCE");
  }
  await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb('Independent'::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId]);
  await f.pool.query("UPDATE pages SET data=jsonb_set(data,'{facts}',$2) WHERE workspace_id=$1 AND id='topic'",
    [f.workspaceId, JSON.stringify([{ key: "-edge-", context: "", value: "x", sourceId: "source-a", quote: "" }])]);
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
  await f.pool.query("UPDATE pages SET data=jsonb_set(data,'{facts}','[]') WHERE workspace_id=$1 AND id='topic'", [f.workspaceId]);
  expect(await reasons()).toEqual([]);
  await f.pool.query("UPDATE versions SET data=data||jsonb_build_object('legacyIndex',$2::jsonb) WHERE workspace_id=$1 AND page_id='topic'",
    [f.workspaceId, { "-edge-": { archived: true } }]);
  expect(await reasons()).toContain("UNKNOWN_REFERENCE");
});

test("product-rendered external query and escaped attachment destinations have the expected retention decisions", async () => {
  const cases = [
    { markdown: "[external](https://example.invalid/docs?lang=en&utm_source=wiki)",
      href: "https://example.invalid/docs?lang=en&utm_source=wiki", eligible: true },
    { markdown: String.raw`[history](/api/v1/storage/attachments/guide\-one/versions/1)`,
      href: "/api/v1/storage/attachments/guide-one/versions/1", eligible: false },
    { markdown: "[current](/api/v1/storage/attachments/guide&#45;one?lang=en&utm_source=wiki#preview)",
      href: "/api/v1/storage/attachments/guide-one?lang=en&utm_source=wiki#preview", eligible: false },
  ];
  // Install the browser globals in a child so the real DOMPurify/Marked setup
  // does not replace the PostgreSQL test process's own globals.
  const child = spawnSync(process.execPath, ["--preload", "./tests/support/dom.ts", "--eval", `
    const { renderMarkdown } = await import("./src/ui/Markdown.tsx");
    const result = (await Bun.stdin.json()).map(text => {
      const documentRoot = document.createElement("div");
      documentRoot.innerHTML = renderMarkdown(text);
      return documentRoot.querySelector("a")?.getAttribute("href");
    });
    console.log(JSON.stringify(result));
  `], { input: JSON.stringify(cases.map(c => c.markdown)), encoding: "utf8" });
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual(cases.map(c => c.href));
  const { selection } = await independentAttachment("guide-one");
  await registerIndependentSource();
  for (const item of cases) {
    await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId,item.markdown]);
    expect((await service.previewPruning(actor(), { selection })).records[0].eligible).toBe(item.eligible);
  }
});

test.each([false, true])("ordinary punctuation outside a Markdown link destination cannot block an independent slot (registered=%s)", async (registered) => {
  const { selection } = await independentAttachment("guide-one");
  const controls = [
    "Q1/Q2 R&D planning",
    "[external](https://example.invalid/docs?lang=en&utm_source=wiki)",
    "https://example.invalid/docs?lang=en&utm_source=wiki",
    "[other](/docs?label=R&amp;D&utm_campaign=alpha#section)",
    "[other](/docs#R&amp;D)",
    String.raw`Windows C:\temp on macOS/Linux`,
    "[R&D planning](/docs/ordinary) and R&D on macOS/Linux",
    "[ordinary](/docs/ordinary \"R&D planning\")",
    "R&D prep\n\n[ordinary][doc]\n\n[doc]: /docs/ordinary",
    "R&D prep\n\n[ordinary][doc]\n\n[doc]:\n  /docs/ordinary",
  ];
  if (registered) await registerIndependentSource();
  for (const content of controls) {
    await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1 AND page_id='topic'",[f.workspaceId,content]);
    const p = await service.previewPruning(actor(), { selection });
    expect(p.records[0].reasons, content).toEqual([]);
  }
});

test("attachment links that Markdown can transform stay protected in preview and recovery preflight", async () => {
  const { selection } = await independentAttachment("guide-one");
  const db = await f.pool.connect();
  try {
    const ordinary = "[other](/api/v1/storage/attachments/other-slot?view=1&lang=en)";
    await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId, ordinary]);
    expect((await service.previewPruning(actor(), { selection })).records[0].eligible).toBe(true);
    for (const markdown of [
      "[history](/api/v1/storage/attachments/guide-one/versions/1)",
      String.raw`[history](/api/v1/storage/attachments/guide\-one/versions/1)`,
      "[current](/api/v1/storage/attachments/guide&#45;one)",
      "[current](/api/v1/storage/attachments/guide&#45;one?lang=en&utm_source=wiki#preview)",
      "[legacy](/files/other&unknown;name)",
      "[history][binding]\n\n[binding]: /api/v1/storage/attachments/guide&#45;one/versions/1",
      "[history][binding]\n\n[binding]:\n  /api/v1/storage/attachments/guide&#45;one/versions/1",
      "[history][binding]\r\r[binding]:\r  /api/v1/storage/attachments/guide&#45;one/versions/1",
      "[history][binding]\r\n\r\n[binding]:\r\n  /api/v1/storage/attachments/guide&#45;one/versions/1",
    ]) {
      await f.pool.query("UPDATE versions SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE workspace_id=$1 AND page_id='topic'", [f.workspaceId,markdown]);
      const preview = await service.previewPruning(actor(), { selection });
      expect(preview.records[0].reasons).toEqual(["UNKNOWN_REFERENCE"]);
      await db.query("BEGIN READ ONLY");
      const recovered = await previewPruning(db, { workspaceId: f.workspaceId, principalId: "signed-recovery-ledger" }, { selection }, true);
      expect(recovered.records[0].reasons).toEqual(preview.records[0].reasons);
      await db.query("ROLLBACK");
    }
    expect((await db.query("SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 ORDER BY revision",[f.workspaceId])).rows).toEqual([{blob_id:"old-file"},{blob_id:"head-file"}]);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("official backup manifest keeps the exact retired bytes until host purge completes", async () => {
  const selected=await attachment(), bytes=Buffer.from(f.workspaceId+"a"), old={sha256:blobHash("a"),size:bytes.length};
  const root=await mkdtemp(join(await realpath(tmpdir()),"akh-approved-"));
  const store=new PhysicalDeletionStore(root,"synthetic-witness-key".repeat(3));
  const db=await f.pool.connect();
  try {
    await writeFile(join(root,old.sha256),bytes);
    await f.pool.query("UPDATE storage_blobs SET size=$2 WHERE workspace_id=$1 AND id='old-file'",[f.workspaceId,old.size]);
    const p=await plan([selected]);
    await service.executePruning(actor(),{planId:p.id,previewHash:p.previewHash});
    expect(await backupReferenceRows(db)).toContainEqual(old);
    await ordinaryWorkspaceHold(true);
    expect(await backupReferenceRows(db)).toContainEqual(old);
    await ordinaryWorkspaceHold(false);
    const ops=new OperationsService(f.pool,authorizeInTransaction,{physicalDeletionGateConfirmed:true});
    expect((await ops.purgeApprovedBlobs(actor(),store)).removed).toBe(1);
    expect(await backupReferenceRows(db)).not.toContainEqual(old);
    expect((await ops.purgeApprovedBlobs(actor(),store)).removed).toBe(0);
  } finally {db.release();await rm(root,{recursive:true,force:true});}
});

test("exact attachment retirement needs independent approval, preserves head and fences old blob/version resurrection", async () => {
  const selected = await attachment(),
    preview = await service.previewPruning(actor(), { selection: [selected] });
  expect(JSON.stringify(preview)).not.toContain("PRIVATE_FILENAME");
  const p = await service.planPruning(actor(), {
    selection: [selected],
    previewHash: preview.hash,
    policyRevision: 0,
  });
  await expect(
    service.executePruning(actor(), {
      planId: p.id,
      previewHash: preview.hash,
    }),
  ).rejects.toThrow("RETENTION_REVIEW_REQUIRED");
  await expect(
    service.reviewPruning(actor(), {
      planId: p.id,
      previewHash: preview.hash,
      decision: "approve",
    }),
  ).rejects.toThrow("INDEPENDENT_REVIEW_REQUIRED");
  await service.reviewPruning(reviewer(), {
    planId: p.id,
    previewHash: preview.hash,
    decision: "approve",
  });
  const receipt = await service.executePruning(actor(), {
    planId: p.id,
    previewHash: preview.hash,
  });
  expect(receipt).toMatchObject({
    status: "blocked",
    deleted: 1,
    physicalPurgePending: 1,
    allCopiesErased: false,
  });
  expect(
    (
      await f.pool.query(
        "SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([{ blob_id: "head-file" }]);
  expect(
    (
      await f.pool.query(
        "SELECT head_id,revision FROM storage_attachment_slots WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([{ head_id: "head-file", revision: 2 }]);
  expect(
    await service.executePruning(actor(), {
      planId: p.id,
      previewHash: preview.hash,
    }),
  ).toEqual(receipt);
  await expect(
    f.pool.query(
      "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'old-file','page','topic',$2,5,'text/plain','x','clean','editor')",
      [f.workspaceId, blobHash("a")],
    ),
  ).rejects.toThrow("RETENTION_ARTIFACT_RETIRED");
});
test("explicit answer/job selection supports independent approval and preserves an unselected other actor's terminal job", async () => {
  await f.pool.query(
    "INSERT INTO runtime_answers VALUES($1,'answer-old','editor',$2)",
    [
      f.workspaceId,
      {
        id: "answer-old",
        answer: "PRIVATE_BODY",
        citations: [],
        inputEnvelope: { pageIds: [], sourceIds: [] },
      },
    ],
  );
  await f.pool.query(
    "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status,result_id) VALUES('job-old',$1,'editor','query','succeeded','answer-old'),('job-other',$1,'reader','query','succeeded',NULL)",
    [f.workspaceId],
  );
  const p = await plan([
    { kind: "runtime-answer", id: "answer-old" },
    { kind: "runtime-job", id: "job-old" },
  ]);
  const r = await service.executePruning(actor(), {
    planId: p.id,
    previewHash: p.previewHash,
  });
  expect(r).toMatchObject({
    status: "completed",
    deleted: 2,
    physicalPurgePending: 0,
    allCopiesErased: false,
  });
  expect(
    (
      await f.pool.query(
        "SELECT id FROM runtime_answers WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await f.pool.query("SELECT id FROM runtime_jobs WHERE workspace_id=$1", [
        f.workspaceId,
      ])
    ).rows,
  ).toEqual([{ id: "job-other" }]);
  await expect(
    f.pool.query(
      "INSERT INTO runtime_answers VALUES($1,'answer-old','editor','{}')",
      [f.workspaceId],
    ),
  ).rejects.toThrow("RETENTION_ARTIFACT_RETIRED");
});
test.each(["head", "shared", "hold", "opaque", "snapshot"])(
  "attachment %s references block explicit retirement",
  async (condition) => {
    const selected = await attachment();
    if (condition === "head") selected.revision = 2;
    if (condition === "shared")
      await f.pool.query(
        "INSERT INTO access_shares(workspace_id,id,page_id,version,principal_id,actions,expires_at) VALUES($1,'shared','topic',1,'reader',ARRAY['knowledge.read'],now()+interval '1 day')",
        [f.workspaceId],
      );
    if (condition === "hold")
      await f.pool.query(
        "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'hold','source','source-a','fixture-owner')",
        [f.workspaceId],
      );
    if (condition === "opaque")
      await f.pool.query(
        "INSERT INTO board_posts(workspace_id,id,author_id,kind,visibility,title,body) VALUES($1,'private','editor','voc','private','private','copied content')",
        [f.workspaceId],
      );
    if (condition === "snapshot")
      await f.pool.query(
        "INSERT INTO storage_snapshots(workspace_id,id,source_id,blob_id,content_hash) VALUES($1,'protected','source-a','old-file',$2)",
        [f.workspaceId, blobHash("a")],
      );
    const p = await service.previewPruning(actor(), { selection: [selected] });
    expect(p.records[0].eligible).toBe(false);
    await expect(
      service.planPruning(actor(), {
        selection: [selected],
        previewHash: p.hash,
        policyRevision: 0,
      }),
    ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
  },
);
test("a legal-hold blocked selection request leaves an explicit scoped blocked receipt", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'selected-hold','source','source-a','fixture-owner')",
    [f.workspaceId],
  );
  const preview = await service.previewPruning(actor(), {
    selection: [selected],
  });
  await expect(
    service.planPruning(actor(), {
      selection: [selected],
      previewHash: preview.hash,
      policyRevision: preview.policyRevision,
    }),
  ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
  const receipt = (
    await f.pool.query(
      "SELECT status,details FROM content_retention_receipts WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0];
  expect(receipt).toMatchObject({
    status: "blocked",
    details: {
      code: "RETENTION_SELECTION_BLOCKED",
      selection: [
        { kind: "attachment-version", slotId: "file-slot", revision: 1 },
      ],
      allCopiesErased: false,
    },
  });
});

test("postapproval policy, hold and graph changes invalidate deletion; reviewer revocation cannot reuse approval", async () => {
  const selected = await attachment(),
    p = await plan([selected]);
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'late','page','topic','fixture-owner')",
    [f.workspaceId],
  );
  await expect(
    service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    }),
  ).rejects.toThrow("RETENTION_PREVIEW_STALE");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
        [f.workspaceId],
      )
    ).rowCount,
  ).toBe(1);
});
test("recovery replay deletes exact restored attachment history but refuses current head or newly held ancestry", async () => {
  await attachment();
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(822025)");
    await db.query(
      "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage) VALUES($1,'attachment-version','file-slot/1/old-file',$2,$3,'fixture-owner',$4)",
      [
        f.workspaceId,
        JSON.stringify([blobHash("a")]),
        "c".repeat(64),
        JSON.stringify(attachmentOrigin),
      ],
    );
    await replayRetentionTombstones(db, f.workspaceId);
    expect(
      (
        await db.query(
          "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("revoking independent reviewer or historical source access blocks an approved plan", async () => {
  const selected = await attachment(),
    p = await plan([selected]);
  await f.pool.query(
    "UPDATE access_grants SET revoked=true WHERE workspace_id=$1 AND principal_id='reviewer'",
    [f.workspaceId],
  );
  await expect(
    service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    }),
  ).rejects.toThrow("NOT_FOUND");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
        [f.workspaceId],
      )
    ).rowCount,
  ).toBe(1);
});
test("active download tickets and historical ancestor shares block pruning", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO storage_tickets(workspace_id,blob_id,principal_id,token_hash,expires_at) VALUES($1,'old-file','editor','opaque',now()+interval '1 hour')",
    [f.workspaceId],
  );
  const p = await service.previewPruning(actor(), { selection: [selected] });
  expect(p.records[0].reasons).toContain("ACTIVE_DOWNLOAD_TICKET");
});
test.each(["content_retention_plans", "operations_erased_artifacts"])(
  "new content columns on %s fail closed rather than escape the graph",
  async (table) => {
    await attachment();
    await f.pool.query(`ALTER TABLE ${table} ADD COLUMN untracked_body text`);
    try {
      await expect(
        service.previewPruning(actor(), {
          selection: [
            { kind: "attachment-version", slotId: "file-slot", revision: 1 },
          ],
        }),
      ).rejects.toThrow("RETENTION_GRAPH_UNSUPPORTED");
    } finally {
      await f.pool.query(`ALTER TABLE ${table} DROP COLUMN untracked_body`);
    }
  },
);

test("committed granular tombstone authorizes only its unreferenced CAS file and finalizes the pruning receipt after physical removal", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "akh-granular-cas-"));
  const store = new PhysicalDeletionStore(root,"synthetic-witness-key".repeat(3));
  try {
    const selected = await attachment(), bytes=f.workspaceId+"a";
    await f.pool.query("UPDATE storage_blobs SET size=$2 WHERE workspace_id=$1 AND id='old-file'",[f.workspaceId,Buffer.byteLength(bytes)]);
    const p=await plan([selected]);
    await writeFile(join(root, blobHash("a")),bytes);
    await writeFile(join(root, blobHash("b")), "owned synthetic head file");
    const receipt = await service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    });
    const operations = new OperationsService(f.pool, authorizeInTransaction, {
      physicalDeletionGateConfirmed: true,
    });
    // Physical deletion must wait for a hold committed after the logical retirement.
    const holder = await f.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock_shared(822025)");
      const waiting = operations.purgeApprovedBlobs(actor(),store);
      // Verify the host reached its exclusive gate before committing the hold.
      const deadline = Date.now() + 3000;
      let queued = false;
      while (!queued && Date.now() < deadline) {
        queued =
          (
            await holder.query(
              "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=822025 AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
            )
          ).rowCount === 1;
        if (!queued) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The preflight's FOR UPDATE must finish before taking the FK lock on
      // the workspace. The shared mutation gate still protects the hold write.
      await holder.query(
        "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'late-source','source','source-a','fixture-owner')",
        [f.workspaceId],
      );
      await holder.query("COMMIT");
      expect((await waiting).removed).toBe(0);
      expect(queued).toBe(true);
      expect(await readFile(join(root, blobHash("a")), "utf8")).toBe(
        bytes,
      );
      expect(
        (
          await f.pool.query(
            "SELECT status FROM content_retention_receipts WHERE workspace_id=$1 AND id=$2",
            [f.workspaceId, receipt.id],
          )
        ).rows[0].status,
      ).toBe("blocked");
      await f.pool.query(
        "UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1 AND id='late-source'",
        [f.workspaceId],
      );
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    for (const toggle of [
      (on: boolean) => ordinaryWorkspaceHold(on),
      (on: boolean) => classHold("publishedVersions", on),
    ]) {
      await toggle(true);
      const result = await operations.purgeApprovedBlobs(actor(), store);
      expect(result).toMatchObject({ removed: 0, finalizedPruning: [] });
      await toggle(false);
    }
    const purged = await operations.purgeApprovedBlobs(actor(),store);
    expect(purged.removed).toBe(1);
    await expect(readFile(join(root, blobHash("a")))).rejects.toThrow();
    expect(await readFile(join(root, blobHash("b")), "utf8")).toBe(
      "owned synthetic head file",
    );
    const stored = (
      await f.pool.query(
        "SELECT status,details FROM content_retention_receipts WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, receipt.id],
      )
    ).rows[0];
    const retry = await operations.purgeApprovedBlobs(actor(),store);
    expect(retry.finalizedPruning).toEqual([]);
    expect(
      await service.executePruning(actor(), {
        planId: p.id,
        previewHash: p.previewHash,
      }),
    ).toEqual(stored.details);
    expect(stored).toMatchObject({
      status: "completed",
      details: { physicalPurgePending: 0, allCopiesErased: false },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  "refinement_evidence",
  "refinement_claims",
  "refinement_outcomes",
] as const)(
  "retained %s blocks answer retirement without returning its private body",
  async (table) => {
    await f.pool.query(
      "INSERT INTO runtime_answers VALUES($1,'pinned-answer','editor',$2)",
      [
        f.workspaceId,
        {
          id: "pinned-answer",
          answer: "private",
          citations: [],
          inputEnvelope: { pageIds: [], sourceIds: [] },
        },
      ],
    );
    await f.pool.query(
      `INSERT INTO ${table}(workspace_id,id,data) VALUES($1,'retained-consumer',$2)`,
      [
        f.workspaceId,
        { answerId: "pinned-answer", content: "PRIVATE_RETAINED_BODY" },
      ],
    );
    const p = await service.previewPruning(actor(), {
      selection: [{ kind: "runtime-answer", id: "pinned-answer" }],
    });
    expect(p.records[0].eligible).toBe(false);
    expect(p.records[0].reasons).toContain("UNKNOWN_REFERENCE");
    expect(JSON.stringify(p)).not.toContain("PRIVATE_RETAINED_BODY");
  },
);
test("changed policy and blocked execution produce an explicit failure receipt and preserve the selected artifact", async () => {
  const s = await attachment(),
    p = await plan([s]);
  await service.setPolicy(actor(), {
    expectedRevision: 0,
    policy: {
      enabled: false,
      drafts: null,
      publishedVersions: null,
      sourceVersions: null,
      runtimeResults: null,
    },
  });
  await expect(
    service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    }),
  ).rejects.toThrow("RETENTION_PREVIEW_STALE");
  const receipt = (
    await f.pool.query(
      "SELECT status,details FROM content_retention_receipts WHERE workspace_id=$1 AND details->>'planId'=$2",
      [f.workspaceId, p.id],
    )
  ).rows[0];
  expect(receipt).toMatchObject({
    status: "failed",
    details: { code: "RETENTION_PREVIEW_STALE", allCopiesErased: false },
  });
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
        [f.workspaceId],
      )
    ).rowCount,
  ).toBe(1);
});
test("direct granular recovery hook also requires the exclusive quarantine mutation gate", async () => {
  const { replayGranularPruning } = await import("./granular");
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await expect(replayGranularPruning(db, f.workspaceId)).rejects.toThrow(
      "RETENTION_EXCLUSIVE_GATE_REQUIRED",
    );
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("explicit manual selection cannot shorten an existing configured minimum retention period", async () => {
  await f.pool.query(
    "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('young-job',$1,'editor','query','succeeded')",
    [f.workspaceId],
  );
  await service.setPolicy(actor(), {
    expectedRevision: 0,
    policy: {
      enabled: false,
      drafts: null,
      publishedVersions: null,
      sourceVersions: null,
      runtimeResults: 30,
    },
  });
  const p = await service.previewPruning(actor(), {
    selection: [{ kind: "runtime-job", id: "young-job" }],
  });
  expect(p.records[0].eligible).toBe(false);
  expect(p.records[0].reasons).toContain("MINIMUM_RETENTION_PERIOD");
});

test.each([false, true])(
  "signed current artifact ledger replays restored attachment history; current hold=%s keeps recovery fenced",
  async (held) => {
    const { captureRecoveryLedger, readRecoveryLedger } =
      await import("../operations/recovery");
    const selected = await attachment();
    const old = (
      await f.pool.query(
        "SELECT * FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
        [f.workspaceId],
      )
    ).rows[0];
    const p = await plan([selected]);
    await service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    });
    const encryption = "owned-granular-encryption".repeat(3),
      signing = "independent-granular-signature".repeat(3);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, encryption, signing),
      encryption,
      signing,
    );
    const artifact = ledger.erasedArtifacts!.find(
      (a) =>
        a.workspace_id === f.workspaceId &&
        a.artifact_kind === "attachment-version",
    )!;
    expect(artifact.artifact_id).toBe("file-slot/1/old-file");
    const db = await f.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(822025)");
      await db.query(
        "DELETE FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_kind='attachment-version'",
        [f.workspaceId],
      );
      await db.query(
        "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          f.workspaceId,
          old.id,
          old.parent_kind,
          old.parent_id,
          old.sha256,
          old.size,
          old.mime,
          old.filename,
          old.scan_state,
          old.created_by,
          old.created_at,
        ],
      );
      await db.query(
        "INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file')",
        [f.workspaceId],
      );
      await db.query(
        "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          artifact.workspace_id,
          artifact.artifact_kind,
          artifact.artifact_id,
          JSON.stringify(artifact.hashes),
          artifact.preview_hash,
          artifact.approved_by,
          JSON.stringify(artifact.purge_lineage),
        ],
      );
      if (held)
        await db.query(
          "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'restored-hold','source','source-a','fixture-owner')",
          [f.workspaceId],
        );
      if (held) {
        await expect(
          replayRetentionTombstones(db, f.workspaceId),
        ).rejects.toThrow("RETENTION_REPLAY_REFERENCE_CONFLICT");
        expect(
          (
            await db.query(
              "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
              [f.workspaceId],
            )
          ).rowCount,
        ).toBe(1);
      } else {
        await replayRetentionTombstones(db, f.workspaceId);
        expect(
          (
            await db.query(
              "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
              [f.workspaceId],
            )
          ).rowCount,
        ).toBe(0);
      }
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  },
);

test.each([false, true])(
  "private consumer identifiers remain hidden in preview, status, blocked errors and receipts; mentions=%s",
  async (mentions) => {
    const selected = await attachment();
    const privateId = "private-consumer-identifier-78231";
    await f.pool.query(
      "INSERT INTO board_posts(workspace_id,id,author_id,kind,visibility,title,body) VALUES($1,$2,'editor','voc','private','PRIVATE_CONSUMER_TITLE',$3)",
      [
        f.workspaceId,
        privateId,
        mentions ? "old-file" : "unrelated private text",
      ],
    );
    const preview = await service.previewPruning(actor(), {
      selection: [selected],
    });
    expect(preview.records[0].eligible).toBe(false);
    expect(preview.records[0].reasons).toContain("UNKNOWN_REFERENCE");
    expect(preview.records[0].retainedBy).toEqual([]);
    let blocked: unknown;
    try {
      await service.planPruning(actor(), {
        selection: [selected],
        previewHash: preview.hash,
        policyRevision: preview.policyRevision,
      });
    } catch (error) {
      blocked = error instanceof Error ? error.message : error;
    }
    expect(blocked).toBe("RETENTION_SELECTION_BLOCKED");
    const responses = [
      preview,
      await service.listPruning(actor()),
      await service.receipts(actor()),
      blocked,
    ];
    for (const response of responses) {
      expect(JSON.stringify(response)).not.toContain(privateId);
      expect(JSON.stringify(response)).not.toContain("PRIVATE_CONSUMER_TITLE");
      expect(JSON.stringify(response)).not.toContain("board_posts");
    }
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(1);
  },
);

test.each(["attachment-version", "runtime-answer", "runtime-job"] as const)(
  "signed %s ledger fences restored identity changes and conflicting artifact tombstones",
  async (kind) => {
    const selected =
      kind === "attachment-version"
        ? await attachment()
        : { kind, id: "restore-runtime" };
    if (kind === "runtime-answer")
      await f.pool.query(
        "INSERT INTO runtime_answers VALUES($1,'restore-runtime','editor',$2)",
        [
          f.workspaceId,
          {
            id: "restore-runtime",
            answer: "ORIGINAL_PRIVATE_ANSWER",
            citations: [{ pageId: "topic", version: 2 }],
            inputEnvelope: { pageIds: [], sourceIds: [] },
          },
        ],
      );
    if (kind === "runtime-job")
      await f.pool.query(
        "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('restore-runtime',$1,'editor','query','succeeded')",
        [f.workspaceId],
      );
    const sourceDatabase = (
      await f.pool.query("SELECT current_database() AS name")
    ).rows[0].name;
    // In both checkpoints the answer has identical signed content. Only the
    // later checkpoint has the cited historical version that existed at approval.
    let earlyAnswerDump: Buffer | undefined;
    if (kind === "runtime-answer") {
      earlyAnswerDump = run(["pg_dump", "-d", sourceDatabase, "-Fc"]);
      await f.pool.query(
        "INSERT INTO versions(workspace_id,page_id,number,data) SELECT workspace_id,page_id,2,jsonb_set(data,'{number}','2') FROM versions WHERE workspace_id=$1 AND page_id='topic' AND number=1",
        [f.workspaceId],
      );
    }
    const dump = run(["pg_dump", "-d", sourceDatabase, "-Fc"]);
    const p = await plan([selected]);
    await service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    });
    const encryption = "owned-granular-restore-encryption".repeat(3),
      signing = "independent-granular-restore-signature".repeat(3);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, encryption, signing),
      encryption,
      signing,
    );
    const artifact = ledger.erasedArtifacts!.find(
      (a) => a.workspace_id === f.workspaceId && a.artifact_kind === kind,
    )!;
    const historical = structuredClone(ledger);
    for (const item of historical.erasedArtifacts ?? []) {
      delete item.purge_lineage;
      delete item.purge_size;
      delete item.purge_completed;
    }
    const partial = structuredClone(ledger);
    const partialArtifact = partial.erasedArtifacts!.find(a =>
      a.workspace_id === artifact.workspace_id && a.artifact_kind === kind && a.artifact_id === artifact.artifact_id
    )!;
    delete partialArtifact.purge_lineage;
    const partialLedger = readRecoveryLedger(
      sealExport(partial, encryption, signing), encryption, signing,
    );
    // Authenticate the field-absent format of a pre-migration synthetic ledger.
    const legacyLedger = readRecoveryLedger(
      sealExport(historical, encryption, signing),
      encryption,
      signing,
    );
    const table =
      kind === "attachment-version"
        ? "storage_blobs"
        : kind === "runtime-answer"
          ? "runtime_answers"
          : "runtime_jobs";
    const restoredId =
      kind === "attachment-version" ? "old-file" : "restore-runtime";
    for (const checkpoint of [
      "exact",
      "changed-identity",
      "conflicting-ledger",
      ...(kind === "attachment-version"
        ? ([
            "conflicting-purge-lineage",
            "changed-attachment-parent",
            "changed-attachment-size",
            "partial-signed-proof",
            "legacy-without-purge-lineage",
          ] as const)
        : []),
      ...(kind === "runtime-answer"
        ? (["unsigned-extra", "missing-cited-version"] as const)
        : []),
    ] as const) {
      const database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
      let restored: Pool | undefined,
        created = false;
      try {
        run(["createdb", database]);
        created = true;
        run(
          ["pg_restore", "--no-owner", "--exit-on-error", "-d", database],
          checkpoint === "missing-cited-version" ? earlyAnswerDump! : dump,
        );
        const url = new URL(process.env.TEST_DATABASE_URL!);
        url.pathname = "/" + database;
        restored = new Pool({ connectionString: url.href });
        if (checkpoint === "legacy-without-purge-lineage") {
          // This file shares one source fixture DB across its synthetic cases.
          // The old dump had none of migration 154's fields in any workspace.
          // Reconstruct that schema only on this invocation's fresh restore DB.
          await restored.query("ALTER TABLE operations_erased_artifacts DROP COLUMN purge_completed, DROP COLUMN purge_size, DROP COLUMN purge_lineage");
          await restored.query("ALTER TABLE operations_recovery_releases DROP COLUMN content_required, DROP COLUMN content_verified, DROP COLUMN content_binding");
          await restored.query("ALTER TABLE operations_legal_holds DROP COLUMN class_release_sequence");
          await restored.query("DROP TABLE operations_recovery_class_observations");
          await restored.query("DELETE FROM schema_migrations WHERE version=154");
        }
        if (checkpoint === "changed-attachment-size")
          await restored.query("UPDATE storage_blobs SET size=size+1 WHERE workspace_id=$1 AND id='old-file'",[f.workspaceId]);
        if (checkpoint === "missing-cited-version") {
          expect(
            (
              await restored.query(
                "SELECT 1 FROM versions WHERE workspace_id=$1 AND page_id='topic' AND number=2",
                [f.workspaceId],
              )
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await restored.query(
                "SELECT encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex') AS hash FROM runtime_answers a WHERE workspace_id=$1 AND id='restore-runtime'",
                [f.workspaceId],
              )
            ).rows[0].hash,
          ).toBe(artifact.identity_hash);
        }
        if (
          checkpoint === "changed-identity" ||
          checkpoint === "conflicting-ledger"
        ) {
          if (kind === "attachment-version")
            await restored.query(
              "UPDATE storage_blobs SET sha256=$2 WHERE workspace_id=$1 AND id='old-file'",
              [f.workspaceId, "e".repeat(64)],
            );
          if (kind === "runtime-answer")
            await restored.query(
              "UPDATE runtime_answers SET data=jsonb_set(data,'{answer}','\"DIFFERENT_PRIVATE_ANSWER\"') WHERE workspace_id=$1 AND id='restore-runtime'",
              [f.workspaceId],
            );
          if (kind === "runtime-job")
            await restored.query(
              "UPDATE runtime_jobs SET error_code='DIFFERENT_RESTORED_RECORD' WHERE workspace_id=$1 AND id='restore-runtime'",
              [f.workspaceId],
            );
        }
        if (checkpoint === "changed-attachment-parent") {
          const alternate = "alternate-parent";
          await restored.query("INSERT INTO resources VALUES($1,'page',$2)", [
            f.workspaceId,
            alternate,
          ]);
          await restored.query(
            "INSERT INTO pages(workspace_id,id,data) SELECT workspace_id,$2,jsonb_set(data,'{id}',to_jsonb($2::text)) FROM pages WHERE workspace_id=$1 AND id='topic'",
            [f.workspaceId, alternate],
          );
          await restored.query(
            "INSERT INTO versions(workspace_id,page_id,number,data) SELECT workspace_id,$2,number,data FROM versions WHERE workspace_id=$1 AND page_id='topic'",
            [f.workspaceId, alternate],
          );
          await restored.query(
            "UPDATE storage_attachment_slots SET parent_id=$2 WHERE workspace_id=$1 AND id='file-slot'",
            [f.workspaceId, alternate],
          );
          await restored.query(
            "UPDATE storage_blobs SET parent_id=$2 WHERE workspace_id=$1 AND id=ANY($3::text[])",
            [f.workspaceId, alternate, ["old-file", "head-file"]],
          );
        }
        if (checkpoint === "conflicting-purge-lineage") {
          await restored.query(
            "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash,purge_lineage) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              f.workspaceId,
              kind,
              artifact.artifact_id,
              JSON.stringify(artifact.hashes),
              artifact.preview_hash,
              artifact.approved_by,
              artifact.identity_hash,
              JSON.stringify([{ kind: "page", id: "unrelated" }]),
            ],
          );
        }
        if (checkpoint === "conflicting-ledger") {
          const changedHash =
            kind === "attachment-version"
              ? "e".repeat(64)
              : (
                  await restored.query(
                    `SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS hash FROM "${table}" t WHERE workspace_id=$1 AND id=$2`,
                    [f.workspaceId, restoredId],
                  )
                ).rows[0].hash;
          await restored.query(
            "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [
              artifact.workspace_id,
              artifact.artifact_kind,
              artifact.artifact_id,
              JSON.stringify(
                kind === "attachment-version" ? [changedHash] : [],
              ),
              artifact.preview_hash,
              artifact.approved_by,
              kind === "attachment-version" ? null : changedHash,
            ],
          );
        }
        if (checkpoint === "unsigned-extra") {
          await restored.query(
            "INSERT INTO runtime_answers VALUES($1,'unsigned-extra-runtime','editor',$2)",
            [
              f.workspaceId,
              {
                id: "unsigned-extra-runtime",
                answer: "UNAPPROVED_CURRENT_CONTENT",
                citations: [],
                inputEnvelope: { pageIds: [], sourceIds: [] },
              },
            ],
          );
          await restored.query(
            "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,identity_hash) SELECT workspace_id,'runtime-answer',id,'[]',$2,'fixture-owner',encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') FROM runtime_answers t WHERE workspace_id=$1 AND id='unsigned-extra-runtime'",
            [f.workspaceId, "e".repeat(64)],
          );
        }
        if (checkpoint === "exact") {
          const restoredRecord = (
            await restored.query(
              `SELECT to_jsonb(t) AS data FROM "${table}" t WHERE workspace_id=$1 AND id=$2`,
              [f.workspaceId, restoredId],
            )
          ).rows[0].data;
          const secured = await secureRestoredDatabase(restored, ledger);
          if (kind === "attachment-version")
            expect(secured.deletedHashes).not.toContain(artifact.hashes[0]);
          else {
            expect(artifact.hashes).toEqual([]);
            expect(artifact.identity_hash).toMatch(/^[a-f0-9]{64}$/);
            expect(secured.deletedHashes).not.toContain(artifact.identity_hash);
          }
          expect(
            (
              await restored.query(
                `SELECT 1 FROM "${table}" WHERE workspace_id=$1 AND id=$2`,
                [f.workspaceId, restoredId],
              )
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await restored.query(
                "SELECT hashes FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_kind=$2 AND artifact_id=$3",
                [artifact.workspace_id, kind, artifact.artifact_id],
              )
            ).rows[0].hashes,
          ).toEqual(artifact.hashes);
          await expect(
            restored.query(
              `INSERT INTO "${table}" SELECT * FROM jsonb_populate_record(NULL::"${table}",$1::jsonb)`,
              [JSON.stringify(restoredRecord)],
            ),
          ).rejects.toThrow("RETENTION_ARTIFACT_RETIRED");
          await restored.query(
            `INSERT INTO "${table}" SELECT * FROM jsonb_populate_record(NULL::"${table}",$1::jsonb)`,
            [
              JSON.stringify({
                ...restoredRecord,
                id: restoredId + "-unretired",
              }),
            ],
          );
          await expect(
            restored.query(
              `UPDATE "${table}" SET id=$3 WHERE workspace_id=$1 AND id=$2`,
              [f.workspaceId, restoredId + "-unretired", restoredId],
            ),
          ).rejects.toThrow("RETENTION_ARTIFACT_RETIRED");
        } else {
          await expect(
            secureRestoredDatabase(
              restored,
              checkpoint === "legacy-without-purge-lineage"
                ? legacyLedger
                : checkpoint === "partial-signed-proof" ? partialLedger : ledger,
            ),
            checkpoint,
          ).rejects.toThrow(
            checkpoint === "conflicting-ledger" ||
              checkpoint === "partial-signed-proof" ||
              checkpoint === "conflicting-purge-lineage" ||
              checkpoint === "unsigned-extra"
              ? "RECOVERY_ARTIFACT_LEDGER_CONFLICT"
              : "RETENTION_REPLAY_REFERENCE_CONFLICT",
          );
          expect(
            (
              await restored.query(
                `SELECT 1 FROM "${table}" WHERE workspace_id=$1 AND id=$2`,
                [f.workspaceId, restoredId],
              )
            ).rowCount,
          ).toBe(1);
        }
        expect(
          (
            await restored.query(
              "SELECT 1 FROM operations_tombstones WHERE workspace_id=$1 AND id='restore-quarantine'",
              [f.workspaceId],
            )
          ).rowCount,
        ).toBe(1);
        await expect(assertOperationalStartup(restored)).rejects.toThrow(
          "RESTORED_DATABASE_QUARANTINED_CURRENT_IDENTITY_IMPORT_REQUIRED",
        );
      } finally {
        await restored?.end();
        if (created) run(["dropdb", "--force", database]);
      }
    }
  },
  // This test performs pg_dump and checks multiple independent pg_restore checkpoints.
  30000,
);

test("opaque consumer body matches do not create a reference metadata oracle", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO board_posts(workspace_id,id,author_id,kind,visibility,title,body) VALUES($1,'opaque-oracle','editor','voc','private','private','unrelated')",
    [f.workspaceId],
  );
  const before = await service.previewPruning(actor(), {
    selection: [selected],
  });
  await f.pool.query(
    "UPDATE board_posts SET body='old-file' WHERE workspace_id=$1 AND id='opaque-oracle'",
    [f.workspaceId],
  );
  const after = await service.previewPruning(actor(), {
    selection: [selected],
  });
  expect(after.records[0].reasons).toEqual(before.records[0].reasons);
  expect(after.records[0].retainedBy).toEqual(before.records[0].retainedBy);
  expect(after.records[0].eligible).toBe(false);
});

test.each(["runtime-answer", "runtime-job"] as const)(
  "legacy unbound %s tombstone retains restored content behind the replay fence",
  async (kind) => {
    if (kind === "runtime-answer")
      await f.pool.query(
        "INSERT INTO runtime_answers VALUES($1,'unbound-runtime','editor',$2)",
        [
          f.workspaceId,
          {
            id: "unbound-runtime",
            answer: "restored",
            citations: [],
            inputEnvelope: { pageIds: [], sourceIds: [] },
          },
        ],
      );
    else
      await f.pool.query(
        "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('unbound-runtime',$1,'editor','query','succeeded')",
        [f.workspaceId],
      );
    const db = await f.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(822025)");
      await db.query(
        "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by) VALUES($1,$2,'unbound-runtime','[]',$3,'fixture-owner')",
        [f.workspaceId, kind, "b".repeat(64)],
      );
      await expect(
        replayRetentionTombstones(db, f.workspaceId),
      ).rejects.toThrow("RETENTION_REPLAY_REFERENCE_CONFLICT");
      const table =
        kind === "runtime-answer" ? "runtime_answers" : "runtime_jobs";
      expect(
        (
          await db.query(
            `SELECT 1 FROM "${table}" WHERE workspace_id=$1 AND id='unbound-runtime'`,
            [f.workspaceId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  },
);

test("restored terminal job identity is independent of the recovery session timezone", async () => {
  await f.pool.query(
    "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('timezone-job',$1,'editor','query','succeeded')",
    [f.workspaceId],
  );
  const original = (
    await f.pool.query(
      "SELECT to_jsonb(t) AS data FROM runtime_jobs t WHERE workspace_id=$1 AND id='timezone-job'",
      [f.workspaceId],
    )
  ).rows[0].data;
  const p = await plan([{ kind: "runtime-job", id: "timezone-job" }]);
  await service.executePruning(actor(), {
    planId: p.id,
    previewHash: p.previewHash,
  });
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(822025)");
    const tombstone = (
      await db.query(
        "DELETE FROM operations_erased_artifacts WHERE workspace_id=$1 AND artifact_kind='runtime-job' AND artifact_id='timezone-job' RETURNING to_jsonb(operations_erased_artifacts) AS data",
        [f.workspaceId],
      )
    ).rows[0].data;
    await db.query(
      "INSERT INTO runtime_jobs SELECT * FROM jsonb_populate_record(NULL::runtime_jobs,$1::jsonb)",
      [JSON.stringify(original)],
    );
    await db.query(
      "INSERT INTO operations_erased_artifacts SELECT * FROM jsonb_populate_record(NULL::operations_erased_artifacts,$1::jsonb)",
      [JSON.stringify(tombstone)],
    );
    await db.query("SET LOCAL timezone='Pacific/Honolulu'");
    await replayRetentionTombstones(db, f.workspaceId);
    expect(
      (
        await db.query(
          "SELECT 1 FROM runtime_jobs WHERE workspace_id=$1 AND id='timezone-job'",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test.each(["attachment-version", "runtime-answer", "runtime-job"] as const)(
  "other principal's structured answer cannot reveal private body membership for %s",
  async (kind) => {
    const selected =
      kind === "attachment-version"
        ? await attachment()
        : { kind, id: "selected-artifact" };
    if (kind === "runtime-answer")
      await f.pool.query(
        "INSERT INTO runtime_answers VALUES($1,'selected-artifact','fixture-owner',$2)",
        [
          f.workspaceId,
          {
            id: "selected-artifact",
            answer: "selected own answer",
            citations: [],
            inputEnvelope: { pageIds: [], sourceIds: [] },
          },
        ],
      );
    if (kind === "runtime-job")
      await f.pool.query(
        "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES('selected-artifact',$1,'fixture-owner','query','succeeded')",
        [f.workspaceId],
      );
    const privateId = "other-principal-private-consumer";
    await f.pool.query(
      "INSERT INTO runtime_answers VALUES($1,$2,'reader',$3)",
      [
        f.workspaceId,
        privateId,
        {
          id: privateId,
          answer: "PRIVATE_UNRELATED_BODY",
          citations: [],
          inputEnvelope: { pageIds: [], sourceIds: [] },
        },
      ],
    );
    const before = await service.previewPruning(actor(), {
      selection: [selected],
    });
    const statusBefore = await service.listPruning(actor());
    await f.pool.query(
      "UPDATE runtime_answers SET data=jsonb_set(data,'{answer}',to_jsonb($3::text)) WHERE workspace_id=$1 AND id=$2",
      [
        f.workspaceId,
        privateId,
        kind === "attachment-version" ? "old-file" : "selected-artifact",
      ],
    );
    const after = await service.previewPruning(actor(), {
      selection: [selected],
    });
    expect(after.records[0].reasons).toEqual(before.records[0].reasons);
    expect(after.records[0].eligible).toBe(before.records[0].eligible);
    expect(before.records[0]).toMatchObject({
      eligible: false,
      reasons: ["UNKNOWN_REFERENCE"],
      retainedBy: [],
    });
    await expect(
      service.planPruning(actor(), {
        selection: [selected],
        previewHash: after.hash,
        policyRevision: after.policyRevision,
      }),
    ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
    for (const response of [
      before,
      after,
      statusBefore,
      await service.listPruning(actor()),
      await service.receipts(actor()),
    ]) {
      expect(JSON.stringify(response)).not.toContain(privateId);
      expect(JSON.stringify(response)).not.toContain("PRIVATE_UNRELATED_BODY");
    }
  },
);

test("own readable structured answer keeps body-aware protection and appears in own candidate status", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO runtime_answers VALUES($1,'own-readable-answer','fixture-owner',$2)",
    [
      f.workspaceId,
      {
        id: "own-readable-answer",
        answer: "unrelated own body",
        citations: [],
        inputEnvelope: { pageIds: [], sourceIds: [] },
      },
    ],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [selected] }))
      .records[0].eligible,
  ).toBe(true);
  expect(
    (await service.listPruning(actor())).items.some(
      (r) =>
        r.selection.kind === "runtime-answer" &&
        r.selection.id === "own-readable-answer",
    ),
  ).toBe(true);
  await f.pool.query(
    "UPDATE runtime_answers SET data=jsonb_set(data,'{answer}','\"old-file\"') WHERE workspace_id=$1 AND id='own-readable-answer'",
    [f.workspaceId],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [selected] }))
      .records[0],
  ).toMatchObject({
    eligible: false,
    reasons: ["UNKNOWN_REFERENCE"],
    retainedBy: [],
  });
});

test("revoked current source access makes an own structured answer an opaque blocker independent of body", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO resources(workspace_id,kind,id) VALUES($1,'source','consumer-source')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'source','consumer-source','fixture-owner')",
    [f.workspaceId],
  );
  // A current ACL alone does not establish that the canonical source exists.
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) SELECT workspace_id,'consumer-source',jsonb_set(data,'{id}',to_jsonb('consumer-source'::text)) FROM sources WHERE workspace_id=$1 AND id='source-a'",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO runtime_answers VALUES($1,'own-revoked-answer','fixture-owner',$2)",
    [
      f.workspaceId,
      {
        id: "own-revoked-answer",
        answer: "unrelated private body",
        citations: [],
        inputEnvelope: { pageIds: [], sourceIds: ["consumer-source"] },
      },
    ],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [selected] }))
      .records[0].eligible,
  ).toBe(true);
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND resource_id='consumer-source' AND principal_id='fixture-owner'",
    [f.workspaceId],
  );
  const before = await service.previewPruning(actor(), {
    selection: [selected],
  });
  await f.pool.query(
    "UPDATE runtime_answers SET data=jsonb_set(data,'{answer}','\"old-file\"') WHERE workspace_id=$1 AND id='own-revoked-answer'",
    [f.workspaceId],
  );
  const after = await service.previewPruning(actor(), {
    selection: [selected],
  });
  expect(before.records[0].eligible).toBe(false);
  expect(after.records[0].reasons).toEqual(before.records[0].reasons);
  expect(JSON.stringify(await service.listPruning(actor()))).not.toContain(
    "own-revoked-answer",
  );
});

test("pending own structured answer is opaque and absent from candidate enumeration", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO runtime_answers VALUES($1,'pending-own-answer','fixture-owner',$2)",
    [
      f.workspaceId,
      {
        id: "pending-own-answer",
        answer: "unrelated hidden body",
        requestAuthorizationPending: true,
        citations: [],
        inputEnvelope: { pageIds: [], sourceIds: [] },
      },
    ],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [selected] }))
      .records[0].eligible,
  ).toBe(false);
  expect(JSON.stringify(await service.listPruning(actor()))).not.toContain(
    "pending-own-answer",
  );
});

test.each([false, true])(
  "recovery keeps an unselected private structured answer protected independent of attachment mention=%s",
  async (mentions) => {
    await attachment();
    await f.pool.query(
      "INSERT INTO runtime_answers VALUES($1,'private-replay-answer','reader',$2)",
      [
        f.workspaceId,
        {
          id: "private-replay-answer",
          answer: mentions ? "old-file" : "unrelated private body",
          citations: [],
          inputEnvelope: { pageIds: [], sourceIds: [] },
        },
      ],
    );
    const db = await f.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(822025)");
      await db.query(
        "INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage) VALUES($1,'attachment-version','file-slot/1/old-file',$2,$3,'fixture-owner',$4)",
        [
          f.workspaceId,
          JSON.stringify([blobHash("a")]),
          "a".repeat(64),
          JSON.stringify(attachmentOrigin),
        ],
      );
      await expect(
        replayRetentionTombstones(db, f.workspaceId),
      ).rejects.toThrow("RETENTION_REPLAY_REFERENCE_CONFLICT");
      expect(
        (
          await db.query(
            "SELECT 1 FROM storage_blobs WHERE workspace_id=$1 AND id='old-file'",
            [f.workspaceId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  },
);

test("an own answer with malformed citations remains an opaque consumer", async () => {
  const selected = await attachment();
  await f.pool.query(
    "INSERT INTO runtime_answers VALUES($1,'own-malformed-answer','fixture-owner',$2)",
    [
      f.workspaceId,
      {
        id: "own-malformed-answer",
        answer: "unrelated private body",
        citations: "not-an-array",
        inputEnvelope: { pageIds: [], sourceIds: [] },
      },
    ],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [selected] }))
      .records[0].eligible,
  ).toBe(false);
  expect(JSON.stringify(await service.listPruning(actor()))).not.toContain(
    "own-malformed-answer",
  );
});

async function ordinaryWorkspaceHold(
  active: boolean,
  resource?: { kind: "source" | "page" | "workspace"; id: string },
) {
  const handler = operationsRoutes(
    new OperationsService(f.pool, authorizeInTransaction),
  );
  expect(
    await handler({
      method: "POST",
      path: "/api/v1/operations/legal-holds",
      ctx: actor(),
      body: {
        resource: resource ?? { kind: "workspace", id: f.workspaceId },
        active,
        confirm: "CHANGE_LEGAL_HOLD",
      },
      send: () => {},
    }),
  ).toBe(true);
}
async function classHold(
  contentClass: "publishedVersions" | "sourceVersions",
  enabled: boolean,
) {
  await service.setHold(actor(), {
    contentClass,
    enabled,
    reason: "synthetic class obligation",
    expectedPolicyRevision: 0,
  });
}
test.each(["page", "source"] as const)(
  "%s attachment class hold survives ordinary workspace release and replacement",
  async (kind) => {
    const selection = [await attachment(kind)],
      contentClass = kind === "page" ? "publishedVersions" : "sourceVersions";
    await classHold(contentClass, true);
    for (const active of [false, true, false]) {
      await ordinaryWorkspaceHold(active);
      expect(
        (
          await f.pool.query(
            "SELECT active FROM operations_legal_holds WHERE workspace_id=$1 AND id=$2",
            [f.workspaceId, "retention-class-" + contentClass],
          )
        ).rows,
      ).toEqual([{ active: true }]);
      expect(
        (await service.previewPruning(actor(), { selection })).records[0]
          .reasons,
      ).toContain("LEGAL_HOLD");
    }
  },
);
test.each(["page", "source"] as const)(
  "typed legacy class-only %s attachment remains held without a workspace mirror",
  async (kind) => {
    const selection = [await attachment(kind)],
      contentClass = kind === "page" ? "publishedVersions" : "sourceVersions";
    await classHold(contentClass, true);
    // A typed older snapshot can retain the class table without a newer mirror.
    await f.pool.query(
      "DELETE FROM operations_legal_holds WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, "retention-class-" + contentClass],
    );
    expect(
      (await service.previewPruning(actor(), { selection })).records[0].reasons,
    ).toContain("LEGAL_HOLD");
  },
);
test("class release preserves independent ordinary hold; ordinary release preserves source/workspace erasure and signed current holds", async () => {
  const op = new OperationsService(f.pool, authorizeInTransaction);
  await classHold("sourceVersions", true);
  await ordinaryWorkspaceHold(false);
  for (const scope of [
    { scope: "resource", resource: { kind: "source", id: "source-a" } },
    { scope: "workspace" },
  ])
    expect((await previewErasure(op, actor(), scope)).legalHold).toBe(true);
  const key = "current-hold-encryption".repeat(3),
    sign = "independent-hold-signature".repeat(3);
  const ledger = readRecoveryLedger(
    await captureRecoveryLedger(f.pool, key, sign),
    key,
    sign,
  );
  expect(ledger.legalHolds).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "retention-class-sourceVersions",
        active: true,
      }),
    ]),
  );
  await ordinaryWorkspaceHold(true);
  await ordinaryWorkspaceHold(true, { kind: "source", id: "source-a" });
  await ordinaryWorkspaceHold(true, { kind: "page", id: "topic" });
  await classHold("publishedVersions", true);
  await classHold("sourceVersions", false);
  expect(
    (
      await f.pool.query(
        "SELECT active FROM operations_legal_holds WHERE workspace_id=$1 AND id='retention-class-publishedVersions'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([{ active: true }]);
  expect(
    (await previewErasure(op, actor(), { scope: "workspace" })).legalHold,
  ).toBe(true);
  expect(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM operations_legal_holds WHERE workspace_id=$1 AND active AND id<>$2",
        [f.workspaceId, "retention-class-sourceVersions"],
      )
    ).rows[0].n,
  ).toBe(4);
});

test("current signed class mirror survives ordinary release and protects an older restored source/workspace", async () => {
  const sourceDatabase = (
    await f.pool.query("SELECT current_database() AS name")
  ).rows[0].name;
  const dump = run(["pg_dump", "-d", sourceDatabase, "-Fc"]);
  await classHold("publishedVersions", true);
  await ordinaryWorkspaceHold(false);
  const key = "restore-current-hold-key".repeat(3),
    sign = "restore-independent-hold-signature".repeat(3);
  const ledger = readRecoveryLedger(
    await captureRecoveryLedger(f.pool, key, sign),
    key,
    sign,
  );
  const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = "/" + name;
  let restored: Pool | undefined;
  try {
    await f.pool.query(`CREATE DATABASE ${name}`);
    run(["pg_restore", "--no-owner", "--no-privileges", "-d", name], dump);
    restored = new Pool({ connectionString: url.href });
    await secureRestoredDatabase(restored, ledger);
    expect(
      (
        await restored.query(
          "SELECT active FROM operations_legal_holds WHERE workspace_id=$1 AND id='retention-class-publishedVersions'",
          [f.workspaceId],
        )
      ).rows,
    ).toEqual([{ active: true }]);
    for (const entireWorkspace of [false, true]) {
      const db = await restored.connect();
      try {
        await db.query("BEGIN");
        await expect(
          replayProductErasure(
            db,
            f.workspaceId,
            [{ kind: "source", id: "source-a" }],
            entireWorkspace,
          ),
        ).rejects.toThrow("LEGAL_HOLD_BLOCKS_RECOVERY_ERASURE");
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    }
    expect(
      (
        await restored.query(
          "SELECT count(*)::int AS n FROM sources WHERE workspace_id=$1",
          [f.workspaceId],
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    await restored?.end();
    await f.pool.query(`DROP DATABASE IF EXISTS ${name}`);
  }
}, 60000);
test("a late class hold and ordinary release invalidate an already independently approved attachment plan", async () => {
  const selected = await attachment(),
    p = await plan([selected]);
  await classHold("publishedVersions", true);
  await ordinaryWorkspaceHold(false);
  await expect(
    service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    }),
  ).rejects.toThrow("RETENTION_PREVIEW_STALE");
  expect(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM storage_attachment_versions WHERE workspace_id=$1 AND revision=1",
        [f.workspaceId],
      )
    ).rows[0].n,
  ).toBe(1);
});

test.each(["missing", "inactive"] as const)(
  "existing active class with %s mirror still protects erasure and current signed ledger",
  async (state) => {
    await classHold("sourceVersions", true);
    await f.pool.query(
      state === "missing"
        ? "DELETE FROM operations_legal_holds WHERE workspace_id=$1 AND id='retention-class-sourceVersions'"
        : "UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1 AND id='retention-class-sourceVersions'",
      [f.workspaceId],
    );
    const op = new OperationsService(f.pool, authorizeInTransaction);
    for (const scope of [
      { scope: "resource", resource: { kind: "source", id: "source-a" } },
      { scope: "workspace" },
    ])
      expect((await previewErasure(op, actor(), scope)).legalHold).toBe(true);
    const key = "legacy-current-hold-key".repeat(3),
      sign = "legacy-independent-hold-signature".repeat(3);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, key, sign),
      key,
      sign,
    );
    expect(ledger.legalHolds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "retention-class-sourceVersions",
          active: true,
        }),
      ]),
    );
  },
);

test.each([
  { name: "wrong citation type", citations: {} },
  { name: "missing citations", citations: undefined },
  {
    name: "pending authorization",
    citations: [],
    requestAuthorizationPending: true,
  },
  {
    name: "unknown authorization state",
    citations: [],
    requestAuthorizationPending: null,
  },
  {
    name: "missing exact version",
    citations: [{ pageId: "topic", version: 999 }],
  },
])(
  "explicit selection preserves an answer with $name",
  async ({ name, ...metadata }) => {
    const selection = [{ kind: "runtime-answer", id: "owned-answer" }];
    await f.pool.query(
      "INSERT INTO runtime_answers VALUES($1,'owned-answer','fixture-owner',$2)",
      [
        f.workspaceId,
        { inputEnvelope: { pageIds: [], sourceIds: ["source-a"] }, ...metadata },
      ],
    );
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='reviewer'",
      [f.workspaceId],
    );
    const receiptId = randomUUID();
    await f.pool.query(
      "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,0,'blocked','fixture-owner',$4)",
      [f.workspaceId, receiptId, "f".repeat(64), { selection, reasons: ["UNKNOWN_LINEAGE"] }],
    );
    for (const principal of [actor(), reviewer()]) {
      await expect(service.previewPruning(principal, { selection })).rejects.toThrow("NOT_FOUND");
      expect((await service.receipts(principal)).items.some(r => r.id === receiptId)).toBe(false);
      await expect(service.planPruning(principal, {
        selection, previewHash: "f".repeat(64), policyRevision: 0,
      })).rejects.toThrow(principal.principalId === actor().principalId ? "NOT_FOUND" : "OWNER_REQUIRED");
    }
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM runtime_answers WHERE workspace_id=$1 AND id='owned-answer'",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(1);
  },
);

test.each([false, true])(
  "shared bytes are retained by another workspace with known held or unbound legacy provenance (legacy=%s)",
  async (legacy) => {
    const origin = await attachment(),
      p = await plan([origin]);
    await service.executePruning(actor(), {
      planId: p.id,
      previewHash: p.previewHash,
    });
    const otherWorkspace = randomUUID();
    await f.pool.query("INSERT INTO workspaces VALUES($1)", [otherWorkspace]);
    const lineage = legacy
      ? null
      : JSON.stringify([{ kind: "page", id: "other-page" }]);
    await f.pool.query(
      `INSERT INTO operations_erased_artifacts(workspace_id,artifact_kind,artifact_id,hashes,preview_hash,approved_by,purge_lineage)
    VALUES ($1,'attachment-version','legacy/1/other',$2,'legacy','other',$3)`,
      [otherWorkspace, JSON.stringify([blobHash("a")]), lineage],
    );
    if (!legacy)
      await f.pool.query(
        "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'external','page','other-page','other')",
        [otherWorkspace],
      );
    const ops = new OperationsService(f.pool, authorizeInTransaction, {
      physicalDeletionGateConfirmed: true,
    });
    const result = await ops.purgeApprovedBlobs(actor(), async () => {
      throw Error("UNBOUND_LEGACY_FILE");
    });
    expect(result).toMatchObject({ removed: 0, finalizedPruning: [] });
  },
);

test("durable host removal can be acknowledged after SQL rollback and a new hold without another unlink", async () => {
  const { PhysicalDeletionStore } = await import("../operations/filesystem");
  const { realpath } = await import("node:fs/promises");
  const root = await mkdtemp(join(await realpath(tmpdir()),"akh-r3-host-"));
  const bytes = Buffer.from(f.workspaceId+"a"), hash=blobHash("a");
  const ops = new OperationsService(f.pool,authorizeInTransaction,{physicalDeletionGateConfirmed:true});
  const purge = () => operationsRoutes(ops,undefined,new PhysicalDeletionStore(root, "synthetic-witness-key".repeat(3)))({
    method:"POST",path:"/api/v1/operations/tombstones/purge-blobs",ctx:actor(),
    body:{confirm:"PURGE_PREVIOUSLY_APPROVED_BLOBS"},send:()=>{},
  });
  try {
    const selection=await attachment();
    await f.pool.query("UPDATE storage_blobs SET size=$2 WHERE workspace_id=$1 AND id='old-file'",[f.workspaceId,bytes.length]);
    await writeFile(join(root,hash),bytes);
    const planId=await plan([selection]);
    await service.executePruning(actor(),{planId:planId.id,previewHash:planId.previewHash});
    await f.pool.query("CREATE FUNCTION r3_fail_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TEST_ACK_FAILURE'; END $$");
    await f.pool.query("CREATE TRIGGER r3_fail_ack BEFORE UPDATE OF purge_completed ON operations_erased_artifacts FOR EACH ROW EXECUTE FUNCTION r3_fail_ack()");
    try { await expect(purge()).rejects.toThrow("TEST_ACK_FAILURE"); }
    finally { await f.pool.query("DROP TRIGGER r3_fail_ack ON operations_erased_artifacts"); }
    await expect(readFile(join(root,hash))).rejects.toMatchObject({code:"ENOENT"});
    await ordinaryWorkspaceHold(true);
    await purge();
    const stored=await f.pool.query("SELECT purge_completed FROM operations_erased_artifacts WHERE workspace_id=$1 AND hashes ? $2",[f.workspaceId,hash]);
    expect(stored.rows[0].purge_completed).toBe(true);
    expect((await service.executePruning(actor(),{planId:planId.id,previewHash:planId.previewHash})).status).toBe("completed");
    expect((await f.pool.query("SELECT 1 FROM operations_legal_holds WHERE workspace_id=$1 AND active",[f.workspaceId])).rowCount).toBe(1);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("only a newer signed class release from the bound source clears an archived obligation", async () => {
  const w = f.workspaceId, other = randomUUID();
  const key = "class-authority-encryption".repeat(3), signing = "class-authority-signing".repeat(3);
  const capture = async () => readRecoveryLedger(await captureRecoveryLedger(f.pool, key, signing), key, signing);
  await classHold("publishedVersions", true);
  await classHold("publishedVersions", false);
  const beforeOrdinaryPlacements = await capture();
  await ordinaryWorkspaceHold(true);
  await ordinaryWorkspaceHold(true, {kind:"source",id:"source-a"});
  await ordinaryWorkspaceHold(true, {kind:"page",id:"topic"});
  await f.pool.query("INSERT INTO workspaces VALUES($1)", [other]);
  await f.pool.query("INSERT INTO content_retention_holds(workspace_id,content_class,reason,placed_by) VALUES($1,'publishedVersions','legacy','fixture-owner')", [other]);
  const earlier = await capture();
  await classHold("publishedVersions", true);
  await classHold("sourceVersions", true);
  const source = earlier.source!;
  const dump = run(["pg_dump", "-d", source.database, "-Fc"]);
  const identity = {...source, backupId:randomUUID(), databaseSha256:createHash("sha256").update(dump).digest("hex")};
  const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = "/" + name;
  await f.pool.query(`CREATE DATABASE ${name}`);
  let restored: Pool | undefined;
  try {
    run(["pg_restore","--no-owner","--no-privileges","-d",name], dump);
    const db = restored = new Pool({connectionString:url.href});
    const rows = async () => (await db.query("SELECT workspace_id,content_class FROM content_retention_holds WHERE workspace_id=ANY($1) ORDER BY workspace_id,content_class", [[w,other]])).rows;
    const initial = await rows();
    expect(initial).toHaveLength(3);
    const held = await capture();
    // This inventory has a current-only reserved ID. An empty reader list
    // makes a premature ACL intersection observable without replaying deletions.
    const currentOnly = readRecoveryLedger(sealExport({
      ...held, readers: [], tombstones: [],
      legalHolds: [...held.legalHolds!, {
        workspace_id: w, id: "retention-class-runtimeResults", active: true,
        resource_kind: "source", resource_id: "source-a", placed_by: "fixture-owner",
      }],
    }, key, signing), key, signing);
    const readerRows = async () => (await db.query(
      "SELECT COUNT(*)::int AS n FROM resource_readers WHERE workspace_id=$1", [w],
    )).rows[0].n;
    const priorReaders = await readerRows();
    expect(priorReaders).toBeGreaterThan(0);
    expect((await db.query("SELECT 1 FROM operations_legal_holds WHERE workspace_id=$1 AND id='retention-class-runtimeResults'", [w])).rowCount).toBe(0);
    await expect(secureRestoredDatabase(db, currentOnly, identity)).rejects.toThrow("RECOVERY_CLASS_HOLD_SCOPE_CONFLICT");
    await expect(assertOperationalStartup(db)).rejects.toThrow("QUARANTINED");
    expect(await readerRows()).toBe(priorReaders);
    expect(await rows()).toEqual(initial);
    await expect(secureRestoredDatabase(db, beforeOrdinaryPlacements, identity)).rejects.toThrow("RECOVERY_ORDINARY_HOLD_CONFLICT");
    await expect(assertOperationalStartup(db)).rejects.toThrow("QUARANTINED");
    expect((await db.query("SELECT resource_kind FROM operations_legal_holds WHERE workspace_id=$1 AND active AND id NOT LIKE 'retention-class-%' ORDER BY resource_kind", [w])).rows.map(r=>r.resource_kind)).toEqual(["page","source","workspace"]);
    await secureRestoredDatabase(db, earlier, identity);
    expect(await rows()).toEqual(initial);
    await secureRestoredDatabase(db, held, identity, true);
    expect(await rows()).toEqual(initial);
    await expect(secureRestoredDatabase(db, currentOnly, identity, true)).rejects.toThrow("RECOVERY_CLASS_HOLD_SCOPE_CONFLICT");
    expect(await rows()).toEqual(initial);
    // Operators can append independent audit events on the quarantined copy.
    // Its local sequence is no longer the source archive's ordering boundary.
    const audit = await db.connect();
    try {
      await audit.query("BEGIN");
      for (let i = 0; i < 3; i++) {
        await appendOperationalAudit(audit, actor(), { operation: "recovery.inspection" });
      }
      await audit.query("COMMIT");
    } finally {
      audit.release();
    }
    // Older data can contain an inactive operational mirror without any
    // class-specific release evidence. An unrelated later audit is insufficient.
    await f.pool.query("DELETE FROM content_retention_holds WHERE workspace_id=$1 AND content_class='publishedVersions'", [w]);
    await f.pool.query("UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1 AND id='retention-class-publishedVersions'", [w]);
    await ordinaryWorkspaceHold(true);
    const legacySource = await capture();
    const oldMirror = legacySource.legalHolds!.find(h => h.workspace_id===w && h.id==="retention-class-publishedVersions");
    expect(oldMirror?.active).toBe(false);
    expect(oldMirror?.class_observed_sequence ?? null).toBeNull();
    await secureRestoredDatabase(db, legacySource, identity, true);
    expect(await rows()).toEqual(initial);
    await f.pool.query("DELETE FROM operations_legal_holds WHERE workspace_id=$1 AND id='retention-class-publishedVersions'", [w]);
    await classHold("publishedVersions", false);
    const released = await capture();
    const withoutProof = structuredClone(released);
    for (const h of withoutProof.legalHolds!) Reflect.deleteProperty(h,"class_observed_sequence");
    await secureRestoredDatabase(db, withoutProof, identity, true);
    expect(await rows()).toEqual(initial);
    const wrongScope = structuredClone(released);
    const mirror = wrongScope.legalHolds!.find(h => h.workspace_id === w && h.id === "retention-class-publishedVersions")!;
    mirror.resource_id = other;
    await secureRestoredDatabase(db, wrongScope, identity, true);
    expect(await rows()).toEqual(initial);
    await secureRestoredDatabase(db, released, undefined, true);
    expect(await rows()).toEqual(initial);
    for (let i=0; i<2; i++) {
      await secureRestoredDatabase(db, released, identity, true);
      expect(await rows()).toEqual(initial.filter(r => r.workspace_id !== w || r.content_class !== "publishedVersions"));
      expect((await db.query("SELECT resource_kind FROM operations_legal_holds WHERE workspace_id=$1 AND active AND id NOT LIKE 'retention-class-%' ORDER BY resource_kind", [w])).rows.map(r=>r.resource_kind)).toEqual(["page","source","workspace"]);
      await expect(assertOperationalStartup(db)).rejects.toThrow("QUARANTINED");
    }
    await classHold("publishedVersions",true);
    await secureRestoredDatabase(db, await capture(), identity, true);
    expect(await rows()).toEqual(initial);
    await secureRestoredDatabase(db, released, identity, true);
    expect(await rows()).toEqual(initial);
  } finally {
    await restored?.end();
    await f.pool.query(`DROP DATABASE ${name}`);
  }
}, 60000);

test("private cross-space CAS matches do not change reviews and the host preserves shared bytes", async () => {
  const file = await attachment();
  const job = { kind: "runtime-job", id: "scope-job" };
  await f.pool.query(
    "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES($1,$2,'editor','query','succeeded')",
    [job.id, f.workspaceId],
  );
  const other = randomUUID();
  await f.pool.query("INSERT INTO workspaces VALUES($1)", [other]);
  await f.pool.query("INSERT INTO resources VALUES($1,'source','private')", [
    other,
  ]);
  const reviewed = [];
  for (const selection of [[job], [file]]) {
    const p = await service.previewPruning(actor(), { selection });
    const plan = await service.planPruning(actor(), {
      selection,
      previewHash: p.hash,
      policyRevision: p.policyRevision,
    });
    reviewed.push({ selection, planId: plan.id, previewHash: p.hash });
  }
  await f.pool.query(
    "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'foreign-file','source','private',$2,5,'text/plain','private','clean','other')",
    [other, blobHash("other")],
  );
  for (const { selection, planId, previewHash } of reviewed) {
    expect((await service.previewPruning(actor(), { selection })).hash).toBe(
      previewHash,
    );
    expect(
      (
        await service.reviewPruning(reviewer(), {
          planId,
          previewHash,
          decision: "approve",
        })
      ).state,
    ).toBe("approved");
  }
  await f.pool.query(
    "UPDATE storage_blobs SET sha256=$2 WHERE workspace_id=$1 AND id='foreign-file'",
    [other, blobHash("a")],
  );
  expect(
    (await service.previewPruning(actor(), { selection: [job] })).hash,
  ).toBe(reviewed[0].previewHash);
  const shared = await service.previewPruning(actor(), { selection: [file] });
  expect(shared.hash).toBe(reviewed[1].previewHash);
  expect(shared.records[0]).toMatchObject({ eligible: true, reasons: [] });
  const selection = reviewed[1];
  const receipt = await service.executePruning(actor(), {
    planId: selection.planId,
    previewHash: selection.previewHash,
  });
  expect(receipt).toMatchObject({ deleted: 1, physicalPurgePending: 1 });
  expect((await f.pool.query("SELECT id FROM storage_blobs WHERE workspace_id=$1", [other])).rows).toEqual([{ id: "foreign-file" }]);
  const ops = new OperationsService(f.pool, authorizeInTransaction, {physicalDeletionGateConfirmed:true});
  const result = await ops.purgeApprovedBlobs(actor(), async () => {
    throw Error("SHARED_CAS_BYTES_MUST_BE_PRESERVED");
  });
  expect(result).toMatchObject({ removed: 0, finalizedPruning: [] });
});

test("attachment preview reports specific dependency reasons only for currently readable versions", async () => {
  const selection = [await attachment("source")];
  await f.pool.query(
    "INSERT INTO access_shares(workspace_id,id,page_id,version,principal_id,actions,expires_at) VALUES($1,'private-preview-share','topic',1,'reader',ARRAY['knowledge.read'],now()+interval '1 day')",
    [f.workspaceId],
  );
  const visible = await service.previewPruning(actor(), { selection });
  expect(visible.records[0].reasons).toContain("RETAINED_SOURCE_EVIDENCE");
  expect(visible.records[0].reasons).toContain("FIXED_SHARED_ANCESTRY");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic' AND principal_id='fixture-owner'",
    [f.workspaceId],
  );
  const privatePreview = await service.previewPruning(actor(), { selection });
  expect(privatePreview.records[0]).toMatchObject({ eligible: false, reasons: ["UNKNOWN_REFERENCE"] });
});

test("a private same-space storage reference yields the same blocker regardless of its hash", async () => {
  const selection = [await attachment()];
  await f.pool.query("INSERT INTO resources VALUES($1,'source','local-copy')", [f.workspaceId]);
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) SELECT workspace_id,'local-copy',data||jsonb_build_object('id','local-copy') FROM sources WHERE workspace_id=$1 AND id='source-a'",
    [f.workspaceId],
  );
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'source','local-copy','fixture-owner')", [f.workspaceId]);
  await f.pool.query(
    "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'local-copy-file','source','local-copy',$2,5,'text/plain','private','clean','editor')",
    [f.workspaceId, blobHash("a")],
  );
  expect((await service.previewPruning(actor(), { selection })).records[0].reasons).toContain("SHARED_LIVE_BLOB");
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='local-copy'", [f.workspaceId]);
  const privateMatch = await service.previewPruning(actor(), { selection });
  await f.pool.query("UPDATE storage_blobs SET sha256=$2 WHERE workspace_id=$1 AND id='local-copy-file'", [f.workspaceId, blobHash("different")]);
  const privateDifferent = await service.previewPruning(actor(), { selection });
  expect(privateMatch.records[0]).toMatchObject({ eligible: false, reasons: ["UNKNOWN_REFERENCE"] });
  expect(privateMatch.records).toEqual(privateDifferent.records);
});

test("ordinary hold decisions must extend the archived placement history before replay", async () => {
  const key = "synthetic-hold-key".repeat(4),
    sign = "synthetic-hold-sign".repeat(4);
  const capture = async () =>
    readRecoveryLedger(
      await captureRecoveryLedger(f.pool, key, sign),
      key,
      sign,
    );
  const resources = [
    { kind: "workspace" as const, id: f.workspaceId },
    { kind: "page" as const, id: "topic" },
    { kind: "source" as const, id: "source-a" },
  ];
  const prior = await capture();
  for (const resource of resources) await ordinaryWorkspaceHold(true, resource);
  const held = await capture();
  const { assertRecoveryHoldContinuity } = await import("./legal-holds");
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await expect(
      assertRecoveryHoldContinuity(db, prior.legalHolds!, true),
    ).rejects.toThrow("RECOVERY_ORDINARY_HOLD_CONFLICT");
    await assertRecoveryHoldContinuity(db, held.legalHolds!, true);
    for (const resource of resources)
      await ordinaryWorkspaceHold(false, resource);
    const released = await capture();
    await expect(
      assertRecoveryHoldContinuity(db, released.legalHolds!, false),
    ).rejects.toThrow("RECOVERY_ORDINARY_HOLD_CONFLICT");
    await assertRecoveryHoldContinuity(db, released.legalHolds!, true);
    for (const change of [
      { resource_id: "different" },
      { workspace_id: randomUUID() },
      { placed_by: "different" },
    ]) {
      const changed = released.legalHolds!.map((h) =>
        h.workspace_id === f.workspaceId ? { ...h, ...change } : h,
      );
      await expect(
        assertRecoveryHoldContinuity(db, changed, true),
      ).rejects.toThrow("RECOVERY_ORDINARY_HOLD_CONFLICT");
    }
    const archived = held.legalHolds!.filter(
      (h) => h.workspace_id === f.workspaceId,
    );
    expect(archived).toHaveLength(3);
    expect(
      released.legalHolds!.filter(
        (h) => h.workspace_id === f.workspaceId && !h.active,
      ),
    ).toHaveLength(3);
    await db.query("COMMIT");
    await db.query("BEGIN READ ONLY");
    await expect(
      assertRecoveryHoldContinuity(db, held.legalHolds!, true),
    ).rejects.toThrow("RECOVERY_ORDINARY_HOLD_CONFLICT");
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("the recovery inventory checks active reserved hold subjects independently of the archive", async () => {
  const { assertRecoveryHoldContinuity, signedLegalHoldAuthority, classHoldMirrorIds } = await import("./legal-holds");
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN READ ONLY");
    const archived = await db.query(
      "SELECT id FROM operations_legal_holds WHERE workspace_id=$1", [f.workspaceId],
    );
    expect(archived.rows).toEqual([]);
    const own = f.workspaceId, other = randomUUID();
    const validClass = {
      workspace_id: own, id: "retention-class-drafts", resource_kind: "workspace",
      resource_id: own, placed_by: "fixture-owner", active: true,
    };
    const independent = { ...validClass, workspace_id: other, resource_id: other };
    const ordinary = { ...validClass, id: randomUUID(), resource_kind: "page", resource_id: "topic" };
    // The ledger describes the entire database, including earlier test spaces.
    const existing = await db.query(signedLegalHoldAuthority, [classHoldMirrorIds]);
    const valid = [...existing.rows, validClass, independent, ordinary];
    await assertRecoveryHoldContinuity(db, valid, true);

    for (const [kind, id] of [["page", "topic"], ["source", "source-a"], ["workspace", other]]) {
      const ambiguous = { ...validClass, id: "retention-class-runtimeResults", resource_kind: kind, resource_id: id };
      await expect(assertRecoveryHoldContinuity(db, [...valid, ambiguous], true))
        .rejects.toThrow("RECOVERY_CLASS_HOLD_SCOPE_CONFLICT");
      await assertRecoveryHoldContinuity(db, [...valid, { ...ambiguous, active: false }], true);
    }
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

async function syncGitForRetention(content: string) {
  const { SourceSyncService } = await import("../source-sync/service");
  const { execFileSync } = await import("node:child_process");
  const { mkdir } = await import("node:fs/promises");
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "akh-granular-git-")),
  );
  try {
    const git = (...args: string[]) =>
      execFileSync("/usr/bin/git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "-b", "main");
    git("config", "user.name", "Synthetic");
    git("config", "user.email", "tester@example.invalid");
    await mkdir(join(root, "docs"));
    // This metadata contains the selected blob ID. It is a Git path, not a body reference.
    await writeFile(join(root, "docs/old-file.md"), content);
    await writeFile(
      join(root, "acl.json"),
      JSON.stringify({ "docs/old-file.md": ["staff"] }),
    );
    git("add", "-A");
    git("commit", "-m", "synthetic");
    await f.pool.query(
      "UPDATE access_principals SET issuer='https://synthetic.invalid',subject=id WHERE id='reviewer'",
    );
    const sync = new SourceSyncService(f.pool, [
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
        groups: { staff: ["fixture-owner", "editor", "reviewer", "reader"] },
        scope: "team",
        project: "synthetic",
        targetPageId: "topic",
      },
    ]);
    await sync.initialize();
    const receipt = await sync.sync(
      {
        ...f.ctx,
        authorization: {
          verifiedIssuer: "https://synthetic.invalid",
          revalidate: async () => {},
          assertSession: async () => {},
        },
      },
      "approved",
    );
    expect(receipt.created).toHaveLength(1);
    return receipt.created[0];
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("normal Git source and checkpoint keep independent attachment eligible after fresh review", async () => {
  const { selection } = await independentAttachment();
  const old = await plan(selection);
  await syncGitForRetention("Unrelated synthetic body");
  const current = await service.previewPruning(actor(), { selection });
  expect(current.records[0].reasons).toEqual([]);
  expect(current.hash).not.toBe(old.previewHash);
  await expect(
    service.executePruning(actor(), {
      planId: old.id,
      previewHash: old.previewHash,
    }),
  ).rejects.toThrow("RETENTION_PREVIEW_STALE");
  const approved = await plan(selection);
  expect(
    await service.executePruning(actor(), {
      planId: approved.id,
      previewHash: approved.previewHash,
    }),
  ).toMatchObject({ deleted: 1, physicalPurgePending: 1 });
});

test.each([
  "[retained](/api/v1/storage/attachments/file-slot/versions/1)",
  "![image](/api/v1/storage/blobs/old-file)",
  "[retained][blob]\n\n[blob]: /api/v1/storage/blobs/old&#45;file",
])(
  "Git body references remain anonymous blockers for preview and replay preflight (%s)",
  async (content) => {
    const { selection } = await independentAttachment();
    await syncGitForRetention(content);
    expect(
      (await service.previewPruning(actor(), { selection })).records[0].reasons,
    ).toEqual(["UNKNOWN_REFERENCE"]);
    const db = await f.pool.connect();
    try {
      expect(
        (await previewPruning(db, actor(), { selection }, true)).records[0]
          .reasons,
      ).toEqual(["UNKNOWN_REFERENCE"]);
    } finally {
      db.release();
    }
  },
);

test("unclassified Git provenance, missing mapping history, revoked reads and active holds stay blocked", async () => {
  const { selection, parent } = await independentAttachment();
  const gitId = await syncGitForRetention("Unrelated synthetic body");
  const initial = await service.previewPruning(actor(), { selection });
  expect(initial.records[0].reasons).toEqual([]);
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    try {
      await db.query(
        "UPDATE source_sync_connections SET data=jsonb_set(data,'{syncedAt}',to_jsonb($2::text)) WHERE workspace_id=$1",
        [f.workspaceId, gitId],
      );
      for (const recovery of [false, true])
        await expect(
          previewPruning(db, actor(), { selection }, recovery),
        ).rejects.toThrow(/^RETENTION_GRAPH_UNSUPPORTED$/);
    } finally {
      await db.query("ROLLBACK");
    }
    for (const change of [
      "UPDATE sources SET data=jsonb_set(data,'{gitProvenance,unclassified}', 'true') WHERE workspace_id=$1 AND id=$2",
      "UPDATE source_sync_files SET data=data||jsonb_build_object('sourceIds',jsonb_build_array($2::text,'absent-history')) WHERE workspace_id=$1",
      "UPDATE source_sync_connections SET data=data||jsonb_build_object('futureBody',$2::text) WHERE workspace_id=$1",
      "UPDATE sources SET data=jsonb_set(data,'{gitProvenance,repositoryHash}',to_jsonb(repeat('f',64))) WHERE workspace_id=$1 AND id=$2",
      "UPDATE sources SET data=jsonb_set(data,'{gitProvenance,blob}',to_jsonb('unknown-object-format'::text)) WHERE workspace_id=$1 AND id=$2",
      "UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('changed historical bytes'::text)) WHERE workspace_id=$1 AND id=$2",
    ]) {
      await db.query("BEGIN");
      try {
        await db.query(change, [f.workspaceId, gitId]);
        for (const recovery of [false, true]) {
          const result = await previewPruning(
            db,
            actor(),
            { selection },
            recovery,
          );
          expect(result.records[0].reasons).toEqual(["UNKNOWN_REFERENCE"]);
        }
      } finally {
        await db.query("ROLLBACK");
      }
    }
    await db.query("BEGIN");
    try {
      await db.query(
        "DELETE FROM resource_readers WHERE workspace_id=$1 AND resource_id=$2 AND principal_id='fixture-owner'",
        [f.workspaceId, gitId],
      );
      expect(
        (await previewPruning(db, actor(), { selection })).records[0].reasons,
      ).toEqual(["UNKNOWN_REFERENCE"]);
    } finally {
      await db.query("ROLLBACK");
    }
    await db.query("BEGIN");
    try {
      await db.query(
        "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,$2,'source',$3,'fixture-owner')",
        [f.workspaceId, randomUUID(), parent],
      );
      for (const recovery of [false, true])
        expect(
          (await previewPruning(db, actor(), { selection }, recovery))
            .records[0].reasons,
        ).toContain("LEGAL_HOLD");
    } finally {
      await db.query("ROLLBACK");
    }
  } finally {
    db.release();
  }
});

test("signed attachment replay with a synced Git file requires complete provenance and preserves physical bytes", async () => {
  const { selection } = await independentAttachment();
  const sourceId = await syncGitForRetention("Unrelated synthetic body");
  const dbName = new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1);
  expect(dbName).toMatch(/^akh_server_test_[a-f0-9]{32}$/);
  const dir = await mkdtemp(join(tmpdir(), "akh-git-retention-cas-"));
  try {
    const bytes = Buffer.from(f.workspaceId + "a");
    const casFile = join(dir, blobHash("a"));
    await writeFile(casFile, bytes);
    await f.pool.query(
      "UPDATE storage_blobs SET size=$2 WHERE workspace_id=$1 AND id='old-file'",
      [f.workspaceId, bytes.length],
    );
    const dump = run(["pg_dump", "--format=custom", "--no-owner", dbName]);
    const approved = await plan(selection);
    expect(
      await service.executePruning(actor(), {
        planId: approved.id,
        previewHash: approved.previewHash,
      }),
    ).toMatchObject({ deleted: 1, physicalPurgePending: 1 });
    const key = "synthetic-encryption".repeat(3),
      sign = "synthetic-signing".repeat(3);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, key, sign),
      key,
      sign,
    );
    for (const incomplete of [false, true]) {
      const name = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
      await f.pool.query("CREATE DATABASE " + name);
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = "/" + name;
      const restored = new Pool({ connectionString: url.href });
      try {
        run(["pg_restore", "--exit-on-error", "--no-owner", "-d", name], dump);
        if (incomplete) {
          await restored.query(
            "UPDATE sources SET data=data #- '{gitProvenance,pathHash}' WHERE workspace_id=$1 AND id=$2",
            [f.workspaceId, sourceId],
          );
          await expect(
            secureRestoredDatabase(restored, ledger),
          ).rejects.toThrow("RETENTION_REPLAY_REFERENCE_CONFLICT");
        } else {
          await secureRestoredDatabase(restored, ledger);
        }
        const versions = await restored.query(
          "SELECT blob_id FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id=$2 ORDER BY revision",
          [f.workspaceId, selection[0].slotId],
        );
        expect(versions.rows.map((r) => r.blob_id)).toEqual(
          incomplete ? ["old-file", "head-file"] : ["head-file"],
        );
        expect(await readFile(casFile)).toEqual(bytes);
      } finally {
        await restored.end();
        await f.pool.query("DROP DATABASE " + name);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

test("Git checkpoint dates must satisfy both the writer format and PostgreSQL timestamptz", async () => {
  const { selection } = await independentAttachment();
  await syncGitForRetention("Independent file");
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    const setTime = (value: string) => db.query(
      "UPDATE source_sync_connections SET data=jsonb_set(data,'{syncedAt}',to_jsonb($2::text)) WHERE workspace_id=$1",
      [f.workspaceId, value],
    );
    const preview = (recovery: boolean) => previewPruning(db, actor(), { selection }, recovery);
    for (const value of [
      "0000-01-01T00:00:00.000Z",
      "0000-02-29T12:34:56Z",
      "2025-02-29T00:00:00.000Z",
      "not-a-date",
      "2024-02-29 00:00:00+00",
    ]) {
      await setTime(value);
      // Recovery does not consult a user's live read grant. Fail here before
      // attempting an interactive cast on an unsupported historical value.
      for (const recovery of [true, false]) {
        await expect(preview(recovery)).rejects.toThrow(/^RETENTION_GRAPH_UNSUPPORTED$/);
      }
      expect((await db.query("SELECT 1 AS alive")).rows[0].alive).toBe(1);
    }
    await setTime(new Date().toISOString());
    for (const recovery of [false, true]) expect((await preview(recovery)).records[0].eligible).toBe(true);
    await setTime("2024-02-29T00:00:00.000Z");
    expect((await preview(false)).records[0].reasons).toEqual(["UNKNOWN_REFERENCE"]);
    expect((await preview(true)).records[0].eligible).toBe(true);
    // Signed restore deliberately removes historical external freshness proof.
    await db.query("UPDATE source_sync_connections SET data=data-'syncedAt' WHERE workspace_id=$1", [f.workspaceId]);
    expect((await preview(false)).records[0].reasons).toEqual(["UNKNOWN_REFERENCE"]);
    expect((await preview(true)).records[0].eligible).toBe(true);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("Git provenance and a verified shared room remain independent only while both are valid", async () => {
  const { selection } = await independentAttachment();
  const gitId = await syncGitForRetention("Unrelated synthetic body");
  const human = async (principalId: string) => {
    const sessionId = `${f.workspaceId}-${principalId}-combined`;
    await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour',$3,'fixture')", [sessionId, f.workspaceId, principalId]);
    return {
      workspaceId: f.workspaceId,
      principalId,
      authorization: {
        sessionId,
        revalidate: async () => {},
        assertSession: async (db: import("pg").PoolClient) => {
          if (!(await db.query("SELECT 1 FROM runtime_sessions WHERE id=$1 AND workspace_id=$2 AND principal_id=$3 AND expires_at>now()", [sessionId, f.workspaceId, principalId])).rowCount) throw Error("UNAUTHENTICATED");
        },
      },
    };
  };
  const owner = await human("fixture-owner"), editor = await human("editor");
  const { WorkflowService } = await import("../workflows/service");
  const { RealtimeDraftService } = await import("../workflows/realtime/service");
  const Y = await import("yjs");
  const rooms = new RealtimeDraftService(new WorkflowService(f.pool, new RuntimeService(f.pool), authorizeInTransaction));
  const room = await rooms.create(editor, { pageId: "topic", baseVersion: 1 });
  const preview = () => service.previewPruning(owner, { selection });
  expect((await preview()).records[0].reasons).toEqual([]);
  await f.pool.query("UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('changed bytes'::text)) WHERE workspace_id=$1 AND id=$2", [f.workspaceId, gitId]);
  const invalidGit = await preview();
  expect(invalidGit.records[0].reasons).toContain("UNKNOWN_REFERENCE");
  expect(JSON.stringify(invalidGit)).not.toContain("changed bytes");
  await f.pool.query("UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb('Unrelated synthetic body'::text)) WHERE workspace_id=$1 AND id=$2", [f.workspaceId, gitId]);
  expect((await preview()).records[0].reasons).toEqual([]);
  const joined = await rooms.join(editor, room.id, {});
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Buffer.from(joined.state, "base64"));
    doc.getText("body").insert(0, "![old](/api/v1/storage/blobs/old-file)");
    await rooms.sync(editor, room.id, { clientId: joined.clientId, update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") });
    const referenced = await preview();
    expect(referenced.records[0].reasons).toContain("UNKNOWN_REFERENCE");
    expect(JSON.stringify(referenced)).not.toContain(room.id);
  } finally {
    doc.destroy();
  }
}, 45000);
