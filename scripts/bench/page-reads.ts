// Run only with a disposable local PostgreSQL TEST_DATABASE_URL. Each run owns one fixture workspace.
import { performance } from "node:perf_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool } from "pg";
import { fixture, adoptFixture, page } from "../../server/test-support";
import { RuntimeService } from "../../server/runtime/knowledge";
import { transaction } from "../../server/database";

const legacy = process.argv.includes("--baseline");
const target = new URL(process.env.TEST_DATABASE_URL ?? "");
if (
  !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) ||
  !target.pathname.includes("test")
)
  throw Error("A disposable loopback test database is required");
const f = await fixture();
const monitor = new Pool({
  connectionString: process.env.TEST_DATABASE_URL,
  max: 1,
});
const runtime = new RuntimeService(f.pool);
const storage = new AsyncLocalStorage<{ sql: number }>();
const original = Client.prototype.query;
const results = new Map<string, { ms: number; bytes: number; sql: number }[]>();
try {
  await adoptFixture(f.pool, f.workspaceId);
  const { versions, ...meta } = page;
  await f.pool.query(
    "INSERT INTO resources SELECT $1,'page','guide-'||lpad(n::text,3,'0') FROM generate_series(1,48)n",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO resource_readers SELECT $1,'page','guide-'||lpad(n::text,3,'0'),principal_id FROM generate_series(1,48)n CROSS JOIN memberships WHERE workspace_id=$1 AND (principal_id!='reader' OR n%4<>0)",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) SELECT $1,id,$2::jsonb||jsonb_build_object('id',id,'title',id,'links',CASE WHEN id='guide-002' THEN jsonb_build_array('guide-001') ELSE '[]'::jsonb END) FROM resources WHERE workspace_id=$1 AND id LIKE 'guide-%'",
    [f.workspaceId, meta],
  );
  await f.pool.query(
    "INSERT INTO versions SELECT $1,id,n,$2::jsonb||jsonb_build_object('id',id||'-v'||n,'number',n,'content',repeat('k',4096)) FROM pages CROSS JOIN generate_series(1,5)n WHERE workspace_id=$1 AND id LIKE 'guide-%'",
    [f.workspaceId, versions[0]],
  );
  await f.pool.query("SELECT id FROM workspaces WHERE id=$1", [f.workspaceId]);
  const pids = new Set<number>();
  f.pool.on("acquire", (c) =>
    pids.add((c as unknown as { processID: number }).processID),
  );
  Client.prototype.query = function (...args) {
    const rec = storage.getStore();
    if (rec) rec.sql++;
    return Reflect.apply(original, this, args);
  } as typeof original;
  let reading = false,
    lockedSamples = 0,
    samples = 0,
    peakHeap = 0;
  const timer = setInterval(async () => {
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    if (reading || !pids.size) return;
    reading = true;
    try {
      const row = (
        await monitor.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event_type='Lock'",
          [[...pids]],
        )
      ).rows[0];
      if (row.n) lockedSamples++;
      samples++;
    } finally {
      reading = false;
    }
  }, 5);
  async function measure(name: string, op: () => Promise<unknown>) {
    const rec = { sql: 0 },
      start = performance.now();
    const result = await storage.run(rec, op);
    const values = results.get(name) ?? [];
    values.push({
      ms: performance.now() - start,
      bytes: Buffer.byteLength(JSON.stringify(result)),
      sql: rec.sql,
    });
    results.set(name, values);
  }
  try {
    for (let round = 0; round < 20; round++) {
      await Promise.all([
        measure("list", async () =>
          legacy
            ? { items: await runtime.pages(f.reader) }
            : runtime.pageSummaries(f.reader),
        ),
        measure("current", () => runtime.core.readPage(f.reader, "guide-002")),
        measure("pinned", () =>
          runtime.core.readPage(f.reader, "guide-002", 2),
        ),
        measure("write", () =>
          transaction(f.pool, f.workspaceId, async (db) => {
            await db.query(
              "UPDATE pages SET data=jsonb_set(data,'{reused}',to_jsonb((data->>'reused')::int+1)) WHERE workspace_id=$1 AND id='guide-047'",
              [f.workspaceId],
            );
            return true;
          }),
        ),
      ]);
    }
  } finally {
    clearInterval(timer);
  }
  const p95 = (numbers: number[]) =>
    numbers.toSorted((a, b) => a - b)[Math.ceil(numbers.length * 0.95) - 1];
  console.log(
    JSON.stringify(
      {
        mode: legacy ? "baseline" : "scoped",
        rounds: 20,
        heapPeakMiB: +(peakHeap / 1048576).toFixed(1),
        lockedSamples,
        samples,
        paths: Object.fromEntries(
          [...results].map(([name, values]) => [
            name,
            {
              p95Ms: +p95(values.map((v) => v.ms)).toFixed(1),
              p95Sql: p95(values.map((v) => v.sql)),
              bytes: values[0].bytes,
            },
          ]),
        ),
      },
      null,
      2,
    ),
  );
} finally {
  Client.prototype.query = original;
  await monitor.end();
  await f.pool.end();
}
