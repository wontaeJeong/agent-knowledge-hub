import { test, expect } from "bun:test";
import { fixture, adoptFixture, source } from "../test-support";
import { RuntimeService } from "../runtime/knowledge";
import { WorkflowService } from "./service";
import { handleWorkflowRoute } from "./http";
import { authorizeInTransaction } from "../access/index";
import { AgentService } from "../agents/service";
import {
  CollaborationService,
  resolveGovernanceResponsibility,
} from "../collaboration/index";
import type { Context } from "../service";

test("a published material correction requests a distinct acknowledgement only for work that used the exact version", async () => {
  const f = await fixture();
  try {
    await adoptFixture(f.pool, f.workspaceId);
    const runtime = new RuntimeService(f.pool),
      workflows = new WorkflowService(f.pool, runtime, authorizeInTransaction),
      agents = new AgentService(f.pool, runtime, authorizeInTransaction);
    async function route(ctx: Context, action: string, body: unknown = {}) {
      let result: any;
      const mounted = await handleWorkflowRoute(
        {
          ctx,
          path: "/api/v1/workflows/outcome-corrections/" + action,
          method: "POST",
          body,
          send: (_code, v) => {
            result = v;
          },
        },
        workflows,
      );
      expect(mounted).toBe(true);
      return result;
    }
    expect((await route(f.editor, "mine")).items).toEqual([]);
    const collab = new CollaborationService(
      f.pool,
      {
        authorize: authorizeInTransaction,
        assertDispatcher: async () => {},
        verifyRecipient: async () => {
          throw Error("UNCONFIGURED");
        },
        resolveReviewResponsibility: resolveGovernanceResponsibility,
      },
      { applicationOrigin: "https://knowledge.example.test" },
    );
    for (const id of ["proof-one", "proof-two"])
      await runtime.core.registerSource(f.editor, { ...source, id }, [
        "editor",
        "reviewer",
      ]);
    const use = (
      who: Context,
      version: number,
      key: string,
      task_id?: string,
      proof?: string,
    ) =>
      agents.reportOutcome(who, {
        used_versions: [{ page_id: "topic", version }],
        result: "success",
        observations: "작업자의 개인 메모",
        idempotency_key: key,
        task_id,
        evidence: proof ? [{ id: proof, version: 1, location: "content" }] : [],
      });
    const job = await use(f.editor, 1, "use-v1", "job-20", "proof-one");
    await use(f.editor, 1, "repeat-job-report", "job-20", "proof-two");
    await workflows.document(f.reader, "topic");
    const pair = { pageId: "topic", usedVersion: 1, correctedVersion: 2 };
    const request = { ...pair, important: true };
    await workflows.correctSource(f.editor, "source-a", {
      id: "corrected-source",
      content: "확인된 변경 사항",
      reason: "상태 정정",
    });
    const change = await runtime.core.propose(
      f.editor,
      [
        {
          id: "topic",
          title: "주제",
          summary: "정정",
          content: "확인된 값",
          scope: "team",
          links: [],
          facts: [],
          sourceIds: ["corrected-source"],
          baseVersion: 1,
        },
      ],
      ["corrected-source"],
    );
    await expect(route(f.ctx, "request", request)).rejects.toThrow();
    await runtime.core.approve(f.ctx, change.id, change.hash);
    await runtime.core.publish(
      f.ctx,
      change.id,
      change.hash,
      "publish-correction",
    );
    await use(f.ctx, 2, "different-version");
    await expect(route(f.reader, "request", request)).rejects.toThrow();
    await expect(
      route(f.ctx, "request", { ...pair, important: false }),
    ).rejects.toThrow();
    await Promise.all([
      route(f.ctx, "request", request),
      route(f.ctx, "request", request),
    ]);
    const tracked = await route(f.ctx, "track", pair);
    expect(tracked.items).toHaveLength(1);
    expect(tracked.items[0]).toMatchObject({
      taskId: "job-20",
      usedVersion: 1,
      correctedVersion: 2,
      status: "pending",
      sourceCorrection: true,
    });
    expect(JSON.stringify(tracked)).not.toContain("작업자의 개인 메모");
    expect((await route(f.reader, "mine")).items).toEqual([]);
    expect((await route(f.ctx, "mine")).items).toEqual([]);
    const [notice] = (await route(f.editor, "mine")).items;
    expect(notice.taskId).toBe("job-20");
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::int AS n FROM workflow_notifications WHERE workspace_id=$1 AND kind='outcome-correction'",
          [f.workspaceId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (await collab.inbox.list(f.editor, {})).items.find(
        (x) => x.type === "outcome-correction",
      )?.target,
    ).toEqual({ kind: "outcome-corrections" });
    expect(
      (
        await f.pool.query(
          "UPDATE workflow_notifications SET read_at=now() WHERE workspace_id=$1 AND event_key=$2",
          [f.workspaceId, notice.id],
        )
      ).rowCount,
    ).toBe(1);
    const primary = (
      await f.pool.query(
        "SELECT a.data->'evidence'->0->>'id' AS id FROM workflow_events e JOIN agent_outcomes a ON a.workspace_id=e.workspace_id AND a.id=e.data->>'outcomeId' WHERE e.workspace_id=$1 AND e.id=$2",
        [f.workspaceId, notice.id],
      )
    ).rows[0].id;
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND resource_id=$2 AND kind='source' AND principal_id='editor'",
      [f.workspaceId, primary],
    );
    expect((await route(f.ctx, "track", pair)).items[0].status).toBe("pending");
    await expect(
      route(f.reader, "acknowledge", { id: notice.id }),
    ).rejects.toThrow();
    const { AccessService } = await import("../access/index");
    const access = new AccessService(f.pool);
    const token = await access.issueCredential(f.editor, {
      actions: ["outcome.report"],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const reporter = await access.authenticateCredential(token.secret);
    expect((await route(reporter, "mine")).items[0]).toMatchObject({
      taskId: "job-20",
      canOpen: false,
    });
    await route(reporter, "acknowledge", { id: notice.id });
    await route(f.editor, "acknowledge", { id: notice.id });
    expect((await route(f.ctx, "track", pair)).items[0].status).toBe(
      "acknowledged",
    );
    await f.pool.query(
      "UPDATE workflow_notifications SET created_at=now()-interval '91 days' WHERE workspace_id=$1 AND event_key=$2",
      [f.workspaceId, notice.id],
    );
    expect(await collab.pruneInbox()).toBeGreaterThan(0);
    await route(f.ctx, "request", request);
    expect((await route(f.ctx, "track", pair)).items[0].status).toBe(
      "acknowledged",
    );
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::int AS n FROM workflow_notifications WHERE workspace_id=$1 AND kind='outcome-correction'",
          [f.workspaceId],
        )
      ).rows[0].n,
    ).toBe(0);
    await use(f.editor, 1, "late-report", "late-task");
    expect(
      (await route(f.ctx, "track", pair)).items
        .map((x: any) => x.taskId)
        .sort(),
    ).toEqual(["job-20", "late-task"]);
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='corrected-source' AND principal_id='editor'",
      [f.workspaceId],
    );
    expect((await route(f.editor, "mine")).items).toEqual([]);
    expect((await route(f.ctx, "track", pair)).items).toEqual([]);
    await expect(
      route(f.editor, "acknowledge", { id: notice.id }),
    ).rejects.toThrow();
    expect(job.id).toBeTruthy();
  } finally {
    await f.pool.end();
  }
});
