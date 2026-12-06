import { expect, test } from "bun:test";
import { migrate } from "../../database";
import { fixture } from "../../test-support";

test("a database already at 163 installs the missing shared-room fence without rewriting old rooms", async () => {
  const name = new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1);
  if (!/^akh_server_test_[a-f0-9]{32}$/.test(name)) throw Error("OWNED_TEST_DATABASE_REQUIRED");
  const f = await fixture();
  try {
    await f.pool.query("DROP TRIGGER shared_room_write_fence ON workflow_shared_rooms");
    await f.pool.query("DROP FUNCTION require_shared_room_write_fence()");
    await f.pool.query("DELETE FROM schema_migrations WHERE version=162");
    const original = { content: "legacy text", crdtState: "legacy state" };
    await f.pool.query("INSERT INTO workflow_shared_rooms(workspace_id,id,page_id,creator_id,data) VALUES($1,'legacy-room','topic','editor',$2)", [f.workspaceId, original]);
    expect((await f.pool.query("SELECT version FROM schema_migrations WHERE version IN (162,163) ORDER BY version")).rows.map(row => row.version)).toEqual([163]);
    await migrate(f.pool);
    await migrate(f.pool);
    expect((await f.pool.query("SELECT version FROM schema_migrations WHERE version IN (162,163) ORDER BY version")).rows.map(row => row.version)).toEqual([162,163]);
    expect((await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id='legacy-room'", [f.workspaceId])).rows[0].data).toEqual(original);
    await expect(f.pool.query("UPDATE workflow_shared_rooms SET data=jsonb_set(data,'{content}',to_jsonb('stale writer'::text)) WHERE workspace_id=$1 AND id='legacy-room'", [f.workspaceId])).rejects.toThrow("SHARED_ROOM_FENCE_REQUIRED");
    expect((await f.pool.query("SELECT data FROM workflow_shared_rooms WHERE workspace_id=$1 AND id='legacy-room'", [f.workspaceId])).rows[0].data).toEqual(original);
  } finally {
    await f.pool.end();
  }
}, 30000);
