import { randomUUID } from "node:crypto";
import { DocumentPropertiesService } from "../convenience/properties";
import { WorkflowService } from "../workflows/service";
import { KnowledgeService } from "../service";
import { afterEach, expect, test, vi } from "bun:test";
import { fixture, adoptFixture, page as seedPage } from "../test-support";
import { authorizeActionDb, authorizeInTransaction } from "../access/index";
import { RuntimeService } from "../runtime/knowledge";
import { QuestionsService } from "./service";
import { transaction } from "../database";
import type { Pool, PoolClient } from "pg";
import type { RuntimeExecution } from "../runtime/knowledge";
import { fingerprint } from "../provenance";
import { capturePublishedVersionMetadata, currentMetadata } from "../workflows/versions/metadata";
const pools: Pool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
});
async function setup() {
  const f = await fixture();
  pools.push(f.pool);
  await adoptFixture(f.pool, f.workspaceId);
  const authorization = {
    revalidate: async () => {},
    assertSession: async () => {},
  };
  const runtime = new RuntimeService(f.pool);
  const service = new QuestionsService(f.pool, {
    authorize: async (...args) => {
      await authorizeActionDb(...args);
    },
    runtime,
    runQuery: async () => {
      throw Error("REAL_RUNTIME_CONTEXT_NOT_YET_WIRED");
    },
  });
  return {
    ...f,
    reader: { ...f.reader, authorization },
    ctx: { ...f.ctx, authorization },
    service,
    runtime,
  };
}
test("authenticated search builds the corpus once, after the final live session check", async () => {
  const f = await setup();
  const revalidate = vi.fn(async () => {});
  const view = vi.spyOn(f.runtime, "view");
  await f.service.search({ ...f.reader, authorization: {...f.reader.authorization, revalidate} }, {query:"주제"});
  expect(revalidate).toHaveBeenCalledTimes(2);
  expect(view).toHaveBeenCalledTimes(1);
  expect(view.mock.invocationCallOrder[0]).toBeGreaterThan(revalidate.mock.invocationCallOrder[1]);
});
test("thread listing uses the owner ordering index and stable tied-time cursors", async () => {
  const f = await setup();
  await f.pool.query(
    "INSERT INTO question_threads(workspace_id,id,principal_id,created_at) SELECT $1,'a-'||lpad(n::text,6,'0'),'editor','2026-01-01T00:00:00Z' FROM generate_series(1,10000) n",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO question_threads(workspace_id,id,principal_id,created_at) SELECT $1,'z-'||lpad(n::text,6,'0'),'reader','2026-01-01T00:00:00Z' FROM generate_series(1,200) n",
    [f.workspaceId],
  );
  await f.pool.query("ANALYZE question_threads");
  const plan = await f.pool.query(
    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM question_threads WHERE workspace_id=$1 AND principal_id=$2 ORDER BY created_at,id LIMIT $3",
    [f.workspaceId, "reader", 26],
  );
  const actual = JSON.stringify(plan.rows[0]["QUERY PLAN"]);
  expect(actual).toContain("question_threads_owner");
  expect(actual).not.toContain('"Node Type":"Sort"');
  const continuation = await f.pool.query(
    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT id FROM question_threads WHERE workspace_id=$1 AND principal_id=$2 AND (created_at,id) > ((SELECT created_at FROM question_threads WHERE workspace_id=$1 AND principal_id=$2 AND id=$3),$3) ORDER BY created_at,id LIMIT $4",
    [f.workspaceId, "reader", "z-000025", 26],
  );
  const continuationPlan = JSON.stringify(continuation.rows[0]["QUERY PLAN"]);
  expect(continuationPlan).toContain("question_threads_owner");
  expect(continuationPlan).not.toContain('"Node Type":"Sort"');
  const spies = new Map<PoolClient, ReturnType<typeof vi.spyOn>>();
  const acquire = (c: PoolClient) => {
    if (!spies.has(c)) spies.set(c, vi.spyOn(c, "query"));
  };
  f.pool.on("acquire", acquire);
  const first = await f.service.listThreads(f.reader, { limit: 25 });
  const next = await f.service.listThreads(f.reader, {
    limit: 25,
    cursor: first.nextCursor,
  });
  expect(first.items.map((item) => item.id)).toEqual(
    Array.from({ length: 25 }, (_, n) => `z-${String(n + 1).padStart(6, "0")}`),
  );
  expect(next.items[0].id).toBe("z-000026");
  expect(
    new Set([...first.items, ...next.items].map((item) => item.id)).size,
  ).toBe(50);
  const sql = [...spies.values()]
    .flatMap((spy) => spy.mock.calls)
    .map((call) => String(call[0]))
    .find((value) => /SELECT id FROM question_threads/.test(value));
  expect(sql).toMatch(/ORDER BY created_at\s*,\s*id/);
  f.pool.off("acquire", acquire);
  for (const spy of spies.values()) spy.mockRestore();
});
test("large completed histories are bounded before content or answer retrieval", async () => {
  const f = await setup();
  const seed = await f.service.createThread(f.reader);
  const turn = await f.service.acceptTurn(f.reader, seed.id, {
    expectedRevision: 0,
    nonce: "seed",
    question: "private seed",
    mode: "offline",
  });
  const answer = await f.runtime.query(f.reader, "기존", "offline");
  await f.pool.query(
    "INSERT INTO question_threads(workspace_id,id,principal_id,revision) SELECT $1,'large-'||lpad(n::text,3,'0'),'reader',21 FROM generate_series(1,100) n",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO runtime_answers(workspace_id,id,principal_id,data) SELECT $1,'a-'||n||'-'||k,'reader',jsonb_set(data,'{id}',to_jsonb('a-'||n||'-'||k)) FROM runtime_answers CROSS JOIN generate_series(1,100) n CROSS JOIN generate_series(1,21) k WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, answer.id],
  );
  await f.pool.query(
    "INSERT INTO question_turns(workspace_id,thread_id,id,principal_id,ordinal,nonce,request_hash,question,mode,status,sealed,answer_id,answer_version) SELECT $1,'large-'||lpad(n::text,3,'0'),'t-'||n||'-'||k,'reader',k,'n-'||k,'hash',repeat('sensitive ',100),'offline','completed',jsonb_set(q.sealed,'{policyHash}',to_jsonb(n::text||'-'||k)),'a-'||n||'-'||k,1 FROM question_turns q CROSS JOIN generate_series(1,100) n CROSS JOIN generate_series(1,21) k WHERE q.workspace_id=$1 AND q.id=$2",
    [f.workspaceId, turn.turnId],
  );
  const view = vi.spyOn(f.runtime, "view");
  const spyMap = new Map<PoolClient, ReturnType<typeof vi.spyOn>>();
  const acquire = (client: PoolClient) => {
    if (!spyMap.has(client)) {
      const original = client.query.bind(client);
      const spy = vi.spyOn(client, "query");
      spy.mockImplementation(((...args: unknown[]) => {
        if (
          typeof args[0] === "string" &&
          /SELECT \* FROM question_turns/i.test(args[0])
        )
          throw Error("UNBOUNDED_HISTORY_SQL");
        return (original as (...args: unknown[]) => unknown)(...args);
      }) as typeof client.query);
      spyMap.set(client, spy);
    }
  };
  f.pool.on("acquire", acquire);
  const start = performance.now();
  const [list] = await Promise.all([
    f.service.listThreads(f.reader, { limit: 100 }),
    f.service.createThread(f.reader),
  ]);
  const elapsed = performance.now() - start;
  expect(list.items).toHaveLength(100);
  expect(list.items.every((item) => item.revision === null)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(10000);
  expect(JSON.stringify(list)).not.toMatch(/sensitive|private seed|ordinal/);
  expect(view).toHaveBeenCalledTimes(0);
  const queries = [...spyMap.values()]
    .flatMap((spy) => spy.mock.calls)
    .map((call) => String(call[0]));
  expect(
    queries.some((sql) =>
      /FROM question_turns|FROM runtime_answers/i.test(sql),
    ),
  ).toBe(false);
  expect(queries.length).toBeLessThan(150);
  expect(elapsed).toBeLessThan(10000);
  console.info(
    `large-history list: 100 rows, response ${Buffer.byteLength(JSON.stringify(list))} bytes, ${queries.length} queries including concurrent write, ${Math.round(elapsed)}ms`,
  );
  const detail = await f.service.readThread(f.reader, "large-001");
  expect(detail.nextCursor).toBeTruthy();
  expect(JSON.stringify(detail)).not.toContain("sensitive");
  const afterDetail = [...spyMap.values()]
    .flatMap((spy) => spy.mock.calls)
    .map((call) => String(call[0]));
  expect(afterDetail.some((sql) => /id=ANY\(\$4::text\[\]\)/i.test(sql))).toBe(true);
  expect(view).toHaveBeenCalled();
  expect((await f.service.listThreads(f.ctx, { limit: 100 })).items).toEqual(
    [],
  );
  f.pool.off("acquire", acquire);
  for (const spy of spyMap.values()) spy.mockRestore();
}, 30000);
test("oversized individual question seals and answer bodies fail closed", async () => {
  const f = await setup(),
    thread = await f.service.createThread(f.reader);
  const turn = await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: 0,
    nonce: "one",
    question: "small",
    mode: "offline",
  });
  await f.pool.query(
    "UPDATE question_turns SET sealed=jsonb_set(sealed,'{padding}',to_jsonb(repeat('x',100000))) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  await expect(f.service.readThread(f.reader, thread.id)).rejects.toThrow(
    "QUESTION_HISTORY_LIMIT",
  );
  await f.pool.query(
    "UPDATE question_turns SET sealed=sealed-'padding' WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  await f.pool.query(
    "UPDATE question_turns SET question=repeat('x',100000) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  await expect(f.service.readThread(f.reader, thread.id)).rejects.toThrow(
    "QUESTION_HISTORY_LIMIT",
  );
  await f.pool.query(
    "UPDATE question_turns SET question='small' WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  const answer = await f.runtime.query(f.reader, "기존", "offline");
  await f.pool.query(
    "UPDATE runtime_answers SET data=jsonb_set(data,'{content}',to_jsonb(repeat('x',100000))) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, answer.id],
  );
  await f.pool.query(
    "UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId, answer.id],
  );
  await expect(f.service.readThread(f.reader, thread.id)).rejects.toThrow(
    "QUESTION_HISTORY_LIMIT",
  );
});
test("history authorization work exceeding the input root budget is denied", async () => {
  const f = await setup(),
    thread = await f.service.createThread(f.reader);
  const turn = await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: 0,
    nonce: "roots",
    question: "small",
    mode: "offline",
  });
  await f.pool.query(
    "UPDATE question_turns SET sealed=jsonb_set(sealed,'{envelope,sourceIds}',(SELECT jsonb_agg('source-'||n) FROM generate_series(1,65) n)) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  await expect(f.service.readThread(f.reader, thread.id)).rejects.toThrow(
    "QUESTION_HISTORY_LIMIT",
  );
});
test("combined history byte budget splits individually bounded turns", async () => {
  const f = await setup(),
    thread = await f.service.createThread(f.reader);
  const turn = await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: 0,
    nonce: "first",
    question: "small",
    mode: "offline",
  });
  await f.pool.query(
    "UPDATE question_turns SET question=repeat('x',60000) WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  await f.pool.query(
    "INSERT INTO question_turns(workspace_id,thread_id,id,principal_id,ordinal,nonce,request_hash,question,mode,status,sealed) SELECT workspace_id,thread_id,'copy-'||n,principal_id,n,'copy-'||n,request_hash,question,mode,status,sealed FROM question_turns CROSS JOIN generate_series(2,5) n WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, turn.turnId],
  );
  const first = await f.service.readThread(f.reader, thread.id);
  expect(first.turns).toHaveLength(4);
  expect(first.nextCursor).toBeTruthy();
  expect((await f.service.readThread(f.reader, thread.id, first.nextCursor!)).turns).toHaveLength(1);
});
test("detail ignores unrelated workspace batches while reconstructing scoped roots", async () => {
  const f = await setup(),
    thread = await f.service.createThread(f.reader);
  await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: 0,
    nonce: "state",
    question: "small",
    mode: "offline",
  });
  await f.pool.query(
    "INSERT INTO batches(workspace_id,id,data,hash) SELECT $1,'batch-'||n,'{}','hash' FROM generate_series(1,129) n",
    [f.workspaceId],
  );
  const view = vi.spyOn(f.runtime, "view");
  expect((await f.service.readThread(f.reader, thread.id)).turns).toHaveLength(1);
  expect(view).toHaveBeenCalled();
});
test("partially revoked completed history hides every stored ordinal", async () => {
  const f = await setup(),
    thread = await f.service.createThread(f.reader);
  const one = await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: 0,
    nonce: "one",
    question: "hidden",
    mode: "offline",
  });
  const answer1 = await f.runtime.query(f.reader, "기존", "offline");
  await f.pool.query(
    "UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, one.turnId, answer1.id],
  );
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
    [f.workspaceId],
  );
  const revokedThread = await f.service.readThread(f.reader, thread.id);
  const two = await f.service.acceptTurn(f.reader, thread.id, {
    expectedRevision: revokedThread.continuation!,
    nonce: "two",
    question: "visible",
    mode: "offline",
  });
  const answer2 = await f.runtime.query(f.reader, "unrelated", "offline");
  await f.pool.query(
    "UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, two.turnId, answer2.id],
  );
  const result = await f.service.readThread(f.reader, thread.id);
  expect(result).toMatchObject({
    revision: null,
    contextOmitted: true,
    turns: [{ question: "visible", ordinal: null, answer: { id: answer2.id } }],
  });
  expect((await f.service.listThreads(f.reader)).items).toContainEqual({
    id: thread.id,
    revision: null,
  });
  expect(JSON.stringify(result)).not.toContain("hidden");
  const continuation = (result as typeof result & { continuation: string }).continuation;
  expect(continuation).toMatch(/^[a-f0-9]{64}$/);
  await expect(f.service.acceptTurn(f.reader, thread.id, { expectedRevision: 2, nonce: "guess-hidden", question: "guess", mode: "offline" })).rejects.toThrow("STALE_VERSION");
  await f.pool.query("INSERT INTO resource_readers VALUES($1,'source','source-a','reader')", [f.workspaceId]);
  await expect(f.service.acceptTurn(f.reader, thread.id, { expectedRevision: continuation, nonce: "scope-changed", question: "old scope", mode: "offline" })).rejects.toThrow("STALE_VERSION");
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id='reader'", [f.workspaceId]);
  const followup = await f.service.acceptTurn(f.reader, thread.id, { expectedRevision: continuation, nonce: "followup", question: "after revocation", mode: "offline" });
  expect(followup.contextOmitted).toBe(true);
  const restarted = new QuestionsService(f.pool,{runtime:f.runtime,authorize:async (...args)=>{await authorizeActionDb(...args);},runQuery:async()=>{throw Error("UNUSED");}});
  expect((await restarted.acceptTurn(f.reader,thread.id,{expectedRevision:continuation,nonce:"followup",question:"after revocation",mode:"offline"})).turnId).toBe(followup.turnId);
  await expect(restarted.acceptTurn(f.reader,thread.id,{expectedRevision:continuation,nonce:"post-restart",question:"again",mode:"offline"})).rejects.toThrow("STALE_VERSION");
  await expect(f.service.acceptTurn(f.reader, thread.id, { expectedRevision: continuation, nonce: "replay", question: "again", mode: "offline" })).rejects.toThrow("STALE_VERSION");
});
test("listing 100 threads shares one current view and does not load it for empty threads", async () => {
  const f = await setup();
  await f.pool.query(
    "INSERT INTO question_threads(workspace_id,id,principal_id) SELECT $1,'thread-'||lpad(n::text,3,'0'),'reader' FROM generate_series(1,100) n",
    [f.workspaceId],
  );
  const view = vi.spyOn(f.runtime, "view");
  const spies = new Map<PoolClient, ReturnType<typeof vi.spyOn>>();
  const onAcquire = (client: PoolClient) => {
    if (!spies.has(client)) spies.set(client, vi.spyOn(client, "query"));
  };
  f.pool.on("acquire", onAcquire);
  expect(
    (await f.service.listThreads(f.reader, { limit: 100 })).items,
  ).toHaveLength(100);
  expect(view).toHaveBeenCalledTimes(0);
  const count = () =>
    [...spies.values()].reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  const emptyQueries = count();
  expect(emptyQueries).toBeLessThan(75);
  const accepted = await f.service.acceptTurn(f.reader, "thread-001", {
    expectedRevision: 0,
    nonce: "one",
    question: "test",
    mode: "offline",
  });
  expect(accepted.turnId).toBeTruthy();
  await f.pool.query(
    "INSERT INTO question_turns(workspace_id,thread_id,id,principal_id,ordinal,nonce,request_hash,question,mode,status,sealed) SELECT t.workspace_id,t.id,'turn-'||t.id,'reader',1,'one',q.request_hash,q.question,q.mode,q.status,q.sealed FROM question_threads t JOIN question_turns q ON q.workspace_id=t.workspace_id AND q.id=$2 WHERE t.workspace_id=$1 AND t.id<>'thread-001'",
    [f.workspaceId, accepted.turnId],
  );
  await f.pool.query(
    "UPDATE question_threads SET revision=1 WHERE workspace_id=$1",
    [f.workspaceId],
  );
  view.mockClear();
  const before = count(),
    start = performance.now();
  const listing = f.service.listThreads(f.reader, { limit: 100 });
  const concurrent = f.service.createThread(f.reader);
  const [page] = await Promise.all([listing, concurrent]);
  const elapsed = performance.now() - start,
    populatedQueries = count() - before;
  expect(page.items).toHaveLength(100);
  expect(view).toHaveBeenCalledTimes(0);
  expect(populatedQueries).toBeLessThan(3500);
  expect(elapsed).toBeLessThan(10000);
  console.info(
    `thread-list empty=${emptyQueries} queries; populated+concurrent=${populatedQueries} queries; elapsed=${Math.round(elapsed)}ms`,
  );
  f.pool.off("acquire", onAcquire);
  for (const spy of spies.values()) spy.mockRestore();
}, 20000);

test("private durable thread admission CAS, nonce replay and orphan enqueue retry", async () => {
  const f = await setup();
  const thread = await f.service.createThread(f.reader);
  const input = {
    expectedRevision: 0,
    nonce: "accepted-once",
    question: "기존 내용",
    mode: "offline",
  };
  const accepted = await f.service.acceptTurn(f.reader, thread.id, input);
  expect(accepted).toMatchObject({
    threadId: thread.id,
    revision: 1,
    status: "pending",
  });
  expect(await f.service.acceptTurn(f.reader, thread.id, input)).toEqual(
    accepted,
  );
  await expect(
    f.service.acceptTurn(f.reader, thread.id, { ...input, nonce: "other" }),
  ).rejects.toThrow("STALE_VERSION");
  await expect(f.service.readThread(f.ctx, thread.id)).rejects.toThrow(
    "NOT_FOUND",
  );
  expect((await f.service.listThreads(f.ctx)).items).toEqual([]);
  const adapter = f.service.questionJobAdapter();
  const prepared = await transaction(f.pool, f.workspaceId, (db) =>
    adapter.prepare(db, f.reader, {
      threadId: thread.id,
      turnId: accepted.turnId,
    }),
  );
  expect(JSON.stringify(prepared.payload)).not.toContain("기존 내용");
  let submitted = 0;
  f.service.setSubmit(async (_ctx, payload, key) => {
    submitted++;
    expect(payload).toEqual({ threadId: thread.id, turnId: accepted.turnId });
    expect(key).toBe(`question:${accepted.turnId}`);
    return { id: "durable-job", status: "queued" };
  });
  expect(
    await f.service.resumeTurn(f.reader, thread.id, accepted.turnId),
  ).toMatchObject({ id: "durable-job", status: "queued" });
  expect(submitted).toBe(1);
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
    [f.workspaceId],
  );
  await expect(
    transaction(f.pool, f.workspaceId, (db) =>
      adapter.prepare(db, f.reader, prepared.payload),
    ),
  ).rejects.toThrow("STALE_VERSION");
  const read = await f.service.readThread(f.reader, thread.id);
  expect(read.turns).toEqual([]);
  expect(read.contextOmitted).toBe(true);
  expect(JSON.stringify(read)).not.toContain("기존 내용");
});

test("historical search reads actual old body, reports unknown metadata and binds cursors to filters and ACL", async () => {
  const f = await setup();
  await f.pool.query("INSERT INTO versions VALUES($1,$2,2,$3)", [
    f.workspaceId,
    "topic",
    {
      id: "v2",
      number: 2,
      content: "현재 권고 내용",
      author: "editor",
      reason: "new",
      at: "2026-10-30T00:00:00Z",
      sourceIds: ["source-a"],
    },
  ]);
  expect(
    (await f.service.search(f.reader, { query: "기존", historical: false }))
      .items,
  ).toEqual([]);
  const old = await f.service.search(f.reader, {
    query: "기존",
    historical: true,
  });
  expect(old.items).toHaveLength(1);
  expect(old.items[0]).toMatchObject({
    pageId: "topic",
    version: 1,
    content: "기존 내용",
    historical: true,
    currentRecommendation: false,
    metadataStatus: "unknown",
    isCurrentVersion: false,
  });
  const latestHistory=await f.service.search(f.reader,{query:"현재 권고 내용",historical:true});
  expect(latestHistory.items[0]).toMatchObject({version:2,isCurrentVersion:true,historical:true,currentRecommendation:false});
  expect(old.items[0].title).toBeNull();
  const all = await f.service.search(f.reader, { historical: true, limit: 1 });
  expect(all.nextCursor).toBeTruthy();
  const next = await f.service.search(f.reader, {
    historical: true,
    limit: 1,
    cursor: all.nextCursor,
  });
  expect(next.items[0].version).not.toBe(all.items[0].version);
  await expect(
    f.service.search(f.reader, {
      query: "changed",
      historical: true,
      limit: 1,
      cursor: all.nextCursor,
    }),
  ).rejects.toThrow("STALE_CURSOR");
  await expect(
    f.service.search(f.ctx, {
      historical: true,
      limit: 1,
      cursor: all.nextCursor,
    }),
  ).rejects.toThrow("STALE_CURSOR");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
    [f.workspaceId],
  );
  await expect(
    f.service.search(f.reader, {
      historical: true,
      limit: 1,
      cursor: all.nextCursor,
    }),
  ).rejects.toThrow("STALE_CURSOR");
  expect(
    (await f.service.search(f.reader, { historical: true })).items,
  ).toEqual([]);
});

test("feedback binds actual answer/version and page versions, routes active business responsibility only and remains an unverified claim", async () => {
  const f = await setup();
  const answer = await f.runtime.query(f.reader, "기존", "offline");
  await f.pool.query(
    "INSERT INTO governance_business_owners(workspace_id,page_id,revision,owner_id,backup_id) VALUES($1,$2,1,$3,$4)",
    [f.workspaceId, "topic", "editor", "reviewer"],
  );
  const input = {
    answerId: answer.id,
    version: 1,
    nonce: "report1",
    category: "incorrect",
    reason: "조건이 누락되었습니다.",
  };
  const result = await f.service.reportFeedback(f.reader, input);
  expect(result).toMatchObject({
    answerId: answer.id,
    version: 1,
    claim: true,
    verified: false,
    work: [
      {
        pageId: "topic",
        version: 1,
        recipientIds: ["editor"],
        status: "pending",
      },
    ],
  });
  expect(await f.service.reportFeedback(f.reader, input)).toEqual(result);
  await expect(
    f.service.reportFeedback(f.reader, { ...input, reason: "changed" }),
  ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  await expect(
    f.service.reportFeedback(f.reader, {
      ...input,
      nonce: "wrong-version",
      version: 2,
    }),
  ).rejects.toThrow();
  await expect(
    f.service.reportFeedback(f.ctx, { ...input, nonce: "stolen" }),
  ).rejects.toThrow("NOT_FOUND");
  await f.pool.query(
    "UPDATE access_principals SET active=false WHERE id='editor'",
  );
  const disabled = await f.service.reportFeedback(f.reader, {
    ...input,
    nonce: "report-disabled-owner",
  });
  expect(disabled.work[0]).toMatchObject({
    recipientIds: [],
    status: "pending-unassigned",
  });
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM question_feedback WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("2");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
    [f.workspaceId],
  );
  await expect(
    f.service.reportFeedback(f.reader, { ...input, nonce: "revoked" }),
  ).rejects.toThrow();
  expect((await f.service.feedback(f.reader)).items).toEqual([]);
  // Restore global fixture principal for other workspaces/tests.
  await f.pool.query(
    "UPDATE access_principals SET active=true WHERE id='editor'",
  );
});

test("concurrent admissions have exactly one CAS winner and reject forged grants or another owner turn", async () => {
  const f = await setup();
  const t = await f.service.createThread(f.reader);
  const input = { expectedRevision: 0, question: "기존", mode: "offline" };
  const results = await Promise.allSettled([
    f.service.acceptTurn(f.reader, t.id, { ...input, nonce: "a" }),
    f.service.acceptTurn(f.reader, t.id, { ...input, nonce: "b" }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    (results.find((r) => r.status === "rejected") as PromiseRejectedResult)
      .reason.message,
  ).toBe("STALE_VERSION");
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM question_turns WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("1");
  await expect(
    f.service.acceptTurn(f.reader, t.id, {
      ...input,
      nonce: "bad",
      principalId: "editor",
    }),
  ).rejects.toThrow();
  const winner = (
    results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{
      turnId: string;
    }>
  ).value;
  await expect(
    transaction(f.pool, f.workspaceId, (db) =>
      f.service
        .questionJobAdapter()
        .prepare(db, f.ctx, { threadId: t.id, turnId: winner.turnId }),
    ),
  ).rejects.toThrow("NOT_FOUND");
});

test("trusted adapter contract omits revoked prior raw question and rejects changed sealed inputs before invoking runner (not runtime end-to-end evidence)", async () => {
  const f = await setup();
  const t = await f.service.createThread(f.reader);
  const first = await f.service.acceptTurn(f.reader, t.id, {
    expectedRevision: 0,
    nonce: "one",
    question: "기존 USER_PROTECTED_QUOTE",
    mode: "offline",
  });
  // A historical fixture with an ACTUAL RuntimeService-produced answer, not a made-up answer ID.
  const answer = await f.runtime.query(
    f.reader,
    "기존 USER_PROTECTED_QUOTE",
    "offline",
  );
  await f.pool.query(
    "UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, first.turnId, answer.id],
  );
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
    [f.workspaceId],
  );
  const revokedThread = await f.service.readThread(f.reader, t.id);
  const next = await f.service.acceptTurn(f.reader, t.id, {
    expectedRevision: revokedThread.continuation!,
    nonce: "two",
    question: "새로운 질문",
    mode: "model",
  });
  expect(next.contextOmitted).toBe(true);
  let invoked = 0;
  let modelInput: unknown;
  const contract = new QuestionsService(f.pool, {
    runtime: f.runtime,
    authorize: async (...a) => {
      await authorizeActionDb(...a);
    },
    runQuery: async (ctx, question, _mode, _execution, context) => {
      invoked++;
      modelInput = await transaction(f.pool, f.workspaceId, async (db) => ({
        question,
        ...(await context.resolve(db, (await f.runtime.view(db, ctx)).state)),
      }));
      throw Error("INSPECTED_CONTEXT");
    },
  });
  const adapter = contract.questionJobAdapter();
  const prepared = await transaction(f.pool, f.workspaceId, (db) =>
    adapter.prepare(db, f.reader, { threadId: t.id, turnId: next.turnId }),
  );
  await expect(
    adapter.execute(f.reader, prepared.payload, {} as RuntimeExecution),
  ).rejects.toThrow("INSPECTED_CONTEXT");
  expect(invoked).toBe(1);
  expect(JSON.stringify(modelInput)).not.toContain("USER_PROTECTED_QUOTE");
  expect(modelInput).toMatchObject({
    messages: [],
    pageIds: [],
    sourceIds: [],
  });
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'source','source-a','reader')",
    [f.workspaceId],
  );
  // Read permission and source input changed since admission: no silently expanded context.
  // Empty previously admitted context must not include newly allowed sources.
  const visible = (await contract.readThread(f.reader, t.id)).turns;
  expect(visible).toHaveLength(2);
  // The seal intentionally contains no newly allowed sources; queue selects only admitted inputs.
  const thirdThread = await contract.createThread(f.reader);
  const third = await contract.acceptTurn(f.reader, thirdThread.id, {
    expectedRevision: 0,
    nonce: "three",
    question: "기존",
    mode: "model",
  });
  const sealed = await transaction(f.pool, f.workspaceId, (db) =>
    adapter.prepare(db, f.reader, {
      threadId: thirdThread.id,
      turnId: third.turnId,
    }),
  );
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{content}','\"changed source\"') WHERE workspace_id=$1 AND id='source-a'",
    [f.workspaceId],
  );
  await expect(
    adapter.execute(f.reader, sealed.payload, {} as RuntimeExecution),
  ).rejects.toThrow("STALE_VERSION");
  expect(invoked).toBe(1);
});

test("combined current filters use actual workflow/business metadata and literal long text, with no unapproved filter keys", async () => {
  const f = await setup();
  await f.pool.query(
    "UPDATE pages SET data=data||$2::jsonb WHERE workspace_id=$1 AND id='topic'",
    [f.workspaceId, { tags: ["postgres", "production"], category: "runbook" }],
  );
  await f.pool.query(
    "INSERT INTO workflow_document_state(workspace_id,page_id,state,data) VALUES($1,'topic','archived',$2)",
    [
      f.workspaceId,
      {
        properties: { project: "checkout", environment: "Ubuntu" },
        reviewDue: "2026-11-03T00:00:00Z",
      },
    ],
  );
  await f.pool.query(
    "INSERT INTO governance_business_owners(workspace_id,page_id,revision,owner_id,backup_id) VALUES($1,'topic',1,'editor','reviewer')",
    [f.workspaceId],
  );
  const filters = {
    query: "기존",
    type: "runbook",
    businessOwner: "editor",
    tags: ["postgres", "production"],
    state: "archived",
    reviewDateFrom: "2026-11-01T00:00:00.000Z",
    reviewDateTo: "2026-11-05T00:00:00.000Z",
    periodFrom: "2026-10-01T00:00:00.000Z",
    periodTo: "2026-10-30T00:00:00.000Z",
    project: "checkout",
    environment: "Ubuntu",
    archived: true,
  };
  expect((await f.service.search(f.reader, filters)).items).toHaveLength(1);
  for (const wrong of [
    { tags: ["not-present"] },
    { businessOwner: "reader" },
    { environment: "Windows" },
    { archived: false },
    { project: "other" },
  ])
    expect(
      (await f.service.search(f.reader, { ...filters, ...wrong })).items,
    ).toEqual([]);
  expect(
    (await f.service.search(f.reader, { query: "%'; DROP TABLE pages; --" }))
      .items,
  ).toEqual([]);
  await expect(
    f.service.search(f.reader, { query: "기존", rawSQL: "true" }),
  ).rejects.toThrow();
  expect(
    (await f.service.search(f.reader, { historical: true, type: "runbook" }))
      .items,
  ).toEqual([]);
});

test.each([
  {
    label: "canonical string",
    field: { environment: "Fedora" },
    expected: "Fedora",
  },
  { label: "explicit null", field: { environment: null }, expected: undefined },
  { label: "explicit empty string", field: { environment: "" }, expected: "" },
  {
    label: "structured map",
    field: { environment: { os: "linux" } },
    expected: undefined,
  },
])(
  "current and historical environment prefer $label to an obsolete nested string",
  async ({ field, expected }) => {
    const f = await setup();
    await f.pool.query(
      "INSERT INTO workflow_document_state(workspace_id,page_id,data) VALUES($1,'topic',$2)",
      [f.workspaceId, { ...field, properties: { environment: "obsolete" } }],
    );
    await transaction(f.pool, f.workspaceId, async (db) => {
      await db.query(
        "INSERT INTO versions SELECT workspace_id,page_id,2,data || $2::jsonb FROM versions WHERE workspace_id=$1 AND page_id='topic' AND number=1",
        [f.workspaceId, { id: "captured-v2", number: 2 }],
      );
      await capturePublishedVersionMetadata(db, f.editor, "topic", 2);
    });
    for (const historical of [false, true]) {
      const results = await f.service.search(f.reader, { historical });
      const page = results.items.find(
        (item) => item.pageId === "topic" && item.version === 2,
      );
      expect(page).toBeDefined();
      expect(page!.metadata?.environment).toBe(expected);
      expect(
        (
          await f.service.search(f.reader, {
            historical,
            environment: "obsolete",
          })
        ).items,
      ).toEqual([]);
      if (expected)
        expect(
          (
            await f.service.search(f.reader, {
              historical,
              environment: expected,
            })
          ).items.map((item) => item.version),
        ).toEqual([2]);
    }
  },
);

test("a summary-only publication keeps legacy string search, preserves version-bound history through a map edit and rechecks current lineage", async () => {
  const f = await setup();
  const { versions, ...parent } = {
    ...seedPage,
    id: "search-parent",
    title: "상위 문서",
  };
  await f.pool.query(
    "INSERT INTO resources VALUES($1,'page','search-parent')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'search-parent',$2)",
    [f.workspaceId, parent],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'search-parent',1,$2)", [
    f.workspaceId,
    versions[0],
  ]);
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,'search-parent',principal_id FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic'",
    [f.workspaceId],
  );
  const independent = {
    workspaceId: f.workspaceId,
    principalId: "fixture-owner",
  };
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,resource_id,'fixture-owner' FROM resource_readers WHERE workspace_id=$1 AND principal_id='reviewer' ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO access_reviewers VALUES($1,'fixture-owner')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO workflow_document_state(workspace_id,page_id,parent_id,data) VALUES($1,'topic','search-parent',$2)",
    [f.workspaceId, { properties: { environment: "Ubuntu" } }],
  );
  // Older snapshots may contain only the nested string. Seed that format once for v1.
  await transaction(f.pool, f.workspaceId, async (db) => {
    const { environment: _unused, ...snapshot } = await currentMetadata(
      db,
      f.ctx,
      "topic",
    );
    await db.query(
      "INSERT INTO version_metadata(workspace_id,page_id,number,snapshot,snapshot_hash,anchors,actor_id) VALUES($1,'topic',1,$2,$3,$4,$5)",
      [
        f.workspaceId,
        snapshot,
        fingerprint(snapshot),
        { anchors: [] },
        f.ctx.principalId,
      ],
    );
  });
  const properties = new DocumentPropertiesService(
    new WorkflowService(f.pool, f.runtime, authorizeInTransaction),
  );
  const knowledge = new KnowledgeService(f.pool);
  const matches = async (historical = false, environment?: string) =>
    (await f.service.search(f.reader, { historical, environment })).items
      .filter((i) => i.pageId === "topic")
      .map((i) => ({
        version: i.version,
        environment: i.metadata?.environment,
      }));
  async function approveEdit(
    environment: string | Record<string, string>,
    summary: string,
  ) {
    const { metadata: m } = await properties.read(f.ctx, "topic");
    const proposal = await properties.propose(f.ctx, "topic", {
      category: m.category,
      summary,
      tags: m.tags,
      properties: m.properties,
      environment,
      reviewDue: null,
      expectedVersion: m.number,
      expectedRevision: m.settingsRevision,
      reason: "속성 검토",
      mutationId: randomUUID(),
    });
    await expect(
      knowledge.approve(f.ctx, proposal.id, proposal.hash),
    ).rejects.toThrow();
    await knowledge.approve(independent, proposal.id, proposal.hash);
    return proposal;
  }
  const previous = [{ version: 1, environment: "Ubuntu" }],
    published = [{ version: 2, environment: "Ubuntu" }];
  const historicalVersions = [...published, ...previous];
  expect(await matches(true, "Ubuntu")).toEqual(previous);
  expect(await matches(false, "Ubuntu")).toEqual(previous);
  const summaryOnly = await approveEdit("Ubuntu", "요약 변경");
  expect(await matches(false, "Ubuntu")).toEqual(previous);
  await knowledge.publish(
    independent,
    summaryOnly.id,
    summaryOnly.hash,
    randomUUID(),
  );
  expect(await matches(false, "Ubuntu")).toEqual(published);
  expect(await matches(true, "Ubuntu")).toEqual(historicalVersions);
  const map = { os: "linux", version: "17" };
  const structured = await approveEdit(map, "요약 변경");
  expect(await matches(false, "Ubuntu")).toEqual(published);
  await knowledge.publish(
    independent,
    structured.id,
    structured.hash,
    randomUUID(),
  );
  const { metadata } = await properties.read(f.reader, "topic");
  expect(metadata.environment).toEqual(map);
  expect(metadata.properties).not.toHaveProperty("environment");
  expect(await matches(false, "Ubuntu")).toEqual([]);
  expect(await matches()).toEqual([{ version: 3, environment: undefined }]);
  expect(await matches(true, "Ubuntu")).toEqual(historicalVersions);
  await expect(
    f.service.search(f.reader, { environment: map }),
  ).rejects.toThrow();
  for (const [kind, id] of [
    ["source", "source-a"],
    ["page", "search-parent"],
  ]) {
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind=$2 AND resource_id=$3 AND principal_id='reader'",
      [f.workspaceId, kind, id],
    );
    expect(await matches()).toEqual([]);
    expect(await matches(true, "Ubuntu")).toEqual([]);
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,$2,$3,'reader')",
      [f.workspaceId, kind, id],
    );
    expect(await matches()).toEqual([{ version: 3, environment: undefined }]);
    expect(await matches(true, "Ubuntu")).toEqual(historicalVersions);
  }
});

test("migration103 snapshots search actual historical title/type/tags/environment without copying current metadata or current business owner", async () => {
  const f = await setup();
  await f.pool.query(
    "UPDATE pages SET data=data||$2::jsonb WHERE workspace_id=$1 AND id='topic'",
    [
      f.workspaceId,
      { title: "이전 제목", category: "old-type", tags: ["old-tag"] },
    ],
  );
  await f.pool.query(
    "INSERT INTO workflow_document_state(workspace_id,page_id,data) VALUES($1,'topic',$2)",
    [
      f.workspaceId,
      {
        properties: { environment: "old-env", project: "old-project" },
        reviewDue: "2026-10-01T00:00:00Z",
      },
    ],
  );
  await transaction(f.pool, f.workspaceId, async (db) => {
    const original = (
      await db.query(
        "SELECT data FROM versions WHERE workspace_id=$1 AND page_id='topic' AND number=1",
        [f.workspaceId],
      )
    ).rows[0].data;
    await db.query("INSERT INTO versions VALUES($1,'topic',2,$2)", [
      f.workspaceId,
      { ...original, id: "captured-v2", number: 2 },
    ]);
    await capturePublishedVersionMetadata(db, f.editor, "topic", 2);
  });
  await f.pool.query(
    "UPDATE pages SET data=data||$2::jsonb WHERE workspace_id=$1 AND id='topic'",
    [
      f.workspaceId,
      { title: "현재 비밀 제목", category: "new-type", tags: ["new-tag"] },
    ],
  );
  await f.pool.query(
    "UPDATE workflow_document_state SET data=$2,revision=revision+1 WHERE workspace_id=$1 AND page_id='topic'",
    [
      f.workspaceId,
      { properties: { environment: "new-env", project: "new-project" } },
    ],
  );
  await f.pool.query(
    "INSERT INTO governance_business_owners(workspace_id,page_id,revision,owner_id,backup_id) VALUES($1,'topic',1,'editor','reviewer')",
    [f.workspaceId],
  );
  const result = await f.service.search(f.reader, {
    historical: true,
    query: "기존",
    type: "old-type",
    tags: ["old-tag"],
    environment: "old-env",
    project: "old-project",
  });
  expect(result.items).toHaveLength(1);
  expect(result.items[0]).toMatchObject({
    title: "이전 제목",
    version: 2,
    historical: true,
    currentRecommendation: false,
    metadataStatus: "known",
  });
  expect(JSON.stringify(result)).not.toContain("현재 비밀 제목");
  expect(
    (await f.service.search(f.reader, { historical: true, type: "new-type" }))
      .items,
  ).toEqual([]);
  // migration103 did not record the then-business-owner; never infer today's owner.
  expect(
    (
      await f.service.search(f.reader, {
        historical: true,
        businessOwner: "editor",
      })
    ).items,
  ).toEqual([]);
});

test("bounded paginated history tolerates repeated roots and unrelated workspace rows", async () => {
  const f=await setup(), thread=await f.service.createThread(f.reader);
  const seed=await f.service.acceptTurn(f.reader,thread.id,{expectedRevision:0,nonce:"seed-paged",question:"paged",mode:"offline"});
  const answer=await f.runtime.query(f.reader,"기존","offline");
  await f.pool.query("UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",[f.workspaceId,seed.turnId,answer.id]);
  await f.pool.query("INSERT INTO question_turns(workspace_id,thread_id,id,principal_id,ordinal,nonce,request_hash,question,mode,status,sealed,answer_id,answer_version) SELECT workspace_id,thread_id,'page-'||n,principal_id,n,'paged-'||n,request_hash,question,mode,status,sealed,answer_id,answer_version FROM question_turns CROSS JOIN generate_series(2,22) n WHERE workspace_id=$1 AND id=$2",[f.workspaceId,seed.turnId]);
  await f.pool.query("UPDATE question_threads SET revision=22 WHERE workspace_id=$1 AND id=$2",[f.workspaceId,thread.id]);
  await f.pool.query("INSERT INTO resources SELECT $1,'source','unrelated-'||n FROM generate_series(1,129) n",[f.workspaceId]);
  await f.pool.query("INSERT INTO sources(workspace_id,id,data) SELECT $1,'unrelated-'||n,jsonb_build_object('id','unrelated-'||n) FROM generate_series(1,129) n",[f.workspaceId]);
  const first=await f.service.readThread(f.reader,thread.id);
  expect(first.turns).toHaveLength(20);
  expect((first as typeof first & { nextCursor:string }).nextCursor).toBeTruthy();
  const second=await f.service.readThread(f.reader,thread.id,(first as typeof first & { nextCursor:string }).nextCursor);
  expect(second.turns).toHaveLength(2);
  expect(JSON.stringify(second)).not.toContain("unrelated-");
});

test("normal admission of 22 turns stays readable with repeated page and source roots", async () => {
  const f=await setup(), thread=await f.service.createThread(f.reader);
  let revision:number|string=0;
  for(let i=0;i<22;i++) {
    const turn=await f.service.acceptTurn(f.reader,thread.id,{expectedRevision:revision,nonce:`normal-${i}`,question:`question ${i}`,mode:"offline"});
    const answer=await f.runtime.query(f.reader,"기존","offline");
    await f.pool.query("UPDATE question_turns SET status='completed',answer_id=$3,answer_version=1 WHERE workspace_id=$1 AND id=$2",[f.workspaceId,turn.turnId,answer.id]);
    const current=await f.service.readThread(f.reader,thread.id);
    revision=current.revision ?? current.continuation!;
  }
  const latest=await f.service.readThread(f.reader,thread.id);
  expect(latest.nextCursor).toBeTruthy();
  const older=await f.service.readThread(f.reader,thread.id,latest.nextCursor!);
  expect(latest.turns.length+older.turns.length).toBe(22);
  expect(latest.turns.every(t=>t.ordinal===null)).toBe(true);
  await expect(f.service.readThread(f.ctx,thread.id,latest.nextCursor!)).rejects.toThrow("NOT_FOUND");
  let sent: unknown;
  const contract = new QuestionsService(f.pool,{runtime:f.runtime,authorize:async (...args)=>{await authorizeActionDb(...args);},runQuery:async (ctx,_q,_mode,_execution,context)=>{sent=await transaction(f.pool,f.workspaceId,async db=>context.resolve(db,(await f.runtime.view(db,ctx)).state));throw Error("INSPECT_WINDOW");}});
  const contractView=await contract.readThread(f.reader,thread.id);
  const next=await contract.acceptTurn(f.reader,thread.id,{expectedRevision:contractView.continuation!,nonce:"after-reading-old",question:"follow",mode:"offline"});
  const adapter=contract.questionJobAdapter();
  const prepared=await transaction(f.pool,f.workspaceId,db=>adapter.prepare(db,f.reader,{threadId:thread.id,turnId:next.turnId}));
  await expect(adapter.execute(f.reader,prepared.payload,{} as RuntimeExecution)).rejects.toThrow("INSPECT_WINDOW");
  expect(JSON.stringify(sent)).not.toContain("question 0");
  expect(JSON.stringify(sent)).toContain("question 21");
  await expect(f.service.readThread(f.reader,thread.id,latest.nextCursor!)).rejects.toThrow("STALE_CURSOR");
}, 60000);

test("admission rejects a source that would make its new history page unreadable", async () => {
  const f=await setup(), thread=await f.service.createThread(f.reader);
  await f.pool.query("UPDATE sources SET data=jsonb_set(data,'{content}',to_jsonb(repeat('x',270000))) WHERE workspace_id=$1 AND id='source-a'",[f.workspaceId]);
  await expect(f.service.acceptTurn(f.reader,thread.id,{expectedRevision:0,nonce:"oversized-source",question:"question",mode:"offline"})).rejects.toThrow("QUESTION_HISTORY_LIMIT");
  expect((await f.pool.query("SELECT count(*)::int AS n FROM question_turns WHERE workspace_id=$1 AND thread_id=$2",[f.workspaceId,thread.id])).rows[0].n).toBe(0);
});


test("title-first search ranks the entire authorized corpus before keyset pagination with no model", async () => {
  const f = await setup();
  for (let n = 0; n < 13; n++) {
    const id = `quick-${n}`, {versions, ...metadata} = {...seedPage, id, title: n === 12 ? "코드_retry" : `본문 문서 ${n}`};
    await f.pool.query("INSERT INTO resources VALUES($1,'page',$2)", [f.workspaceId,id]);
    await f.pool.query("INSERT INTO resource_readers VALUES($1,'page',$2,'reader')", [f.workspaceId,id]);
    await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)", [f.workspaceId,id,metadata]);
    await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3)", [f.workspaceId,id,{...versions[0],id:`v-${id}`,content:"본문 코드_retry",at:n===12 ? "2026-01-01T00:00:00Z" : "2026-10-29T00:00:00Z"}]);
  }
  const input = {query:"코드_retry", sort:"title",limit:10};
  const first = await f.service.search(f.reader,input);
  expect(first.items).toHaveLength(10);
  expect(first.items[0].pageId).toBe("quick-12");
  const next = await f.service.search(f.reader,{...input,cursor:first.nextCursor});
  expect(next.items).toHaveLength(3);
  expect(new Set([...first.items,...next.items].map(i=>i.pageId)).size).toBe(13);
  await expect(f.service.search(f.reader,{...input,sort:"recent",cursor:first.nextCursor})).rejects.toThrow("STALE_CURSOR");
  await expect(f.service.search(f.ctx,{...input,cursor:first.nextCursor})).rejects.toThrow("STALE_CURSOR");
  await expect(f.service.search(f.reader,{...input,limit:25,cursor:first.nextCursor})).rejects.toThrow("STALE_CURSOR");
  const other=await setup();
  await expect(f.service.search(other.reader,{...input,cursor:first.nextCursor})).rejects.toThrow("STALE_CURSOR");
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",[f.workspaceId]);
  await expect(f.service.search(f.reader,{...input,cursor:first.nextCursor})).rejects.toThrow("STALE_CURSOR");
  expect((await f.service.search(f.reader,input)).items).toEqual([]);
});

test("title search omits denied current ancestors and does not count rendering as a visit", async () => {
 const f=await setup();
 const {versions,...metadata}={...seedPage,id:"search-parent",title:"상위"};
 await f.pool.query("INSERT INTO resources VALUES($1,'page','search-parent')",[f.workspaceId]);
 await f.pool.query("INSERT INTO resource_readers VALUES($1,'page','search-parent','reader')",[f.workspaceId]);
 await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,'search-parent',$2)",[f.workspaceId,metadata]);
 await f.pool.query("INSERT INTO versions VALUES($1,'search-parent',1,$2)",[f.workspaceId,versions[0]]);
 await f.pool.query("INSERT INTO workflow_document_state(workspace_id,page_id,parent_id) VALUES($1,'topic','search-parent')",[f.workspaceId]);
 expect((await f.service.search(f.reader,{query:"주제",sort:"title"})).items[0].title).toBe("주제");
 expect((await f.pool.query("SELECT * FROM workflow_activity WHERE workspace_id=$1",[f.workspaceId])).rows).toEqual([]);
 await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='search-parent' AND principal_id='reader'",[f.workspaceId]);
 expect(await f.service.search(f.reader,{query:"주제",sort:"title"})).toMatchObject({items:[],nextCursor:null});
});

test("unassigned feedback has one claimant, requires a reason for dismissal and reports the decision", async () => {
  const f = await setup();
  const answer = await f.runtime.query(f.reader, "기존", "offline");
  const report = await f.service.reportFeedback(f.reader, {
    answerId: answer.id, version: 1, nonce: "unassigned", category: "incorrect", reason: "적용 조건 누락",
  });
  const target = { feedbackId: report.id, pageId: "topic", version: 1 };
  expect((await f.service.feedback(f.ctx)).items).toMatchObject([{ id: report.id }]);
  await expect(f.service.reports.act(f.reader, { ...target, action: "claim" })).rejects.toThrow();
  const actors = [{ ...f.editor, authorization: f.ctx.authorization }, f.ctx];
  const claims = await Promise.allSettled(actors.map(actor => f.service.reports.act(actor, { ...target, action: "claim" })));
  expect(claims.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const winner = actors[claims.findIndex(result => result.status === "fulfilled")];
  await expect(f.service.reports.act(winner, { ...target, action: "dismiss", reason: "  " })).rejects.toThrow();
  await f.service.reports.act(winner, { ...target, action: "dismiss", reason: "현재 조건을 확인했습니다." });
  expect((await f.service.feedback(f.reader)).items[0].work[0]).toMatchObject({
    status: "dismissed", reason: "현재 조건을 확인했습니다.",
  });
});

test("a linked proposal resolves only on actual publication and replay gives one reporter notification", async () => {
  const f = await setup();
  const editor = { ...f.editor, authorization: f.ctx.authorization };
  const answer = await f.runtime.query(f.reader, "기존", "offline");
  const report = await f.service.reportFeedback(f.reader, {
    answerId: answer.id, version: 1, nonce: "correction", category: "incorrect", reason: "정정 요청",
  });
  const target = { feedbackId: report.id, pageId: "topic", version: 1 };
  expect((await f.service.feedback(editor)).items).toMatchObject([{ id: report.id }]);
  await f.service.reports.act(editor, { ...target, action: "claim" });
  const batch = await f.runtime.core.propose(editor, [{
    id: "topic", title: "주제", summary: "조건 정정", content: "수정된 내용", scope: "team", links: [], facts: [],
    sourceIds: ["source-a"], baseVersion: 1,
  }], ["source-a"]);
  await f.service.reports.act(editor, { ...target, action: "link", batchId: batch.id });
  expect((await f.service.feedback(f.reader)).items[0].work[0]).toMatchObject({ status: "proposed", publishedVersion: null });
  const other = await f.service.reportFeedback(f.reader, {
    answerId:answer.id,version:1,nonce:"other-report",category:"incorrect",reason:"별도 조건 확인",
  });
  await f.pool.query("UPDATE batches SET data=jsonb_set(data,'{status}',to_jsonb('conflict'::text)) WHERE workspace_id=$1 AND id=$2",[f.workspaceId,batch.id]);
  expect((await f.service.feedback(editor)).items.find(i=>i.id===report.id)?.work[0].canDecide).toBe(true);
  const replacement = await f.runtime.core.propose(editor,[{id:"topic",title:"주제",summary:"수정",content:"확인한 수정",scope:"team",links:[],facts:[],sourceIds:["source-a"],baseVersion:1}],["source-a"]);
  await f.service.reports.act(editor,{...target,action:"link",batchId:replacement.id});
  await f.runtime.core.approve(f.ctx, replacement.id, replacement.hash);
  for (const key of ["publish", "redelivery"]) await f.runtime.core.publish(f.ctx, replacement.id, replacement.hash, key);
  expect((await f.service.feedback(f.reader)).items.find(i => i.id === report.id)?.work[0]).toMatchObject({ status: "published", publishedVersion: 2 });
  expect((await f.service.feedback(editor)).items.map(i=>i.id)).toContain(other.id);
  await f.service.reports.act(editor,{...target,feedbackId:other.id,action:"claim"});
  await f.service.reports.act(editor,{...target,feedbackId:other.id,action:"dismiss",reason:"이미 수정됨"});
  expect((await f.pool.query("SELECT id FROM workflow_notifications WHERE workspace_id=$1 AND principal_id='reader' AND kind='feedback-published'", [f.workspaceId])).rows).toHaveLength(1);
  await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND principal_id='reader' AND kind='source'", [f.workspaceId]);
  expect((await f.service.feedback(f.reader)).items).toEqual([]);
});

test("team requests send only confirmed text and answer an authorized requester with the published version", async () => {
  const f = await setup();
  const { handleQuestionRoute } = await import("./http");
  async function route(ctx: typeof f.reader, path: string, body?: unknown) {
    let reply: any;
    const handled = await handleQuestionRoute(
      {
        ctx,
        path: "/api/v1/questions/" + path,
        method: body === undefined ? "GET" : "POST",
        body,
        send: (_code, data) => {
          reply = data;
        },
      },
      f.service,
    );
    expect(handled).toBe(true);
    return reply;
  }
  const { namespace_id: teamId } = (
    await f.pool.query(
      "SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0];
  const input = {
    targetSpaceId: f.workspaceId,
    teamId,
    message: "인수 인계 절차 문서를 요청합니다.",
    confirmed: true,
    nonce: "request-1",
  };
  const request = await route(f.reader, "document-requests", input);
  expect((await route(f.reader, "document-requests", input)).id).toBe(
    request.id,
  );
  await expect(
    route(f.reader, "document-requests", { ...input, query: "개인 검색어" }),
  ).rejects.toThrow();
  await expect(
    route(f.reader, "document-requests", { ...input, confirmed: false }),
  ).rejects.toThrow();
  await expect(
    route(f.reader, "document-requests", { ...input, teamId: "another-team" }),
  ).rejects.toThrow();
  expect((await route(f.ctx, "document-requests")).items).toMatchObject([
    { id: request.id, message: input.message, status: "pending" },
  ]);
  const answer = { id: request.id, pageId: "topic", version: 1 };
  await expect(
    route(f.reader, "document-requests/answer", answer),
  ).rejects.toThrow();
  await route(f.ctx, "document-requests/answer", answer);
  await route(f.ctx, "document-requests/answer", answer);
  expect((await route(f.reader, "document-requests")).items[0]).toMatchObject({
    status: "answered",
    answer: { pageId: "topic", version: 1 },
  });
  expect(
    (
      await f.pool.query(
        "SELECT count(*) FROM workflow_notifications WHERE workspace_id=$1 AND principal_id='reader' AND kind='document-request-answered'",
        [f.workspaceId],
      )
    ).rows[0].count,
  ).toBe("1");
  const notices = await f.pool.query(
    "SELECT id FROM workflow_notifications WHERE workspace_id=$1 AND principal_id='reader' AND kind='document-request-answered'",
    [f.workspaceId],
  );
  const { handleWorkflowRoute } = await import("../workflows/http");
  const workflows = new WorkflowService(
    f.pool,
    f.runtime,
    authorizeInTransaction,
  );
  let legacy: any;
  const legacyRoute = (method: string, path: string) =>
    handleWorkflowRoute(
      {
        ctx: f.reader,
        method,
        path: "/api/v1/workflows/notifications" + path,
        body: {},
        send: (_status, data) => {
          legacy = data;
        },
      },
      workflows,
    );
  await legacyRoute("GET", "");
  expect(legacy.items.map((n: { id: string }) => n.id)).not.toContain(
    notices.rows[0].id,
  );
  await expect(
    legacyRoute("POST", "/" + notices.rows[0].id + "/read"),
  ).rejects.toThrow("NOT_FOUND");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND principal_id='reader' AND kind='source'",
    [f.workspaceId],
  );
  expect(
    (await route(f.reader, "document-requests")).items[0].answer,
  ).toBeNull();
});

test("a request from another space carries no origin metadata and a private document cannot answer it", async () => {
  const f = await setup();
  const target = await fixture();
  pools.push(target.pool);
  await adoptFixture(target.pool, target.workspaceId);
  const teamId = (
    await target.pool.query(
      "SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",
      [target.workspaceId],
    )
  ).rows[0].namespace_id;
  const request = await f.service.documentRequests.create(f.reader, {
    targetSpaceId: target.workspaceId,
    teamId,
    nonce: "cross",
    message: "공유할 주제",
    confirmed: true,
  });
  const targetCtx = { ...f.ctx, workspaceId: target.workspaceId };
  const team = await f.service.documentRequests.list(targetCtx);
  expect(team.items).toMatchObject([
    { id: request.id, message: "공유할 주제" },
  ]);
  expect(JSON.stringify(team)).not.toContain(f.workspaceId);
  expect((await f.service.documentRequests.list(f.ctx)).items).toEqual([]);
  await target.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND resource_id='source-a' AND principal_id='reader'",
    [target.workspaceId],
  );
  await expect(
    f.service.documentRequests.answer(targetCtx, {
      id: request.id,
      pageId: "topic",
      version: 1,
    }),
  ).rejects.toThrow("NOT_FOUND");
  expect(
    (await f.service.documentRequests.list(targetCtx)).items[0],
  ).toMatchObject({ status: "pending", answer: null });
  await target.pool.query(
    "UPDATE access_team_members SET active=false WHERE team_id=$1 AND principal_id='reader'",
    [teamId],
  );
  await expect(
    f.service.documentRequests.create(f.reader, {
      targetSpaceId: target.workspaceId,
      teamId,
      nonce: "after-removal",
      message: "공유할 주제",
      confirmed: true,
    }),
  ).rejects.toThrow();
});
