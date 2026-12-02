import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixture, source } from "./test-support";
import { KnowledgeService } from "./service";
import { exportModelUsageCsv, exportUsageCsv, usageSummary } from "./usage";
import { Pool } from "pg";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f?.pool.end();
});

test("records reads, writes and failures without source contents and distinguishes actual publications", async () => {
  const s = new KnowledgeService(f.pool);
  await s.readPage(f.reader, "topic");
  await expect(s.readPage(f.reader, "missing")).rejects.toThrow("NOT_FOUND");
  await s.registerSource(f.editor, { ...source, id: "new" }, [
    "editor",
    "reviewer",
  ]);
  const summary = await usageSummary(f.pool, f.ctx, 7);
  expect(summary).toMatchObject({
    scope: "workspace",
    total: 3,
    succeeded: 2,
    failed: 1,
    activeUsers: 2,
    publications: 0,
    timezone: "UTC",
    model: { inputTokens: null, outputTokens: null, cost: null },
  });
  expect(summary.daily).toHaveLength(7);
  expect(summary.operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ operation: "page.read", total: 2, failed: 1 }),
      expect.objectContaining({
        operation: "source.register",
        total: 1,
        failed: 0,
      }),
    ]),
  );
  const events = await f.pool.query(
    "SELECT * FROM usage_events WHERE workspace_id=$1",
    [f.workspaceId],
  );
  expect(events.rowCount).toBe(3);
  expect(JSON.stringify(events.rows)).not.toContain(source.content);
  expect(events.rows.every((r) => r.duration_ms >= 0)).toBe(true);
});

test("members only see their own use and unauthorized identities receive no metrics", async () => {
  const s = new KnowledgeService(f.pool);
  await s.readPage(f.reader, "topic");
  await s.readPage(f.editor, "topic");
  expect(await usageSummary(f.pool, f.reader, 7)).toMatchObject({
    scope: "self",
    total: 1,
    activeUsers: 1,
  });
  await expect(
    usageSummary(f.pool, { ...f.ctx, principalId: "outsider" }, 7),
  ).rejects.toThrow("NOT_FOUND");
  await expect(usageSummary(f.pool, f.ctx, 36500)).rejects.toThrow(
    "VALIDATION_FAILED",
  );
});

test("empty periods contain zero measured requests, not invented model costs", async () => {
  expect(await usageSummary(f.pool, f.ctx, 30)).toMatchObject({
    total: 0,
    failed: 0,
    activeUsers: 0,
    model: { cost: null },
  });
  expect((await usageSummary(f.pool, f.ctx, 30)).daily).toHaveLength(30);
});

test("usage persistence failure rolls back successful business changes rather than reporting a false success", async () => {
  await f.pool.query(
    "ALTER TABLE usage_events ADD CONSTRAINT reject_test_usage CHECK (operation <> 'source.register') NOT VALID",
  );
  try {
    await expect(
      new KnowledgeService(f.pool).registerSource(
        f.editor,
        { ...source, id: "no-metrics" },
        ["editor"],
      ),
    ).rejects.toThrow();
    expect(
      (
        await f.pool.query(
          "SELECT * FROM sources WHERE workspace_id=$1 AND id='no-metrics'",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.pool.query(
      "ALTER TABLE usage_events DROP CONSTRAINT reject_test_usage",
    );
  }
});

test("summary and CSV exports share inclusive microsecond bounds and UTC calendar days", async () => {
  const until = "2025-02-01T00:00:00.123456Z";
  await f.pool.query("CREATE SCHEMA usage_test_clock");
  const reporting = new Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options:
      "-c search_path=usage_test_clock,pg_catalog,public -c timezone=Pacific/Honolulu",
  });
  try {
    await f.pool.query(`
      CREATE FUNCTION usage_test_clock.clock_timestamp() RETURNS timestamptz
      LANGUAGE sql AS $$ SELECT '2025-02-01T00:00:00.123456Z'::timestamptz $$`);
    const events = [
      ["too-early", "2025-01-25T23:59:59.999999Z"],
      ["first", "2025-01-26T00:00:00.000000Z"],
      ["last", until],
      ["too-late", "2025-02-01T00:00:00.123457Z"],
    ];
    for (const [label, at] of events) {
      const args = [f.workspaceId, label, at];
      await f.pool.query(
        "INSERT INTO usage_events(workspace_id,principal_id,operation,succeeded,duration_ms,at) VALUES($1,'reader',$2,true,1,$3)",
        args,
      );
      await f.pool.query(
        "INSERT INTO model_usage_events(workspace_id,principal_id,operation,provider,backend,model,succeeded,latency_ms,at) VALUES($1,'reader','query','openai','unknown',$2,true,1,$3)",
        args,
      );
    }
    const summary = await usageSummary(reporting, f.ctx, 7);
    expect(summary.total).toBe(2);
    expect(summary.model.calls).toBe(2);
    expect(summary.from).toBe("2025-01-26T00:00:00.000Z");
    expect(summary.to).toBe(until);
    for (const csv of [
      await exportUsageCsv(reporting, f.ctx, 7),
      await exportModelUsageCsv(reporting, f.ctx, 7),
    ]) {
      expect(csv).toContain('"first"');
      expect(csv).toContain('"last"');
      expect(csv).not.toContain('"too-early"');
      expect(csv).not.toContain('"too-late"');
    }
  } finally {
    await reporting.end();
    await f.pool.query(
      "DROP FUNCTION IF EXISTS usage_test_clock.clock_timestamp()",
    );
    await f.pool.query("DROP SCHEMA usage_test_clock");
  }
});
