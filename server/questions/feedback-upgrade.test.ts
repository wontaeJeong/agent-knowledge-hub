import { expect, test } from "bun:test";
import { fixture } from "../test-support";
import { assertSchemaCurrent, migrate } from "../database";

test("existing feedback work survives the additive migration and released inserts keep their routing status", async () => {
  const f = await fixture();
  try {
    await f.pool
      .query(`DROP TRIGGER question_feedback_on_publication ON publications;
      DROP FUNCTION notify_feedback_publication();
      ALTER TABLE question_feedback_work DROP COLUMN assignee_id,DROP COLUMN batch_id,DROP COLUMN reason;
      DELETE FROM schema_migrations WHERE version=150`);
    await f.pool.query(
      "INSERT INTO question_feedback(workspace_id,id,principal_id,nonce,request_hash,answer_id,answer_version,category,reason,evidence,input_envelope) VALUES($1,'f','reader','n','h','a',1,'incorrect','r','{}','{}')",
      [f.workspaceId],
    );
    const insert = (version: number) =>
      f.pool.query(
        "INSERT INTO question_feedback_work(workspace_id,feedback_id,page_id,page_version,recipient_ids,status,evidence_keys) VALUES($1,'f','topic',$2,'{}','pending-unassigned','{}')",
        [f.workspaceId, version],
      );
    await insert(1);
    await migrate(f.pool);
    await insert(2);
    await migrate(f.pool);
    await assertSchemaCurrent(f.pool);
    const result = await f.pool.query(
      "SELECT status,assignee_id,batch_id,reason FROM question_feedback_work WHERE workspace_id=$1 ORDER BY page_version",
      [f.workspaceId],
    );
    const old = {
      status: "pending-unassigned",
      assignee_id: null,
      batch_id: null,
      reason: null,
    };
    expect(result.rows).toEqual([old, old]);
  } finally {
    await f.pool.end();
  }
});
