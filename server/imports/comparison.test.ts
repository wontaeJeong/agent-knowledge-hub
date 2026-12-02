import { afterAll, test, expect } from "bun:test";
import { Pool } from "pg";
import { readFile } from "node:fs/promises";
import { compareImport } from "./comparison";
import type { ParsedImport, ImportRecord } from "../../src/domain/imports";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
afterAll(() => pool.end());
function input(i: number): ImportRecord {
  return {
    id: "r-" + i,
    externalId: "m" + i,
    conversationId: "team",
    author: "A",
    text: "기록 " + i,
    occurredRaw: "",
    occurredAt: null,
    threadId: null,
    event: "message",
    identityVerified: false,
    sourceKey: "s" + i,
    contentHash: "h" + i,
    anchor: {
      fileId: "f",
      fileName: "week.json",
      entry: "week.json",
      sha256: "previous-file",
      location: "/" + i,
    },
  };
}

test("upgrade keeps completed legacy evidence, accommodates old writers, and compares the 20,000 record limit", async () => {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("CREATE SCHEMA weekly_comparison_upgrade");
    await db.query("SET LOCAL search_path TO weekly_comparison_upgrade,public");
    await db.query("SET LOCAL statement_timeout='15s'");
    await db.query(
      "CREATE TABLE imports(workspace_id text,id text,principal_id text,revision integer,selection jsonb,parsed jsonb,status text)",
    );
    await db.query(
      "CREATE TABLE import_runs(workspace_id text,id text,principal_id text,import_id text,input_revision integer,mode text,status text,result jsonb,created_at timestamptz DEFAULT now())",
    );
    const records = Array.from({ length: 20_000 }, (_, i) => input(i));
    await db.query(
      "INSERT INTO imports VALUES('space','old','owner',1,$1,$2,'ready')",
      [{ namespace: "channel" }, { records }],
    );
    await db.query(
      "INSERT INTO import_runs VALUES('space','run','owner','old',1,'model','review_ready','{}'),('space','unevaluated','owner','old',1,'preflight','parsed',NULL),('space','structure','owner','old',1,'offline','no_changes','{}')",
    );
    await db.query(
      await readFile(
        new URL("../migrations/153-import-comparison.sql", import.meta.url),
        "utf8",
      ),
    );
    expect(
      (
        await db.query(
          "SELECT id FROM import_runs WHERE processed_inputs IS NOT NULL",
        )
      ).rows,
    ).toEqual([{ id: "run" }]);
    const parsed: ParsedImport = {
      records,
      warnings: [],
      formats: ["json"],
      counts: {
        total: records.length,
        selected: records.length,
        excluded: 0,
        duplicates: 0,
        deleted: 0,
      },
    };
    const page = await compareImport(
      db,
      { workspaceId: "space", principalId: "owner" },
      "next",
      "channel",
      parsed,
      19950,
    );
    expect(page.comparisonCounts).toEqual({
      new: 0,
      modified: 0,
      suspected: 0,
      processed: 20_000,
    });
    expect(page.records).toHaveLength(50);
    await db.query(
      "INSERT INTO import_runs(workspace_id,id,principal_id,import_id,input_revision,mode,status) VALUES('space','later','owner','old',1,'model','running')",
    );
    await db.query(
      "UPDATE import_runs SET result='{}',status='review_ready' WHERE id='later'",
    );
    expect(
      (
        await db.query(
          "SELECT processed_at IS NOT NULL AS completed FROM import_runs WHERE id='later'",
        )
      ).rows[0].completed,
    ).toBe(true);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}, 60000);
