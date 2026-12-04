import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { fixture, adoptFixture, page } from "../test-support";
import { authorizeInTransaction } from "../access";
import { WorkflowService } from "../workflows/service";
import { RuntimeService } from "../runtime/knowledge";
import { createRuntimeJobs } from "../jobs/runtime";
import { browserIdentity } from "../jobs/fixtures/session";
import { BulkDocumentService } from "./bulk";
let f: Awaited<ReturnType<typeof fixture>>,
  workflows: WorkflowService,
  bulk: BulkDocumentService;
let bridge: ReturnType<typeof createRuntimeJobs>,
  browser: Awaited<ReturnType<typeof browserIdentity>>;

const origin = "https://knowledge.example";
const servers: Server[] = [];
beforeEach(async () => {
  f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  const runtime = new RuntimeService(f.pool);
  workflows = new WorkflowService(
    f.pool,
    runtime,
    authorizeInTransaction,
    origin,
  );
  browser = await browserIdentity(f.pool, f.ctx, servers);
  bridge = createRuntimeJobs(f.pool, runtime, {
    ...browser.options,
    referenceOrigin: origin,
    workerCount: 1,
  });
  bulk = new BulkDocumentService(workflows, bridge);
});
afterEach(async () => {
  await bridge?.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  await f?.pool.end();
});
const preview = (kind: "archive" | "tags" = "archive") =>
  bulk.preview(browser.ctx, {
    pageIds: ["topic"],
    operation:
      kind === "tags" ? { kind, tags: [" guide ", "guide", "한글"] } : { kind },
    reason: "정리",
  });
import { Pool } from "pg";
import { runTestPgTool as pg } from "../operations/test-pg-tools";
import { OperationsService } from "../operations/service";
import { previewErasure, executeErasure } from "../operations/erasure";
import {
  secureRestoredDatabase,
  readRecoveryLedger,
  captureRecoveryLedger,
  assertOperationalStartup,
} from "../operations/recovery";

test.each([false, true])(
  "signed current erasure retires two C10 jobs from a backup, completed first job: %s",
  async (completeFirst) => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    const name = url.pathname.slice(1);
    if (!/^akh_server_test_[a-f0-9]{32}$/.test(name))
      throw Error("isolated test DB required");
    const sibling = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
    await f.pool.query(
      "INSERT INTO resource_readers SELECT workspace_id,kind,resource_id,'fixture-owner' FROM resource_readers WHERE workspace_id=$1 AND principal_id='reviewer' ON CONFLICT DO NOTHING",
      [f.workspaceId],
    );
    for (const i of [1, 2]) {
      const p = await preview("tags");
      const accepted = await bulk.execute(browser.ctx, {
        previewToken: p.previewToken,
        mutationId: randomUUID(),
      });
      expect(accepted.status).toBe("queued");
    }
    if (completeFirst) await bridge.worker.tick();
    const statuses = (
      await f.pool.query(
        "SELECT status FROM durable_jobs WHERE workspace_id=$1 AND kind='bulk' ORDER BY status",
        [f.workspaceId],
      )
    ).rows;
    const beforeStates = completeFirst
      ? ["queued", "succeeded"]
      : ["queued", "queued"];
    expect(statuses.map((row) => row.status)).toEqual(beforeStates);
    const dump = pg([
      "pg_dump",
      "-U",
      decodeURIComponent(url.username),
      "-d",
      name,
      "-Fc",
    ]);
    const ctx = { workspaceId: f.workspaceId, principalId: "fixture-owner" },
      ops = new OperationsService(f.pool, authorizeInTransaction);
    const spec = {
      scope: "resource",
      resource: { kind: "source", id: "source-a" },
    };
    const p = await previewErasure(ops, ctx, spec);
    const result = await executeErasure(ops, ctx, {
      ...spec,
      previewHash: p.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    });
    expect(result.status).toBe("completed");
    const jobRows = async (pool: Pool) =>
      (
        await pool.query(
          "SELECT id,lane,idempotency_key,status,error_code,checkpoint,result,lease_until,fence FROM durable_jobs WHERE workspace_id=$1 AND kind='bulk' ORDER BY id",
          [f.workspaceId],
        )
      ).rows;
    const live = await jobRows(f.pool);
    expect(live).toHaveLength(2);
    for (const j of live)
      expect(j).toMatchObject({
        lane: "maintenance",
        status: "cancelled",
        error_code: "LEGAL_ERASURE",
        checkpoint: null,
        result: null,
        lease_until: null,
        idempotency_key: "erased:" + j.id,
      });
    const key = "review-encryption".repeat(4),
      signing = "review-signing".repeat(5);
    const ledger = readRecoveryLedger(
      await captureRecoveryLedger(f.pool, key, signing),
      key,
      signing,
    );
    expect(
      ledger.tombstones.some(
        (t) => t.workspace_id === f.workspaceId && t.delete_content,
      ),
    ).toBe(true);
    await f.pool.query("CREATE DATABASE " + sibling);
    let restored: Pool | undefined;
    try {
      pg(
        [
          "pg_restore",
          "-U",
          decodeURIComponent(url.username),
          "--no-owner",
          "--exit-on-error",
          "-d",
          sibling,
        ],
        dump,
      );
      url.pathname = "/" + sibling;
      restored = new Pool({ connectionString: url.href });
      const originals = await jobRows(restored);
      expect(originals.map((j) => j.status).sort()).toEqual(beforeStates);

      await secureRestoredDatabase(restored, ledger);
      await expect(assertOperationalStartup(restored)).rejects.toThrow(
        "QUARANTINED",
      );
      expect(await jobRows(restored)).toHaveLength(2);
      for (const j of await jobRows(restored)) {
        expect(Number(j.fence)).toBeGreaterThan(
          Number(originals.find((original) => original.id === j.id).fence),
        );
        expect(j).toMatchObject({
          lane: "maintenance",
          status: "cancelled",
          error_code: "LEGAL_ERASURE",
          checkpoint: null,
          result: null,
          lease_until: null,
          idempotency_key: "erased:" + j.id,
        });
      }
    } finally {
      if (restored) await restored.end();
      await f.pool.query("DROP DATABASE " + sibling);
    }
  },
  120000,
);

test("a different human's private bulk receipt stays opaque in the ordinary content-retention preview", async () => {
  const { ContentRetentionService } = await import("../retention/service");
  const { ctx: owner } = await browserIdentity(
    f.pool,
    { workspaceId: f.workspaceId, principalId: "fixture-owner" },
    servers,
  );
  // Give this operator genuine knowledge access. A workspace role alone cannot
  // expose the source candidate, and the other session's receipt stays private.
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  expect((await workflows.document(owner, "topic")).page.id).toBe("topic");
  const proposal = await preview("tags");
  const accepted = await bulk.execute(browser.ctx, {
    previewToken: proposal.previewToken,
    mutationId: randomUUID(),
  });
  const jobs = (
    await f.pool.query(
      "SELECT job_id FROM workflow_bulk_requests WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, accepted.id],
    )
  ).rows[0];
  await expect(bulk.read(owner, accepted.id)).rejects.toThrow("NOT_FOUND");
  const retention = new ContentRetentionService(f.pool, authorizeInTransaction);
  const current = await retention.policy(owner);
  await retention.setPolicy(owner, {
    expectedRevision: current.revision,
    policy: { ...current.policy, enabled: true },
  });
  const response = await retention.previewRetention(owner);
  expect(
    response.records.some((r) => r.reasons.includes("RETAINED_REFERENCE")),
  ).toBe(true);
  expect(await bulk.read(browser.ctx, accepted.id)).toMatchObject({
    id: accepted.id,
  });
  const traces = response.records
    .flatMap((r) => r.retainedBy)
    .filter((x) => x.id === accepted.id || x.id === jobs.job_id);
  expect(traces).toEqual([]);
  const receipt = await retention.executeRetention(owner, {
    previewHash: response.hash,
    policyRevision: response.policyRevision,
  });
  const history = await retention.receipts(owner);
  for (const value of [response.records, receipt, history]) {
    const body = JSON.stringify(value);
    for (const privateValue of [
      accepted.id,
      jobs.job_id,
      "workflow_bulk_requests",
      "workflow_bulk_items",
    ])
      expect(body).not.toContain(privateValue);
  }
});

test("the ordinary retention response keeps the identity of an unreadable consumer of a readable source private", async () => {
  const { ContentRetentionService } = await import("../retention/service");
  const { page } = await import("../test-support");
  const { ctx: owner } = await browserIdentity(
    f.pool,
    { workspaceId: f.workspaceId, principalId: "fixture-owner" },
    servers,
  );
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id, kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const { versions, ...metadata } = page;
  const retention = new ContentRetentionService(f.pool, authorizeInTransaction);
  const baseline = await retention.previewRetention(owner);
  const hidden = "hidden-consumer-" + randomUUID();
  await f.pool.query("INSERT INTO resources VALUES($1,'page',$2)", [
    f.workspaceId,
    hidden,
  ]);
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",
    [f.workspaceId, hidden, { ...metadata, id: hidden }],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3)", [
    f.workspaceId,
    hidden,
    versions[0],
  ]);
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'page',$2,'reader')",
    [f.workspaceId, hidden],
  );
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'held-consumer','page',$2,'fixture-owner')",
    [f.workspaceId, hidden],
  );
  await expect(workflows.document(owner, hidden)).rejects.toThrow("NOT_FOUND");
  const response = await new ContentRetentionService(
    f.pool,
    authorizeInTransaction,
  ).previewRetention(owner);
  expect(
    response.records
      .find((r) => r.kind === "sourceVersions" && r.id === "source-a")
      ?.retainedBy.some((x) => x.id === hidden),
  ).toBe(false);
  expect(
    response.records.some((r) => r.id === hidden || r.pageId === hidden),
  ).toBe(false);
  expect(response.counts).toEqual(baseline.counts);
  expect(response.hash).not.toBe(baseline.hash);
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'page',$2,'fixture-owner')",
    [f.workspaceId, hidden],
  );
  const granted = await retention.previewRetention(owner);
  expect(granted.records.find((r) => r.pageId === hidden)).toMatchObject({
    eligible:false, reasons:expect.arrayContaining(["LEGAL_HOLD"]),
  });
  expect(granted.counts.publishedVersions).toBe(
    baseline.counts.publishedVersions + 1,
  );
});
