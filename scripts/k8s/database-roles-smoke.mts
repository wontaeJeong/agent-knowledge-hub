import assert from "node:assert/strict";
import { Pool } from "pg";
import { fixture, source, adoptFixture } from "../../server/test-support.ts";
import { KnowledgeService } from "../../server/service.ts";

const data = await fixture(); // Seed only through the migration connection.
const runtime = new Pool({ connectionString: process.env.RUNTIME_TEST_URL });
try {
  const observations = await runtime.query(`
    SELECT privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
    WHERE has_table_privilege(current_user,'operations_recovery_class_observations',privilege)
  `);
  assert.deepEqual(observations.rows, [{ privilege: "SELECT" }]);
  await adoptFixture(data.pool, data.workspaceId);
  for (const sql of [
    "CREATE TABLE role_probe(id int)",
    "ALTER TABLE pages ADD COLUMN role_probe int",
    "DELETE FROM schema_migrations WHERE false",
    "UPDATE operations_backups SET status='complete' WHERE false",
    "SET ROLE knowledge_migrator",
  ]) await assert.rejects(runtime.query(sql), { code: "42501" });
  const service = new KnowledgeService(runtime);
  const proposed = await service.propose(data.editor, [{
    id: "topic", title: "제목", summary: "요약", content: "역할을 분리했다.",
    scope: "team", links: [], sourceIds: [source.id], facts: [], baseVersion: 1,
  }], [source.id]);
  await service.approve(data.ctx, proposed.id, proposed.hash);
  await service.publish(data.ctx, proposed.id, proposed.hash, "dedicated-db-role");
  assert.equal((await service.readPage(data.reader, "topic", 2)).version.content, "역할을 분리했다.");
} finally {
  await runtime.end();
  await data.pool.end();
}
