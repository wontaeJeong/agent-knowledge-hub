import type { Server } from "node:http";
import type { PoolClient } from "pg";
import { browserIdentity } from "../jobs/fixtures/session";
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { runTestPgTool } from "../operations/test-pg-tools";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
  secureRestoredDatabase,
  assertOperationalStartup,
} from "../operations/recovery";
import { fixture, adoptFixture, source, page } from "../test-support";
import { AccessService, authorizeInTransaction } from "../access/index";
import { ContentRetentionService } from "./service";
const worlds: Awaited<ReturnType<typeof fixture>>[] = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((f) => f.pool.end()));
});
async function world() {
  const f = await fixture();
  worlds.push(f);
  await adoptFixture(f.pool, f.workspaceId);
  const actor = { workspaceId: f.workspaceId, principalId: "fixture-owner" };
  await f.pool.query(
    "INSERT INTO memberships VALUES($1,'fixture-owner','editor') ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const access = new AccessService(f.pool);
  await access.setGrant(actor, {
    principalId: "reviewer",
    role: "admin",
    expectedVersion: (await access.effective(actor)).space.policyVersion,
  });
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1",
    [f.workspaceId],
  );
  for (const [id, n] of [
    ["old-file", 1],
    ["head-file", 2],
  ] as const)
    await f.pool.query(
      "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,$2,'page','topic',$3,5,'text/plain','fixture','clean','editor')",
      [
        f.workspaceId,
        id,
        createHash("sha256")
          .update(f.workspaceId + n)
          .digest("hex"),
      ],
    );
  await f.pool.query(
    "INSERT INTO storage_attachment_slots VALUES($1,'file-slot','page','topic','head-file',2,false)",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO storage_attachment_versions VALUES($1,'file-slot',1,'old-file'),($1,'file-slot',2,'head-file')",
    [f.workspaceId],
  );
  return {
    ...f,
    actor,
    service: new ContentRetentionService(f.pool, authorizeInTransaction),
  };
}
const attachment = {
  kind: "attachment-version",
  slotId: "file-slot",
  revision: 1,
};
async function addPrivate(
  f: Awaited<ReturnType<typeof world>>,
  kind: string,
  body: string,
  readable = false,
) {
  const privateId = "hidden-consumer";
  const resourceKind = kind === "source" ? "source" : "page";
  await f.pool.query("INSERT INTO resources VALUES($1,$2,$3)", [
    f.workspaceId,
    resourceKind,
    privateId,
  ]);
  await f.pool.query("INSERT INTO resource_readers VALUES($1,$2,$3,$4)", [
    f.workspaceId,
    resourceKind,
    privateId,
    readable ? "fixture-owner" : "reader",
  ]);
  if (kind === "source") {
    await f.pool.query(
      "INSERT INTO sources(workspace_id,id,data) VALUES($1,$2,$3)",
      [
        f.workspaceId,
        privateId,
        {
          ...source,
          id: privateId,
          targetPageId: undefined,
          title: "HIDDEN_TITLE",
          content: body,
        },
      ],
    );
  } else {
    const { versions, ...metadata } = page;
    await f.pool.query(
      "INSERT INTO pages(workspace_id,id,data) VALUES($1,$2,$3)",
      [
        f.workspaceId,
        privateId,
        {
          ...metadata,
          id: privateId,
          title: "HIDDEN_TITLE",
          summary: kind === "page" ? body : "metadata",
        },
      ],
    );
    await f.pool.query("INSERT INTO versions VALUES($1,$2,1,$3),($1,$2,2,$4)", [
      f.workspaceId,
      privateId,
      { ...versions[0], content: kind === "version" ? body : "old body" },
      { ...versions[0], number: 2, content: "current body" },
    ]);
  }
}
// Removing the metadata readability/opaque gate makes unrelated hidden text eligible,
// but a token in the same hidden body blocks it. Fresh worlds preserve immutable source/version triggers.
test.each(["source", "page", "version"])(
  "hidden %s bodies cannot change an authorized attachment decision",
  async (kind) => {
    const results = [];
    for (const body of ["PRIVATE_UNRELATED_BODY", "old-file"]) {
      const f = await world();
      await addPrivate(f, kind, body);
      const preview = await f.service.previewPruning(f.actor, {
        selection: [attachment],
      });
      results.push(preview.records[0]);
      for (const output of [
        preview,
        await f.service.listPruning(f.actor),
        await f.service.receipts(f.actor),
      ]) {
        expect(JSON.stringify(output)).not.toContain("hidden-consumer");
        expect(JSON.stringify(output)).not.toContain("HIDDEN_TITLE");
        expect(JSON.stringify(output)).not.toContain("PRIVATE_UNRELATED_BODY");
      }
    }
    expect(
      results.map((r) => ({
        eligible: r.eligible,
        reasons: r.reasons,
        retainedBy: r.retainedBy,
      })),
    ).toEqual([
      { eligible: false, reasons: ["UNKNOWN_REFERENCE"], retainedBy: [] },
      { eligible: false, reasons: ["UNKNOWN_REFERENCE"], retainedBy: [] },
    ]);
  },
);
test.each(["source", "page", "version"])(
  "authorized %s retains useful positive pruning and protected body references",
  async (kind) => {
    for (const body of ["unrelated authorized body", "old-file"]) {
      const f = await world();
      await addPrivate(f, kind, body, true);
      const p = await f.service.previewPruning(f.actor, {
        selection: [attachment],
      });
      expect(p.records[0].eligible).toBe(body !== "old-file");
    }
  },
);

test.each(["runtime-answer", "runtime-job"] as const)(
  "hidden source body cannot change selected %s eligibility",
  async (kind) => {
    const outcomes = [];
    for (const mentions of [false, true]) {
      const f = await world(),
        runtimeId = `runtime-${f.workspaceId}`;
      await addPrivate(
        f,
        "source",
        mentions ? runtimeId : "PRIVATE_UNRELATED_BODY",
      );
      if (kind === "runtime-answer")
        await f.pool.query(
          "INSERT INTO runtime_answers VALUES($1,$3,'fixture-owner',$2)",
          [
            f.workspaceId,
            {
              id: runtimeId,
              answer: "selected answer",
              citations: [],
              inputEnvelope: { pageIds: [], sourceIds: [] },
            },
            runtimeId,
          ],
        );
      else
        await f.pool.query(
          "INSERT INTO runtime_jobs(id,workspace_id,principal_id,operation,status) VALUES($2,$1,'fixture-owner','query','succeeded')",
          [f.workspaceId, runtimeId],
        );
      const selection = [{ kind, id: runtimeId }];
      const p = await f.service.previewPruning(f.actor, { selection });
      outcomes.push({
        eligible: p.records[0].eligible,
        reasons: p.records[0].reasons,
      });
      await expect(
        f.service.planPruning(f.actor, {
          selection,
          previewHash: p.hash,
          policyRevision: p.policyRevision,
        }),
      ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
    }
    expect(outcomes).toEqual([
      { eligible: false, reasons: ["UNKNOWN_REFERENCE"] },
      { eligible: false, reasons: ["UNKNOWN_REFERENCE"] },
    ]);
  },
);

test("private projected drafts are opaque without a per-table exemption or body match", async () => {
  const f = await world();
  await f.pool.query(
    "INSERT INTO workflow_drafts(workspace_id,owner_id,id,revision,data) VALUES($1,'reader','private-draft',1,$2)",
    [
      f.workspaceId,
      {
        pageId: "topic",
        sourceIds: [],
        dependencyVersions: {},
        content: "unrelated draft",
      },
    ],
  );
  const before = await f.service.previewPruning(f.actor, {
    selection: [attachment],
  });
  await f.pool.query(
    "UPDATE workflow_drafts SET data=jsonb_set(data,'{content}','\"old-file\"') WHERE workspace_id=$1 AND id='private-draft'",
    [f.workspaceId],
  );
  const after = await f.service.previewPruning(f.actor, {
    selection: [attachment],
  });
  expect(before.records[0]).toMatchObject({
    eligible: false,
    reasons: ["UNKNOWN_REFERENCE"],
    retainedBy: [],
  });
  expect(after.records[0].reasons).toEqual(before.records[0].reasons);
  expect(JSON.stringify(after)).not.toContain("private-draft");
});

test("an Admin without raw source readership sees the same coarse decision for hidden canonical bodies", async () => {
  for (const body of ["unrelated hidden body", "old-file"]) {
    const f = await world();
    await addPrivate(f, "source", body);
    const p = await f.service.previewPruning(f.ctx, {
      selection: [attachment],
    });
    expect(p.records[0]).toMatchObject({
      eligible: false,
      reasons: ["UNKNOWN_REFERENCE"],
      retainedBy: [],
    });
  }
});

test("current raw-source ACL revocation blocks a previously readable canonical consumer and stale plans", async () => {
  const f = await world();
  await addPrivate(f, "source", "unrelated own content", true);
  const selection = [attachment];
  const p = await f.service.previewPruning(f.actor, { selection });
  expect(p.records[0].eligible).toBe(true);
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='hidden-consumer' AND principal_id='fixture-owner'",
    [f.workspaceId],
  );
  const revoked = await f.service.previewPruning(f.actor, { selection });
  expect(revoked.records[0]).toMatchObject({
    eligible: false,
    reasons: ["UNKNOWN_REFERENCE"],
  });
  await expect(
    f.service.planPruning(f.actor, {
      selection,
      previewHash: p.hash,
      policyRevision: p.policyRevision,
    }),
  ).rejects.toThrow("RETENTION_PREVIEW_STALE");
});

test("selected source attachment still requires requester and independent reviewer raw source access", async () => {
  const f = await world();
  await f.pool.query(
    "INSERT INTO resources VALUES($1,'source','selected-source')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO sources(workspace_id,id,data) VALUES($1,'selected-source',$2)",
    [
      f.workspaceId,
      { ...source, id: "selected-source", targetPageId: undefined },
    ],
  );
  await f.pool.query(
    "UPDATE storage_blobs SET parent_kind='source',parent_id='selected-source' WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE storage_attachment_slots SET parent_kind='source',parent_id='selected-source' WHERE workspace_id=$1",
    [f.workspaceId],
  );
  await expect(
    f.service.previewPruning(f.actor, { selection: [attachment] }),
  ).rejects.toThrow("NOT_FOUND");
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'source','selected-source','fixture-owner')",
    [f.workspaceId],
  );
  const preview = await f.service.previewPruning(f.actor, {
    selection: [attachment],
  });
  expect(preview.records[0].eligible).toBe(true);
  const p = await f.service.planPruning(f.actor, {
    selection: [attachment],
    previewHash: preview.hash,
    policyRevision: preview.policyRevision,
  });
  await expect(
    f.service.reviewPruning(f.ctx, {
      planId: p.id,
      previewHash: p.previewHash,
      decision: "approve",
    }),
  ).rejects.toThrow("NOT_FOUND");
  await expect(
    f.service.reviewPruning(f.actor, {
      planId: p.id,
      previewHash: p.previewHash,
      decision: "approve",
    }),
  ).rejects.toThrow("INDEPENDENT_REVIEW_REQUIRED");
});

test.each([
  "historical-source",
  "historical-page",
  "missing-dependency",
  "missing-version",
] as const)(
  "canonical consumer requires complete %s ancestry",
  async (kind) => {
    const f = await world();
    await addPrivate(f, "page", "unrelated readable metadata", true);
    const version = {
      ...page.versions[0],
      number: 3,
      content: "unrelated body",
      sourceIds: [],
      dependencyVersions: {},
    } as Record<string, unknown>;
    if (kind === "historical-source") {
      // A resource-only ACL entry cannot prove a canonical raw-source record.
      await f.pool.query(
        "INSERT INTO resources VALUES($1,'source','missing-raw')",
        [f.workspaceId],
      );
      await f.pool.query(
        "INSERT INTO resource_readers VALUES($1,'source','missing-raw','fixture-owner')",
        [f.workspaceId],
      );
      version.sourceIds = ["missing-raw"];
    } else if (kind === "historical-page") {
      version.dependencyVersions = { "missing-page": 1 };
    } else if (kind === "missing-version")
      version.dependencyVersions = { topic: 999 };
    else version.pageIds = ["missing-page"];
    await f.pool.query(
      "INSERT INTO versions VALUES($1,'hidden-consumer',3,$2),($1,'hidden-consumer',4,$3)",
      [
        f.workspaceId,
        version,
        {
          ...page.versions[0],
          number: 4,
          sourceIds: [],
          content: "current clean body",
        },
      ],
    );
    const p = await f.service.previewPruning(f.actor, {
      selection: [attachment],
    });
    expect(p.records[0]).toMatchObject({
      eligible: false,
      reasons: ["UNKNOWN_REFERENCE"],
    });
  },
);

async function linkedPages() {
  const f = await world();
  const { versions, ...metadata } = page;
  await f.pool.query("INSERT INTO resources VALUES($1,'page','destination')", [
    f.workspaceId,
  ]);
  await f.pool.query(
    "INSERT INTO pages(workspace_id,id,data) VALUES($1,'destination',$2)",
    [f.workspaceId, { ...metadata, id: "destination" }],
  );
  await f.pool.query("INSERT INTO versions VALUES($1,'destination',1,$2)", [
    f.workspaceId,
    versions[0],
  ]);
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'page','destination','fixture-owner'),($1,'page','destination','reviewer')",
    [f.workspaceId],
  );
  const preview = () =>
    f.service.previewPruning(f.actor, { selection: [attachment] });
  const hold = () =>
    f.pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'destination-hold','page','destination','fixture-owner')",
      [f.workspaceId],
    );
  const version = (number: number, fields: Record<string, unknown>) =>
    f.pool.query("INSERT INTO versions VALUES($1,'topic',$2,$3)", [
      f.workspaceId,
      number,
      { ...versions[0], number, ...fields },
    ]);
  const canonical = {
    targetPageId: "destination",
    label: "published reference",
    sourceBlockId: null,
  };
  return { ...f, preview, hold, version, canonical };
}

test("historical canonical link binds attachment eligibility and invalidates an independently approved plan when a new hold arrives", async () => {
  const f = await linkedPages();
  await f.version(2, { linkReferences: [f.canonical] });
  await f.version(3, { linkReferences: [] });
  const before = await f.preview();
  expect(before.records[0].eligible).toBe(true);
  const plan = await f.service.planPruning(f.actor, {
    selection: [attachment],
    previewHash: before.hash,
    policyRevision: before.policyRevision,
  });
  const approval = { planId: plan.id, previewHash: before.hash };
  await f.service.reviewPruning(f.ctx, { ...approval, decision: "approve" });
  const receiptId = randomUUID();
  await f.pool.query(
    "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,0,'blocked','fixture-owner',$4)",
    [f.workspaceId, receiptId, before.hash, {selection:[attachment], reasons:["LEGAL_HOLD"]}],
  );
  await f.hold();
  expect((await f.preview()).records[0]).toMatchObject({
    eligible: false,
    reasons: expect.arrayContaining(["LEGAL_HOLD"]),
  });
  expect((await f.service.receipts(f.ctx)).items.some(r => r.id === receiptId)).toBe(true);
  await expect(f.service.executePruning(f.actor, approval)).rejects.toThrow(
    "RETENTION_PREVIEW_STALE",
  );
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' AND revision=1",
        [f.workspaceId],
      )
    ).rowCount,
  ).toBe(1);
});

test("a legacy link rebuild binds only the current source-version index", async () => {
  const f = await linkedPages();
  await f.version(2, {
    content:
      "[Destination](/?app=1&space=" + f.workspaceId + "&document=destination)",
  });
  const { rebuildPublishedLinks } = await import("../convenience/links");
  await rebuildPublishedLinks(f.pool, f.workspaceId);
  expect(
    (
      await f.pool.query(
        "SELECT version,target_page_id FROM published_page_links WHERE workspace_id=$1 AND page_id='topic'",
        [f.workspaceId],
      )
    ).rows,
  ).toEqual([{ version: 2, target_page_id: "destination" }]);
  await f.hold();
  expect((await f.preview()).records[0]).toMatchObject({
    eligible: false,
    reasons: expect.arrayContaining(["LEGAL_HOLD"]),
  });
  await f.version(3, { linkReferences: [] });
  expect((await f.preview()).records[0].eligible).toBe(true);
});

test("a held page named only by a source placement hint is unrelated to its attachment", async () => {
  const f = await linkedPages();
  await f.pool.query(
    "UPDATE sources SET data=jsonb_set(data,'{targetPageId}',to_jsonb('destination'::text)) WHERE workspace_id=$1 AND id='source-a'",
    [f.workspaceId],
  );
  await f.hold();
  expect((await f.preview()).records[0].eligible).toBe(true);
});

test.each([
  { malformed: [{ targetPageId: 41 }] },
  { malformed: { targetPageId: "destination" } },
])(
  "malformed canonical reference metadata cannot authorize attachment pruning",
  async ({ malformed }) => {
    const f = await linkedPages();
    await f.version(2, { linkReferences: malformed });
    const selection = [attachment], receiptId = randomUUID();
    await f.pool.query(
      "INSERT INTO content_retention_receipts(workspace_id,id,preview_hash,policy_revision,status,actor,details) VALUES($1,$2,$3,0,'blocked','fixture-owner',$4)",
      [f.workspaceId, receiptId, "c".repeat(64), {selection, reasons:["UNKNOWN_REFERENCE"]}],
    );
    for (const principal of [f.actor, f.ctx]) {
      await expect(f.service.previewPruning(principal,{selection})).rejects.toThrow("NOT_FOUND");
      expect((await f.service.receipts(principal)).items.some(r => r.id === receiptId)).toBe(false);
    }
  },
);

test("a signed retirement replay keeps a pre-erasure backup quarantined when a historical linked page now has a hold", async () => {
  const f = await linkedPages();
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const sourceName = url.pathname.slice(1);
  if (!/^akh_server_test_[a-f0-9]{32}$/.test(sourceName))
    throw Error("isolated test DB required");
  await f.version(2, { linkReferences: [f.canonical] });
  await f.version(3, { linkReferences: [] });
  const backup = runTestPgTool(["pg_dump", "-d", sourceName, "-Fc"]);
  const before = await f.preview();
  const plan = await f.service.planPruning(f.actor, {
    selection: [attachment],
    previewHash: before.hash,
    policyRevision: before.policyRevision,
  });
  const approval = { planId: plan.id, previewHash: before.hash };
  await f.service.reviewPruning(f.ctx, { ...approval, decision: "approve" });
  await f.service.executePruning(f.actor, approval);
  await f.hold();
  const key = "synthetic-retention-encryption".repeat(3),
    signing = "synthetic-retention-signing".repeat(3);
  const ledger = readRecoveryLedger(
    await captureRecoveryLedger(f.pool, key, signing),
    key,
    signing,
  );
  const sibling = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  await f.pool.query("CREATE DATABASE " + sibling);
  let restored: Pool | undefined;
  try {
    runTestPgTool(
      ["pg_restore", "--no-owner", "--exit-on-error", "-d", sibling],
      backup,
    );
    url.pathname = "/" + sibling;
    restored = new Pool({ connectionString: url.href });
    await expect(secureRestoredDatabase(restored, ledger)).rejects.toThrow(
      "RETENTION_REPLAY_REFERENCE_CONFLICT",
    );
    await expect(assertOperationalStartup(restored)).rejects.toThrow(
      "QUARANTINED",
    );
    expect(
      (
        await restored.query(
          "SELECT 1 FROM storage_attachment_versions WHERE workspace_id=$1 AND slot_id='file-slot' AND revision=1",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await restored?.end();
    await f.pool.query("DROP DATABASE " + sibling);
  }
}, 120000);

test("an administrator cannot count unreadable attachments from list truncation", async () => {
  const f = await world();
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic' AND principal_id='reviewer'",
    [f.workspaceId],
  );
  expect((await f.service.listPruning(f.ctx)).items).toEqual([]);
  await f.pool.query(
    "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) SELECT $1,'hidden-blob-'||n,'page','topic',encode(sha256(convert_to(n::text,'UTF8')),'hex'),5,'text/plain','x','clean','editor' FROM generate_series(3,101)n",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE storage_attachment_slots SET head_id='hidden-blob-101',revision=101 WHERE workspace_id=$1 AND id='file-slot'",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO storage_attachment_versions SELECT $1,'file-slot',n,'hidden-blob-'||n FROM generate_series(3,101)n",
    [f.workspaceId],
  );
  const result = await f.service.listPruning(f.ctx);
  expect(result.items).toEqual([]);
  expect(result.truncated).toBe(false);

  await f.pool.query(
    "INSERT INTO storage_blobs(workspace_id,id,parent_kind,parent_id,sha256,size,mime,filename,scan_state,created_by) VALUES($1,'visible-blob','source','source-a',repeat('f',64),5,'text/plain','visible','clean','editor')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO storage_attachment_slots VALUES($1,'visible-slot','source','source-a','visible-blob',1,false)",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO storage_attachment_versions VALUES($1,'visible-slot',1,'visible-blob')",
    [f.workspaceId],
  );
  const mixed = await f.service.listPruning(f.ctx);
  expect(mixed.items.map((item) => item.selection)).toEqual([
    { kind: "attachment-version", slotId: "visible-slot", revision: 1 },
  ]);
  expect(mixed.truncated).toBe(false);
});
test("a later ACL loss hides a blocked selection in shared retention receipt history", async () => {
  const f = await world(),
    selection = [{ ...attachment, revision: 2 }];
  const p = await f.service.previewPruning(f.actor, { selection });
  await expect(
    f.service.planPruning(f.actor, {
      selection,
      previewHash: p.hash,
      policyRevision: p.policyRevision,
    }),
  ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
  await f.pool.query(
    "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic' AND principal_id='reviewer'",
    [f.workspaceId],
  );
  await expect(f.service.previewPruning(f.ctx, { selection })).rejects.toThrow(
    "NOT_FOUND",
  );
  const history = await f.service.receipts(f.ctx);
  expect(JSON.stringify(history)).not.toContain("file-slot");
  expect(JSON.stringify((await f.service.receipts(f.actor)).items)).toContain(
    "file-slot",
  );
  await f.pool.query(
    "INSERT INTO resource_readers VALUES($1,'page','topic','reviewer')",
    [f.workspaceId],
  );
  expect(JSON.stringify((await f.service.receipts(f.ctx)).items)).toContain(
    "file-slot",
  );
});

test.each([
  ["ordinary", true],
  ["ordinary", false],
  ["history", true],
  ["history", false],
  ["list", true],
  ["list", false],
  ["selected", false],
  ["role", false],
  ["mutation", false],
] as const)(
  "retention %s reflects the final identity refresh (grant=%s)",
  async (mode, grant) => {
    const f = await world();
    const servers: Server[] = [];
    try {
      const browser = await browserIdentity(f.pool, f.ctx, servers);
      const setRead = async (allow: boolean) => {
        if (allow)
          await f.pool.query(
            "INSERT INTO resource_readers VALUES($1,'page','topic','reviewer') ON CONFLICT DO NOTHING",
            [f.workspaceId],
          );
        else
          await f.pool.query(
            "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='page' AND resource_id='topic' AND principal_id='reviewer'",
            [f.workspaceId],
          );
      };
      const selection = [{ ...attachment, revision: 2 }];
      if (mode === "history") {
        const p = await f.service.previewPruning(f.actor, { selection });
        await expect(
          f.service.planPruning(f.actor, {
            selection,
            previewHash: p.hash,
            policyRevision: p.policyRevision,
          }),
        ).rejects.toThrow("RETENTION_SELECTION_BLOCKED");
      }
      await setRead(!grant);
      let refreshes = 0;
      const transactions = new Set<string>();
      const auth = browser.ctx.authorization;
      const ctx = {
        ...browser.ctx,
        authorization: {
          ...auth,
          revalidate: async () => {
            await auth.revalidate();
            if (++refreshes === 2) {
              if (mode === "role") {
                const access = new AccessService(f.pool);
                await access.setGrant(f.actor, {
                  principalId: "reviewer",
                  role: "read",
                  expectedVersion: (await access.effective(f.actor)).space
                    .policyVersion,
                });
              } else await setRead(grant);
            }
          },
          assertSession: async (db: PoolClient) => {
            transactions.add(
              (await db.query("SELECT txid_current()::text AS id")).rows[0].id,
            );
            await auth.assertSession(db);
          },
        },
      };
      if (mode === "ordinary") {
        const result = await f.service.previewRetention(ctx);
        expect(result.records.some((r) => r.pageId === "topic")).toBe(grant);
        expect(result.counts.publishedVersions).toBe(grant ? 1 : 0);
      } else if (mode === "list") {
        const result = await f.service.listPruning(ctx);
        expect(result.items.length > 0).toBe(grant);
        expect(result.truncated).toBe(false);
      } else if (mode === "history") {
        expect(
          JSON.stringify((await f.service.receipts(ctx)).items).includes(
            "file-slot",
          ),
        ).toBe(grant);
      } else if (mode === "role") {
        await expect(f.service.previewRetention(ctx)).rejects.toThrow(
          "FORBIDDEN",
        );
      } else if (mode === "selected") {
        await expect(
          f.service.previewPruning(ctx, { selection }),
        ).rejects.toThrow("NOT_FOUND");
      } else {
        const current = await f.service.policy(f.actor);
        expect(
          await f.service.setPolicy(ctx, {
            expectedRevision: current.revision,
            policy: { ...current.policy, enabled: true },
          }),
        ).toEqual({
          revision: current.revision + 1,
          policy: { ...current.policy, enabled: true },
        });
        expect((await f.service.policy(f.actor)).revision).toBe(
          current.revision + 1,
        );
      }
      expect(refreshes).toBe(2);
      // Pruning reads authenticate before distributed capture admission, then
      // recheck within capture and again in the final projection transaction.
      expect(transactions.size).toBe(mode === "mutation" ? 1 : mode === "selected" || mode === "list" ? 3 : 2);
      expect(browser.lockedNetworkCalls()).toBe(0);
    } finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
  },
);

test.each(["legacy-page-link", "manual-source-provenance"] as const)(
  "retired attachment binds and preserves a held %s origin",
  async (kind) => {
    const f = await linkedPages();
    if (kind === "legacy-page-link") {
      await f.pool.query(
        "UPDATE pages SET data=data || $2::jsonb WHERE workspace_id=$1 AND id='topic'",
        [f.workspaceId, { links: ["destination"] }],
      );
    } else {
      await f.pool.query("INSERT INTO resources VALUES($1,'source','manual')", [
        f.workspaceId,
      ]);
      await f.pool.query(
        "INSERT INTO sources(workspace_id,id,data) VALUES($1,'manual',$2)",
        [
          f.workspaceId,
          {
            ...source,
            id: "manual",
            manualProvenance: {
              sourceIds: ["source-a"],
              pageIds: ["destination"],
            },
          },
        ],
      );
      await f.pool.query(
        "INSERT INTO resource_readers VALUES($1,'source','manual','fixture-owner'),($1,'source','manual','reviewer')",
        [f.workspaceId],
      );
      await f.version(2, { sourceIds: ["manual"] });
    }
    const proposed = await f.preview();
    expect(proposed.records[0].eligible).toBe(true);
    expect(proposed.records[0].lineage).toContainEqual({
      kind: "page",
      id: "destination",
    });
    const plan = await f.service.planPruning(f.actor, {
      selection: [attachment],
      previewHash: proposed.hash,
      policyRevision: proposed.policyRevision,
    });
    const approval = { planId: plan.id, previewHash: proposed.hash };
    await f.service.reviewPruning(f.ctx, { ...approval, decision: "approve" });
    await f.service.executePruning(f.actor, approval);
    await f.hold();
    const { retiredAttachmentRetainsHash } = await import("./legal-holds");
    const db = await f.pool.connect();
    try {
      expect(
        await retiredAttachmentRetainsHash(
          db,
          proposed.records[0].contentHash!,
        ),
      ).toBe(true);
    } finally {
      db.release();
    }
  },
);

test("canonical ancestry rejects cycles and more than 1000 distinct resources", async () => {
  const { canonicalGraph } = await import("./canonical-lineage");
  const rows = Array.from({ length: 1001 }, (_, n) => ({
    table: "sources",
    locator: String(n),
    data: {
      id: String(n),
      data: {
        manualProvenance: { sourceIds: n ? [String(n - 1)] : [], pageIds: [] },
      },
    },
  }));
  const graph = canonicalGraph(rows);
  expect(graph.closure([{ kind: "source", id: "999" }])).toHaveLength(1000);
  expect(graph.closure([{ kind: "source", id: "1000" }])).toBeUndefined();
  rows[0].data.data.manualProvenance.sourceIds.push("2");
  expect(
    canonicalGraph(rows).closure([{ kind: "source", id: "2" }]),
  ).toBeUndefined();
});
