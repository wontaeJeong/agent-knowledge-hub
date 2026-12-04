import { beforeEach, afterEach, expect, test } from "bun:test";
import { fixture, page, source, adoptFixture } from "../test-support";
import { membership } from "../repository";
import { RuntimeService } from "../runtime/knowledge";
import { WorkflowService } from "./service";
import { handleWorkflowRoute } from "./http";
let f: Awaited<ReturnType<typeof fixture>>, service: WorkflowService;
beforeEach(async () => {
  f = await fixture();
  service = new WorkflowService(
    f.pool,
    new RuntimeService(f.pool),
    async (db, ctx, action) => {
      const role = await membership(db, ctx);
      if (["knowledge.read", "comment.write", "draft.write"].includes(action))
        return;
      if (
        role === "reader" ||
        (["lifecycle.manage", "knowledge.protect", "triage.manage"].includes(
          action,
        ) &&
          role !== "reviewer")
      )
        throw Error("FORBIDDEN");
    },
  );
});
afterEach(async () => {
  await f?.pool.end();
});

test("private drafts use revision CAS and never expose another author's text", async () => {
  const created = await service.saveDraft(f.editor, {
    id: "draft-one",
    expectedRevision: 0,
    title: "개인 작업",
    content: "비공유 초안",
    pageId: "topic",
    baseVersion: 1,
  });
  expect(created.revision).toBe(1);
  expect((await service.drafts(f.ctx)).items).toHaveLength(0);
  await expect(
    service.saveDraft(f.editor, {
      id: "draft-one",
      expectedRevision: 0,
      title: "충돌",
      content: "덮어쓰기",
      pageId: "topic",
      baseVersion: 1,
    }),
  ).rejects.toThrow("STALE_VERSION");
  expect((await service.drafts(f.editor)).items[0].content).toBe("비공유 초안");
});
test("manual editing produces a reviewed proposal and leaves the published version untouched", async () => {
  const proposal = await service.proposeEdit(f.editor, "topic", {
    baseVersion: 1,
    content: "사람이 수정한 본문",
    reason: "업무 절차 정정",
  });
  expect(proposal.id).toBeTruthy();
  expect(
    (await service.runtime.core.readPage(f.ctx, "topic")).version.content,
  ).toBe(page.versions[0].content);
  await expect(
    service.proposeEdit(f.reader, "topic", {
      baseVersion: 1,
      content: "변경",
      reason: "독자 우회",
    }),
  ).rejects.toThrow("FORBIDDEN");
  await expect(
    service.proposeEdit(f.editor, "topic", {
      baseVersion: 9,
      content: "변경",
      reason: "충돌",
    }),
  ).rejects.toThrow("STALE_VERSION");
});
test("comments are version anchored, revision checked and notifications obey current source permission", async () => {
  await service.subscribe(f.ctx, "topic", true);
  const comment = await service.addComment(f.editor, "topic", {
    content: "내용 확인 부탁합니다.",
    version: 1,
    anchor: "기존 내용",
    mentions: ["reviewer"],
  });
  expect((await service.notifications(f.ctx)).items).toHaveLength(1);
  await expect(
    service.editComment(f.ctx, comment.id, 1, "남의 댓글 변경"),
  ).rejects.toThrow("FORBIDDEN");
  await service.editComment(f.editor, comment.id, 1, "추가 근거를 확인하세요.");
  await expect(
    service.editComment(f.editor, comment.id, 1, "오래된 수정"),
  ).rejects.toThrow("STALE_VERSION");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",
    [f.workspaceId],
  );
  expect((await service.notifications(f.ctx)).items).toHaveLength(0);
  await expect(service.comments(f.ctx, "topic")).rejects.toThrow("NOT_FOUND");
});
test("page hierarchy refuses cycles and trash/restore preserve ACL rather than copying historical readers", async () => {
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 0,
    state: "trash",
    reason: "정리",
  });
  await expect(service.comments(f.editor, "topic")).rejects.toThrow(
    "NOT_FOUND",
  );
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND principal_id='reader'",
    [f.workspaceId],
  );
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 1,
    state: "active",
    reason: "복구",
  });
  await expect(service.comments(f.reader, "topic")).rejects.toThrow(
    "NOT_FOUND",
  );
  await expect(
    service.setDocumentState(f.ctx, "topic", {
      expectedRevision: 2,
      parentId: "topic",
      reason: "순환",
    }),
  ).rejects.toThrow("VALIDATION_FAILED");
});
test("source correction creates another immutable source and withdrawal never overwrites original evidence", async () => {
  const correction = await service.correctSource(f.editor, source.id, {
    id: "source-corrected",
    content: "정정된 별도 원본",
    reason: "잘못된 환경 정정",
  });
  expect(correction.id).toBe("source-corrected");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, source.id],
      )
    ).rows[0].data.content,
  ).toBe(source.content);
  await service.withdrawSource(f.ctx, source.id, "원본 철회");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM sources WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, source.id],
      )
    ).rows[0].data.content,
  ).toBe(source.content);
  await expect(
    service.proposeEdit(f.editor, "topic", {
      baseVersion: 1,
      content: "우회",
      reason: "철회 원본",
    }),
  ).rejects.toThrow("NOT_FOUND");
});
test("document detail never returns inaccessible historical version bodies", async () => {
  await f.pool.query(
    "INSERT INTO resources VALUES($1,'source','historical-private')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'source','historical-private','editor')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) VALUES($1,'historical-private',$2)",
    [
      f.workspaceId,
      { ...source, id: "historical-private", content: "과거 제한 본문" },
    ],
  );
  await f.pool.query(
    "UPDATE versions SET data=jsonb_set(data,'{sourceIds}','[\"historical-private\"]') WHERE workspace_id=$1 AND page_id='topic'",
    [f.workspaceId],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'topic',2,$2)", [
    f.workspaceId,
    { ...page.versions[0], number: 2, content: "현재 허용 본문" },
  ]);
  await expect(service.document(f.reader, "topic")).rejects.toThrow(
    "NOT_FOUND",
  );
});
test("management trash listing retains restorable metadata but never bypasses revoked source access", async () => {
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 0,
    state: "trash",
    reason: "정리",
  });
  expect((await service.trash(f.ctx)).items.map((x) => x.id)).toEqual([
    "topic",
  ]);
  await expect(service.trash(f.reader)).rejects.toThrow("FORBIDDEN");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",
    [f.workspaceId],
  );
  expect((await service.trash(f.ctx)).items).toEqual([]);
  await expect(
    service.setDocumentState(f.ctx, "topic", {
      expectedRevision: 1,
      state: "active",
      reason: "철회 이후 복구",
    }),
  ).rejects.toThrow("NOT_FOUND");
});
test("trash restoration checks historical input lineage as well as the latest version", async () => {
  await f.pool.query("INSERT INTO versions VALUES($1,'topic',2,$2)", [
    f.workspaceId,
    { ...page.versions[0], number: 2, sourceIds: [] },
  ]);
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 0,
    state: "trash",
    reason: "정리",
  });
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",
    [f.workspaceId],
  );
  expect((await service.trash(f.ctx)).items).toEqual([]);
  await expect(
    service.setDocumentState(f.ctx, "topic", {
      expectedRevision: 1,
      state: "active",
      reason: "과거 계보 제한",
    }),
  ).rejects.toThrow("NOT_FOUND");
});
test("protected edits and mixed lifecycle metadata never bypass protection authorization", async () => {
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 0,
    protected: true,
    reason: "수동 보호",
  });
  await expect(
    service.proposeEdit(f.editor, "topic", {
      baseVersion: 1,
      content: "보호 우회",
      reason: "편집",
    }),
  ).rejects.toThrow();
  const weakLifecycle = new WorkflowService(
    f.pool,
    service.runtime,
    async (_db, _ctx, action) => {
      if (action === "knowledge.protect") throw Error("FORBIDDEN");
    },
  );
  await expect(
    weakLifecycle.setDocumentState(f.editor, "topic", {
      expectedRevision: 1,
      state: "archived",
      protected: false,
      reason: "혼합 우회",
    }),
  ).rejects.toThrow("FORBIDDEN");
});
test("workflow route validates private CAS submit and withdrawal without publishing live content", async () => {
  let response: unknown;
  const call = async (method: string, path: string, body: unknown = {}) => {
    const handled = await handleWorkflowRoute(
      {
        method,
        path: "/api/v1/workflows" + path,
        body,
        ctx: f.editor,
        send: (_status, data) => {
          response = data;
        },
      },
      service,
    );
    expect(handled).toBe(true);
    return response;
  };
  await call("POST", "/drafts", {
    id: "route-draft",
    expectedRevision: 0,
    title: "본문 수정",
    content: "수정 제안",
    pageId: "topic",
    baseVersion: 1,
  });
  const proposal = (await call("POST", "/drafts/route-draft/submit", {
    expectedRevision: 1,
    reason: "정정 요청",
  })) as { id: string; hash: string };
  await call("POST", `/changesets/${proposal.id}/withdraw`, {
    hash: proposal.hash,
    reason: "추가 확인 필요",
  });
  expect(
    (await service.runtime.core.readPage(f.ctx, "topic")).version.content,
  ).toBe("기존 내용");
  expect(
    (
      await f.pool.query(
        "SELECT data FROM batches WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, proposal.id],
      )
    ).rows[0].data.status,
  ).toBe("rejected");
  await call("POST", "/drafts/route-draft/delete", { expectedRevision: 1 });
  expect(await call("GET", "/drafts")).toEqual({ items: [] });
  await expect(
    call("POST", "/drafts", {
      id: "bad",
      expectedRevision: 0,
      title: "제목",
      content: "본문",
      principalId: "reviewer",
    }),
  ).rejects.toThrow();
});
test("comment edit, resolve and tombstone deletion retain anchors without leaking deleted content", async () => {
  const c = await service.addComment(f.editor, "topic", {
    content: "첫 댓글",
    version: 1,
    anchor: "기존",
    mentions: [],
  });
  await service.editComment(f.editor, c.id, 1, "수정 댓글");
  await service.resolveComment(f.ctx, c.id, true);
  expect((await service.comments(f.reader, "topic")).items[0]).toMatchObject({
    content: "수정 댓글",
    version: 1,
    anchor: "기존",
    resolved: true,
    revision: 3,
  });
  await service.deleteComment(f.editor, c.id, 3);
  expect((await service.comments(f.reader, "topic")).items[0]).toMatchObject({
    content: "[삭제된 댓글]",
    deleted: true,
    revision: 4,
  });
});
test("templates, favorites, recents and notification acknowledgement obey current page access", async () => {
  await service.saveTemplate(f.editor, {
    id: "template-one",
    expectedRevision: 0,
    title: "업무 템플릿",
    content: "형식",
    originPageId: "topic",
  });
  expect((await service.templates(f.editor)).items).toHaveLength(1);
  expect((await service.templates(f.reader)).items).toHaveLength(0);
  await service.favorite(f.editor, "topic", true);
  await service.document(f.editor, "topic");
  expect((await service.activity(f.editor, "favorite")).items[0].id).toBe(
    "topic",
  );
  expect((await service.activity(f.editor, "recent")).items[0].version).toBe(1);
  await service.subscribe(f.editor, "topic", true);
  await service.addComment(f.ctx, "topic", {
    content: "확인 요청",
    version: 1,
    mentions: [],
  });
  const notification = (await service.notifications(f.editor)).items[0];
  await expect(
    service.readNotification(f.reader, notification.id),
  ).rejects.toThrow("NOT_FOUND");
  await service.readNotification(f.editor, notification.id);
  expect((await service.notifications(f.editor)).items[0].read_at).toBeTruthy();
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND principal_id='editor'",
    [f.workspaceId],
  );
  expect((await service.templates(f.editor)).items).toEqual([]);
  expect((await service.activity(f.editor, "favorite")).items).toEqual([]);
  expect((await service.activity(f.editor, "recent")).items).toEqual([]);
  expect((await service.notifications(f.editor)).items).toEqual([]);
});
test("notification preferences validate timezone and reject stale independent updates", async () => {
  expect(await service.preferences(f.editor)).toMatchObject({
    revision: 0,
    timezone: "UTC",
  });
  const input = {
    expectedRevision: 0,
    mentions: false,
    subscriptions: true,
    dailyDigest: true,
    weeklyDigest: false,
    timezone: "Asia/Seoul",
  };
  expect(await service.preferences(f.editor, input)).toMatchObject({
    revision: 1,
    mentions: false,
  });
  await expect(service.preferences(f.editor, input)).rejects.toThrow(
    "STALE_VERSION",
  );
  await expect(
    service.preferences(f.editor, {
      ...input,
      expectedRevision: 1,
      timezone: "Not/A_Zone",
    }),
  ).rejects.toThrow("VALIDATION_FAILED");
});
test("disabled mention and subscription notifications do not enqueue unwanted notices", async () => {
  await service.preferences(f.ctx, {
    expectedRevision: 0,
    mentions: false,
    subscriptions: false,
    dailyDigest: false,
    weeklyDigest: false,
    timezone: "UTC",
  });
  await service.subscribe(f.ctx, "topic", true);
  await service.addComment(f.editor, "topic", {
    content: "알림 설정 확인",
    version: 1,
    mentions: ["reviewer"],
  });
  expect((await service.notifications(f.ctx)).items).toEqual([]);
});
test("access requests acknowledge unknown resources identically and never grant permissions", async () => {
  expect(
    await service.requestAccess(f.reader, "unknown-page", "업무에 필요"),
  ).toEqual({ accepted: true });
  expect(
    await service.requestAccess(f.reader, "unknown-page", "업무에 필요"),
  ).toEqual({ accepted: true });
  const requests = await f.pool.query(
    "SELECT id FROM workflow_access_requests WHERE workspace_id=$1",
    [f.workspaceId],
  );
  expect(requests.rowCount).toBe(1);
  await expect(
    service.requestAccess(
      { ...f.reader, principalId: "outsider" },
      "topic",
      "요청",
    ),
  ).rejects.toThrow("NOT_FOUND");
});
test("submitting a draft retains every explicitly attached source in publication audience checks", async () => {
  await service.runtime.core.registerSource(
    f.editor,
    { ...source, id: "private-extra" },
    ["editor"],
  );
  await service.saveDraft(f.editor, {
    id: "derived-draft",
    expectedRevision: 0,
    title: "추가 원본 기반",
    content: "제한 원본으로 작성",
    pageId: "topic",
    baseVersion: 1,
    sourceIds: ["private-extra"],
  });
  await expect(
    service.submitDraft(f.editor, "derived-draft", 1, "추가 근거"),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
});
test("template-derived drafts retain page restrictions and fixed dependency versions", async () => {
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND principal_id!='editor'",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO resources VALUES($1,'page','public-target')",
    [f.workspaceId],
  );
  for (const who of ["editor", "reviewer", "reader"])
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'page','public-target',$2)",
      [f.workspaceId, who],
    );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'public-target',$2)",
    [f.workspaceId, { ...page, id: "public-target", versions: undefined }],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'public-target',1,$2)", [
    f.workspaceId,
    page.versions[0],
  ]);
  const template = await service.saveTemplate(f.editor, {
    id: "derived-template",
    expectedRevision: 0,
    title: "제한 형식",
    content: "제한 문서 유래 내용",
    originPageId: "topic",
  });
  expect(template).toMatchObject({ originVersion: 1 });
  await service.saveDraft(f.editor, {
    id: "template-draft",
    expectedRevision: 0,
    title: "대상",
    content: template.content,
    pageId: "public-target",
    baseVersion: 1,
    dependencyVersions: { topic: 1 },
  });
  await expect(
    service.submitDraft(f.editor, "template-draft", 1, "형식 적용"),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
});
test("a draft changed after selection cannot be submitted under the old revision", async () => {
  await service.saveDraft(f.editor, {
    id: "racing-draft",
    expectedRevision: 0,
    title: "선택한 초안",
    content: "선택 본문",
    pageId: "topic",
    baseVersion: 1,
  });
  let checks = 0;
  const racing = new WorkflowService(
    f.pool,
    service.runtime,
    async (db, ctx, action, resource) => {
      await service.authorize(db, ctx, action, resource);
      if (action === "changeset.propose" && ++checks === 2)
        await db.query(
          "UPDATE workflow_drafts SET revision=revision+1,data=jsonb_set(data,'{content}','\"다른 기기의 수정\"') WHERE workspace_id=$1 AND id='racing-draft'",
          [f.workspaceId],
        );
    },
  );
  await expect(
    racing.submitDraft(f.editor, "racing-draft", 1, "선택한 수정 제출"),
  ).rejects.toThrow("STALE_VERSION");
  expect(
    (
      await f.pool.query(
        "SELECT count(*)::int AS n FROM batches WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows[0].n,
  ).toBe(0);
});
test("source correction rechecks the original audience inside registration and rolls back on narrowing", async () => {
  let checks = 0;
  const racing = new WorkflowService(
    f.pool,
    service.runtime,
    async (db, ctx, action, resource) => {
      await service.authorize(db, ctx, action, resource);
      if (
        action === "source.create" &&
        resource?.id === source.id &&
        ++checks === 2
      )
        await db.query(
          "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id=$2 AND principal_id='reviewer'",
          [f.workspaceId, source.id],
        );
    },
  );
  await expect(
    racing.correctSource(f.editor, source.id, {
      id: "racing-correction",
      content: "정정된 원본",
      reason: "권한 경쟁",
    }),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
  expect(
    (
      await f.pool.query(
        "SELECT id FROM sources WHERE workspace_id=$1 AND id='racing-correction'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([]);
});
test("a corrected source never inherits verification of the changed original content", async () => {
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{verification}','\"실행 증거 첨부\"') WHERE workspace_id=$1 AND id=$2",
    [f.workspaceId, source.id],
  );
  expect(
    await service.correctSource(f.editor, source.id, {
      id: "unverified-correction",
      content: "새 환경으로 정정",
      reason: "조건 변경",
    }),
  ).toMatchObject({ verification: "미검증" });
});
test("detaching a child from a restricted parent never resurrects previously excluded readers", async () => {
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic' AND principal_id='reader'",
    [f.workspaceId],
  );
  await f.pool.query("INSERT INTO resources VALUES($1,'page','child-page')", [
    f.workspaceId,
  ]);
  for (const who of ["editor", "reviewer", "reader"])
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'page','child-page',$2)",
      [f.workspaceId, who],
    );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'child-page',$2)",
    [f.workspaceId, { ...page, id: "child-page", versions: undefined }],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'child-page',1,$2)", [
    f.workspaceId,
    page.versions[0],
  ]);
  await service.setDocumentState(f.ctx, "child-page", {
    expectedRevision: 0,
    parentId: "topic",
    reason: "제한된 상위 문서로 이동",
  });
  await expect(service.document(f.reader, "child-page")).rejects.toThrow(
    "NOT_FOUND",
  );
  await service.setDocumentState(f.ctx, "child-page", {
    expectedRevision: 1,
    parentId: null,
    reason: "최상위로 이동",
  });
  await expect(service.document(f.reader, "child-page")).rejects.toThrow(
    "NOT_FOUND",
  );
});
test("mentions do not treat retained raw ACL rows as an active space grant", async () => {
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "UPDATE access_grants SET revoked=true WHERE workspace_id=$1 AND principal_id='reader'",
    [f.workspaceId],
  );
  const comment = await service.addComment(f.editor, "topic", {
    content: "현재 참여자만 알림",
    version: 1,
    mentions: ["reader"],
  });
  expect(comment.mentions).toEqual([]);
  expect(
    (
      await f.pool.query(
        "SELECT id FROM workflow_notifications WHERE workspace_id=$1 AND principal_id='reader'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([]);
});

test("trash records explicit grace and restoring a conflicting sibling requires choosing a free parent", async () => {
  await f.pool.query("INSERT INTO content_retention_policies(workspace_id,revision,policy,approved_by) VALUES($1,1,$2,'reviewer')",[f.workspaceId,{enabled:true,drafts:null,publishedVersions:null,sourceVersions:null,runtimeResults:null,trashGraceDays:7}]);
  const trashed=await service.setDocumentState(f.ctx,'topic',{expectedRevision:0,state:'trash',reason:'정리'});
  expect(typeof trashed.trashedAt).toBe('string');
  expect(Date.parse(String(trashed.purgeAfter))-Date.parse(String(trashed.trashedAt))).toBe(7*86400000);
  await f.pool.query("INSERT INTO resources(workspace_id,kind,id) VALUES($1,'page','sibling'),($1,'page','folder')",[f.workspaceId]);
  for(const principal of ['reviewer','editor','reader']) await f.pool.query("INSERT INTO resource_readers(workspace_id,kind,resource_id,principal_id) VALUES($1,'page','sibling',$2),($1,'page','folder',$2)",[f.workspaceId,principal]);
  for (const [id,title] of [['sibling',page.title],['folder','대상 폴더']]) {
    await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",[f.workspaceId,id,{...page,id,title}]);
    await f.pool.query("INSERT INTO versions(workspace_id,page_id,number,data) VALUES($1,$2,1,$3)",[f.workspaceId,id,page.versions[0]]);
  }
  await expect(service.setDocumentState(f.ctx,'topic',{expectedRevision:1,state:'active',reason:'복구'})).rejects.toThrow('RESTORE_PATH_CONFLICT');
  const restored=await service.setDocumentState(f.ctx,'topic',{expectedRevision:1,state:'active',restoreParentId:'folder',reason:'복구 위치 선택'});
  expect(restored).toMatchObject({id:'topic',state:'active',parentId:'folder',trashedAt:null,purgeAfter:null});
  expect((await f.pool.query("SELECT number FROM versions WHERE workspace_id=$1 AND page_id='topic'",[f.workspaceId])).rows).toEqual([{number:1}]);
});

test("trash recovery resolves a sibling conflict by explicitly choosing a new title", async () => {
  await service.setDocumentState(f.ctx,'topic',{expectedRevision:0,state:'trash',reason:'정리'});
  await f.pool.query("INSERT INTO resources(workspace_id,kind,id) VALUES($1,'page','duplicate')",[f.workspaceId]);
  for(const principal of ['reviewer','editor','reader']) await f.pool.query("INSERT INTO resource_readers(workspace_id,kind,resource_id,principal_id) VALUES($1,'page','duplicate',$2)",[f.workspaceId,principal]);
  await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,'duplicate',$2)",[f.workspaceId,{...page,id:'duplicate'}]);
  await f.pool.query("INSERT INTO versions(workspace_id,page_id,number,data) VALUES($1,'duplicate',1,$2)",[f.workspaceId,page.versions[0]]);
  const restored=await service.setDocumentState(f.ctx,'topic',{expectedRevision:1,state:'active',restoreTitle:'새 문서 제목',reason:'충돌 해결'});
  expect(restored.id).toBe('topic');
  expect((await f.pool.query("SELECT data->>'title' AS title FROM pages WHERE workspace_id=$1 AND id='topic'",[f.workspaceId])).rows[0].title).toBe('새 문서 제목');
  expect((await f.pool.query("SELECT number,data FROM versions WHERE workspace_id=$1 AND page_id='topic'",[f.workspaceId])).rows[0].data.content).toBe(page.versions[0].content);
});

test("trash with no configured grace has no invented deadline and restore requires destination authority", async () => {
  const trashed=await service.setDocumentState(f.ctx,'topic',{expectedRevision:0,state:'trash',reason:'정리'});
  expect(trashed.trashedAt).toBeTruthy(); expect(trashed.purgeAfter).toBeNull();
  await f.pool.query("INSERT INTO resources(workspace_id,kind,id) VALUES($1,'page','target')",[f.workspaceId]);
  for(const principal of ['reviewer','editor','reader']) await f.pool.query("INSERT INTO resource_readers(workspace_id,kind,resource_id,principal_id) VALUES($1,'page','target',$2)",[f.workspaceId,principal]);
  await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,'target',$2)",[f.workspaceId,{...page,id:'target',title:'대상'}]);
  await f.pool.query("INSERT INTO versions(workspace_id,page_id,number,data) VALUES($1,'target',1,$2)",[f.workspaceId,page.versions[0]]);
  const restricted=new WorkflowService(f.pool,new RuntimeService(f.pool),async (_db,_ctx,action,resource)=>{if(action==='knowledge.protect' && resource?.id==='target') throw Error('FORBIDDEN');});
  await expect(restricted.setDocumentState(f.ctx,'topic',{expectedRevision:1,state:'active',restoreParentId:'target',reason:'복구'})).rejects.toThrow('FORBIDDEN');
  expect((await f.pool.query("SELECT state,parent_id FROM workflow_document_state WHERE workspace_id=$1 AND page_id='topic'",[f.workspaceId])).rows[0]).toEqual({state:'trash',parent_id:null});
});


test("navigation and completion are bounded, versioned and recheck source ACL on every read", async () => {
  for (let i = 0; i < 24; i++) {
    const id = `related-${String(i).padStart(2, "0")}`;
    await f.pool.query("INSERT INTO resources VALUES($1,'page',$2)", [
      f.workspaceId,
      id,
    ]);
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'page',$2,'editor')",
      [f.workspaceId, id],
    );
    await f.pool.query(
      "INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",
      [
        f.workspaceId,
        id,
        { ...page, id, title: `연관 ${i}`, links: ["topic"] },
      ],
    );
    await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3)", [
      f.workspaceId,
      id,
      page.versions[0],
    ]);
  }
  const navigation = await service.navigation(f.editor, "topic");
  expect(navigation.version).toBe(1);
  expect(navigation.backlinks).toHaveLength(20);
  expect(navigation.truncated.backlinks).toBe(true);
  expect(navigation.backlinks[0]).toMatchObject({
    id: "related-00",
    title: "연관 0",
  });
  expect((await service.linkSearch(f.reader, { query: "연관" })).items).toEqual(
    [],
  );
  expect(
    (await service.linkSearch(f.editor, { query: "연관" })).items,
  ).toHaveLength(20);
  await expect(
    service.linkSearch(f.editor, { query: "x".repeat(201) }),
  ).rejects.toThrow();
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='related-00' AND principal_id='editor'",
    [f.workspaceId],
  );
  expect(
    (await service.navigation(f.editor, "topic")).backlinks.some(
      (p) => p.id === "related-00",
    ),
  ).toBe(false);
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='editor'",
    [f.workspaceId],
  );
  await expect(service.navigation(f.editor, "topic")).rejects.toThrow(
    "NOT_FOUND",
  );
  expect((await service.linkSearch(f.editor, { query: "연관" })).items).toEqual(
    [],
  );
});

test("native workflow navigation routes expose only current authorized metadata", async () => {
  let result: unknown;
  const handled = await handleWorkflowRoute(
    {
      method: "GET",
      path: "/api/v1/workflows/pages/topic/navigation",
      body: {},
      ctx: f.editor,
      send: (_status, data) => {
        result = data;
      },
    },
    service,
  );
  expect(handled).toBe(true);
  expect(result).toMatchObject({ pageId: "topic", version: 1, backlinks: [] });
  expect(
    await handleWorkflowRoute(
      {
        method: "POST",
        path: "/api/v1/workflows/links/search",
        body: { query: "주제" },
        ctx: f.editor,
        send: (_status, data) => {
          result = data;
        },
      },
      service,
    ),
  ).toBe(true);
  expect(result).toMatchObject({
    items: [{ id: "topic", title: "주제", version: 1 }],
  });
});

test("navigation follows generated same-space links, ignores code examples and excludes trashed neighbors",async()=>{
 for(const [id,content] of [['real',`[주제](/?app=1&space=${f.workspaceId}&document=topic)`],['example',`\`[주제](/?app=1&space=${f.workspaceId}&document=topic)\``],['other','[주제](/?app=1&space=another&document=topic)']]){
 await f.pool.query("INSERT INTO resources VALUES($1,'page',$2)",[f.workspaceId,id]);
 await f.pool.query("INSERT INTO resource_readers VALUES($1,'page',$2,'editor')",[f.workspaceId,id]);
 await f.pool.query("INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",[f.workspaceId,id,{...page,id,links:[],title:id,tags:['공유 태그']}]);
 await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3)",[f.workspaceId,id,{...page.versions[0],content}]);
 }
 await f.pool.query("UPDATE pages SET data=jsonb_set(data,'{tags}','[\"공유 태그\"]') WHERE workspace_id=$1 AND id='topic'",[f.workspaceId]);
 const neighborhood=await service.navigation(f.editor,'topic');
 expect(neighborhood.backlinks.map(p=>p.id)).toEqual(['real']);
 expect(neighborhood.related.map(p=>p.id)).toEqual(['example','other']);
 await service.setDocumentState(f.ctx,'topic',{expectedRevision:0,state:'trash',reason:'탐색 제외'});
 await expect(service.navigation(f.editor,'topic')).rejects.toThrow('NOT_FOUND');
 expect((await service.linkSearch(f.editor,{query:'주제'})).items).toEqual([]);
});

async function referenceTarget() {
  const targetSource = {
    ...source,
    id: "target-source",
    title: "Target evidence",
  };
  const target = {
    ...page,
    id: "target",
    title: "Restricted target",
    links: [],
  };
  await f.pool.query(
    "INSERT INTO resources VALUES($1,'page','target'),($1,'source','target-source')",
    [f.workspaceId],
  );
  for (const principal of ["editor", "reviewer"])
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'page','target',$2),($1,'source','target-source',$2)",
      [f.workspaceId, principal],
    );
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) VALUES($1,'target-source',$2)",
    [f.workspaceId, targetSource],
  );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'target',$2)",
    [f.workspaceId, target],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'target',1,$2)", [
    f.workspaceId,
    { ...page.versions[0], sourceIds: [targetSource.id] },
  ]);
  return `[Restricted target](/?app=1&space=${f.workspaceId}&document=target)`;
}
function referenceDraft(content: string, expectedRevision = 0) {
  return {
    id: "reference-draft",
    expectedRevision,
    title: "Broad A",
    content,
    pageId: "topic",
    baseVersion: 1,
  };
}

test("completed narrow B reference is retained on broad A and cannot widen its readers on submit or direct proposal", async () => {
  const content = await referenceTarget();
  const candidate = (
    await service.linkSearch(f.editor, { query: "Restricted target" })
  ).items[0];
  expect(candidate).toMatchObject({ id: "target", version: 1 });
  const saved = await service.saveDraft(f.editor, referenceDraft(content));
  expect(saved).toMatchObject({ dependencyVersions: { target: 1 } });
  const stripped = await service.saveDraft(
    f.editor,
    referenceDraft("Copied title after removing the URL", 1),
  );
  expect(stripped).toMatchObject({ dependencyVersions: { target: 1 } });
  await expect(
    service.submitDraft(f.editor, "reference-draft", 2, "review title link"),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
  await expect(
    service.proposeEdit(f.editor, "topic", {
      baseVersion: 1,
      content,
      reason: "direct API",
    }),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
  expect(
    (
      await f.pool.query(
        "SELECT number FROM versions WHERE workspace_id=$1 AND page_id='topic'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([{ number: 1 }]);
});

for (const kind of ["page", "source"] as const) {
  test(`completed reference rejects ${kind} revocation before initial save`, async () => {
    const content = await referenceTarget();
    expect(
      (await service.linkSearch(f.editor, { query: "target" })).items,
    ).toHaveLength(1);
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind=$2 AND resource_id=$3 AND principal_id='editor'",
      [f.workspaceId, kind, kind === "page" ? "target" : "target-source"],
    );
    await expect(
      service.saveDraft(f.editor, referenceDraft(content)),
    ).rejects.toThrow("NOT_FOUND");
    expect((await service.drafts(f.editor)).items).toEqual([]);
  });
  test(`completed reference rejects ${kind} revocation before submit even after metadata is omitted`, async () => {
    const content = await referenceTarget();
    await service.saveDraft(f.editor, referenceDraft(content));
    await service.saveDraft(f.editor, referenceDraft("Copied title", 1));
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind=$2 AND resource_id=$3 AND principal_id='editor'",
      [f.workspaceId, kind, kind === "page" ? "target" : "target-source"],
    );
    await expect(
      service.submitDraft(f.editor, "reference-draft", 2, "review"),
    ).rejects.toThrow("NOT_FOUND");
    await expect(
      service.saveDraft(f.editor, referenceDraft("still copied", 2)),
    ).rejects.toThrow("NOT_FOUND");
  });
}

test("API reference inference excludes code and external spaces and rejects unknown targets without titles", async () => {
  const link = await referenceTarget();
  const content = `Example: \`${link}\`\n\n\`\`\`md\n${link}\n\`\`\`\n${link.replace(f.workspaceId, "another-space")}\n[External](https://example.test/?app=1&space=${f.workspaceId}&document=target)`;
  const saved = await service.saveDraft(f.editor, referenceDraft(content));
  expect(saved).not.toHaveProperty("dependencyVersions");
  expect(
    (
      await service.proposeEdit(f.editor, "topic", {
        baseVersion: 1,
        content,
        reason: "examples",
      })
    ).id,
  ).toBeTruthy();
  await expect(
    service.saveDraft(f.editor, {
      ...referenceDraft(
        `[Fake](/?app=1&space=${f.workspaceId}&document=missing)`,
      ),
      id: "fake",
    }),
  ).rejects.toThrow(/^NOT_FOUND$/);
});

test("reference target version remains pinned after target advances and source lineage reaches ordinary envelope", async () => {
  const content = await referenceTarget();
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND principal_id='reader'",
    [f.workspaceId],
  );
  const saved = await service.saveDraft(f.editor, {
    ...referenceDraft(content),
    dependencyVersions: { target: 1 },
  });
  const proposal = await service.submitDraft(
    f.editor,
    "reference-draft",
    saved.revision,
    "review",
  );
  const row = (
    await f.pool.query(
      "SELECT data FROM batches WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, proposal.id],
    )
  ).rows[0].data;
  expect(row.contextDependencyIds).toEqual(
    expect.arrayContaining(["topic", "target"]),
  );
  expect(row.inputEnvelope).toMatchObject({
    pageIds: expect.arrayContaining(["topic", "target"]),
    sourceIds: expect.arrayContaining(["source-a", "target-source"]),
    acl: {
      "page:target": ["editor", "reviewer"],
      "source:target-source": ["editor", "reviewer"],
    },
  });
  await f.pool.query("INSERT INTO versions VALUES($1,'target',2,$2)", [
    f.workspaceId,
    { ...page.versions[0], number: 2, sourceIds: ["target-source"] },
  ]);
  const resaved = await service.saveDraft(f.editor, referenceDraft(content, 1));
  expect(resaved).toMatchObject({ dependencyVersions: { target: 1 } });
  await expect(
    service.submitDraft(f.editor, "reference-draft", 2, "stale reference"),
  ).rejects.toThrow("STALE_VERSION");
});

test("reference inference retains document IDs that collide with object prototype names", async () => {
  await referenceTarget();
  await f.pool.query("INSERT INTO resources VALUES($1,'page','constructor')", [
    f.workspaceId,
  ]);
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'page','constructor','editor'),($1,'page','constructor','reviewer')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'constructor',$2)",
    [f.workspaceId, { ...page, id: "constructor", title: "Restricted target" }],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'constructor',1,$2)", [
    f.workspaceId,
    { ...page.versions[0], sourceIds: ["target-source"] },
  ]);
  const content = `[Restricted target](/?app=1&space=${f.workspaceId}&document=constructor)`;
  const saved = await service.saveDraft(f.editor, referenceDraft(content));
  expect(saved).toMatchObject({ dependencyVersions: { constructor: 1 } });
  await expect(
    service.submitDraft(f.editor, "reference-draft", 1, "review"),
  ).rejects.toThrow("SOURCE_SCOPE_CONFLICT");
});

test("old document and version links retain original credit and expose the recorded merge only to current destination readers", async () => {
  await adoptFixture(f.pool, f.workspaceId);
  await referenceTarget();
  const { VersionService } = await import("./versions/service");
  const versions = new VersionService(f.pool, service.authorize);
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 0,
    state: "archived",
    replacementId: "target",
    reason: "통합 심의 결과",
  });
  const { transaction } = await import("../database");
  const { capturePublishedVersionMetadata } =
    await import("./versions/service");
  await transaction(f.pool, f.workspaceId, async (db) => {
    await db.query("INSERT INTO versions VALUES($1,'topic',2,$2)", [
      f.workspaceId,
      { ...page.versions[0], number: 2 },
    ]);
    await capturePublishedVersionMetadata(db, f.ctx, "topic", 2);
  });
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 1,
    protected: true,
    reason: "후속 설정 변경",
  });
  const expected = {
    id: "target",
    title: "Restricted target",
    reason: "통합 심의 결과",
  };
  expect(await service.document(f.ctx, "topic")).toMatchObject({
    replacement: expected,
    page: { id: "topic" },
  });
  expect(await versions.version(f.ctx, "topic", 1)).toMatchObject({
    replacement: expected,
    content: page.versions[0].content,
    attribution: { author: page.versions[0].author },
  });
  const { ScopedSearch } = await import("../questions/search");
  const search = new ScopedSearch(f.pool, {
    runtime: service.runtime,
    authorize: service.authorize,
  });
  const oldSearch = async (ctx: typeof f.ctx) =>
    (
      await search.search(ctx, {
        query: "기존",
        archived: true,
        historical: true,
      })
    ).items.filter((item) => item.pageId === "topic");
  expect(
    (await oldSearch(f.ctx)).some(
      (item) => item.metadata?.replacementId === "target",
    ),
  ).toBe(true);
  const privateReads = await Promise.all([
    service.document(f.reader, "topic"),
    versions.version(f.reader, "topic", 2),
    oldSearch(f.reader),
  ]);
  for (const read of privateReads)
    expect(JSON.stringify(read)).not.toMatch(
      /Restricted target|"target"|통합 심의 결과/,
    );
  // Even if ACL records are still being removed, a pending erasure fence already hides the target link.
  await f.pool.query(
    "INSERT INTO operations_tombstones(workspace_id,id,resource_kind,resource_id,delete_content,approved_by) VALUES($1,'merge-target-hidden','page','target',true,'reviewer')",
    [f.workspaceId],
  );
  const oldList = (await service.runtime.pages(f.ctx)).find(
    (item) => item.id === "topic",
  );
  expect(oldList?.replacementId).toBeNull();
  for (const result of [
    await oldSearch(f.ctx),
    await versions.version(f.ctx, "topic", 2),
    await service.document(f.ctx, "topic"),
  ])
    expect(JSON.stringify(result)).not.toMatch(
      /Restricted target|"target"|통합 심의 결과/,
    );
  await f.pool.query(
    "DELETE FROM operations_tombstones WHERE workspace_id=$1 AND id='merge-target-hidden'",
    [f.workspaceId],
  );
  let refreshes = 0;
  const duringRead = {
    ...f.ctx,
    authorization: {
      assertSession: async () => {},
      revalidate: async () => {
        if (++refreshes === 2)
          await f.pool.query(
            "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='target-source' AND principal_id='reviewer'",
            [f.workspaceId],
          );
      },
    },
  };
  const fixed = await versions.version(duringRead, "topic", 2);
  expect(fixed.metadata.snapshot?.workflowData).not.toHaveProperty(
    "replacementId",
  );
  expect(fixed.replacement).toBeNull();
  for (const read of [
    service.document(f.ctx, "topic"),
    versions.version(f.ctx, "topic", 1),
    versions.latestVersion(f.ctx, "topic"),
    versions.metadataHistory(f.ctx, "topic"),
  ]) {
    const output = JSON.stringify(await read);
    expect(output).not.toMatch(/Restricted target|"target"|통합 심의 결과/);
  }
  expect((await versions.history(f.ctx, "topic")).items[1]).toMatchObject({
    number: 1,
    author: page.versions[0].author,
  });
  await service.setDocumentState(f.ctx, "topic", {
    expectedRevision: 2,
    replacementId: null,
    reason: "통합 지정 해제",
  });
  const historical = await versions.version(f.editor, "topic", 2);
  expect(historical.replacement).toBeNull();
  expect(historical.metadata.snapshot?.workflowData.replacementId).toBe(
    "target",
  );
  expect(
    (await versions.version(f.reader, "topic", 2)).metadata.snapshot
      ?.workflowData,
  ).not.toHaveProperty("replacementId");
});
