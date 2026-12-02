import { expect, test } from "bun:test";
import { RuntimeService } from "./knowledge";
import { adoptFixture, fixture, page } from "../test-support";

test("current summaries and pinned reads honor historical input lineage and preserve authorized page boundaries", async () => {
  const f = await fixture();
  const runtime = new RuntimeService(f.pool);
  try {
    await adoptFixture(f.pool, f.workspaceId);
    for (const id of ["a", "b", "c"]) {
      const { versions, ...meta } = page;
      await f.pool.query("INSERT INTO resources VALUES($1,'page',$2)", [
        f.workspaceId,
        id,
      ]);
      await f.pool.query(
        "INSERT INTO resource_readers VALUES($1,'page',$2,'reader')",
        [f.workspaceId, id],
      );
      await f.pool.query(
        "INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",
        [f.workspaceId, id, { ...meta, id }],
      );
      await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3)", [
        f.workspaceId,
        id,
        {
          ...versions[0],
          sourceIds: [],
          content: "본문에만 있는 작업 지침",
          ...(id === "b"
            ? { provenance: { sourceIds: ["source-a"], pageIds: [] } }
            : {}),
        },
      ]);
      await f.pool.query("INSERT INTO versions VALUES($1,$2,2,$3)", [
        f.workspaceId,
        id,
        {
          ...versions[0],
          number: 2,
          sourceIds: [],
          content: "본문에만 있는 현행 지침",
        },
      ]);
    }
    await f.pool.query(
      "INSERT INTO workflow_document_state(workspace_id,page_id,data) VALUES($1,'a',$2)",
      [f.workspaceId, { replacementId: "b" }],
    );
    expect(
      (await runtime.pageSummaries(f.reader)).items.find((p) => p.id === "a")
        ?.replacementId,
    ).toBe("b");
    // The target still has ACLs; an erased source from its earlier version is already fenced.
    await f.pool.query(
      "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,delete_content,approved_by) VALUES($1,'projection-fence','source','source-a',true,'reviewer')",
      [f.workspaceId],
    );
    expect(
      (await runtime.pageSummaries(f.reader)).items.find((p) => p.id === "a")
        ?.replacementId,
    ).toBeNull();
    const pre = await runtime.pageSummaries(f.reader, "", 1, "현행");
    expect(pre.items).toHaveLength(1);
    expect(pre.items[0]).not.toHaveProperty("content");
    expect(pre.next).toBe("a");
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reader'",
      [f.workspaceId],
    );
    const post = await runtime.pageSummaries(f.reader, pre.next!, 1, "현행");
    expect(post.items.map((p) => p.id)).toEqual(["c"]);
    expect(post.next).toBeNull();
    await expect(runtime.core.readPage(f.reader, "b", 1)).rejects.toThrow(
      "NOT_FOUND",
    );
    await expect(runtime.core.readPage(f.reader, "b")).rejects.toThrow(
      "NOT_FOUND",
    );
    expect(
      (await runtime.core.readPage(f.reader, "c", 1)).version.content,
    ).toBe("본문에만 있는 작업 지침");
  } finally {
    await f.pool.end();
  }
});

test("ongoing readers share the workspace barrier and mutations wait for its release", async () => {
  const f = await fixture();
  const runtime = new RuntimeService(f.pool),
    holder = await f.pool.connect(),
    writer = await f.pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM workspaces WHERE id=$1 FOR SHARE", [
      f.workspaceId,
    ]);
    expect((await runtime.pageSummaries(f.reader)).items[0].id).toBe("topic");
    expect((await runtime.core.readPage(f.reader, "topic", 1)).id).toBe(
      "topic",
    );
    await expect(
      writer.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE NOWAIT", [
        f.workspaceId,
      ]),
    ).rejects.toMatchObject({ code: "55P03" });
    await holder.query("COMMIT");
    expect(
      (
        await writer.query(
          "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE NOWAIT",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    writer.release();
    await f.pool.end();
  }
});
