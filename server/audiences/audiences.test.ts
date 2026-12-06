import { test, expect } from "bun:test";
import { fixture, adoptFixture } from "../test-support";
import { ControlledAudiences } from "./service";
import type { Context } from "../service";

async function setup() {
  const f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "INSERT INTO feature_policies(workspace_id,feature,enabled,revision) SELECT $1,feature,true,1 FROM unnest(ARRAY['company','guest','anonymous']) AS feature",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE access_team_members SET role='owner' WHERE principal_id='reviewer' AND team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$1)",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE access_grants SET role='admin' WHERE workspace_id=$1 AND principal_id='editor'",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE access_principals SET issuer='https://approved.example',subject=id,company_reader=(id='reader') WHERE id IN ('editor','reviewer','reader')",
  );
  await f.pool.query(
    "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,'editor','source.register','source-a')",
    [f.workspaceId],
  );
  await f.pool.query(
    "INSERT INTO access_source_policy(workspace_id,source_id,export_allowed) VALUES($1,'source-a',true)",
    [f.workspaceId],
  );
  const ctx = (principalId: string): Context => ({
    workspaceId: f.workspaceId,
    principalId,
    authorization: {
      verifiedIssuer: "https://approved.example",
      assertSession: async () => {},
      revalidate: async () => {},
    },
  });
  return { ...f, ctx, service: new ControlledAudiences(f.pool) };
}
const input = (mode = "anonymous") => ({
  pageId: "topic",
  version: 1,
  mode,
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  title: "공개 안내",
  text: "승인된 내용입니다.",
});
async function publish(
  f: Awaited<ReturnType<typeof setup>>,
  mode = "anonymous",
) {
  const p = await f.service.create(f.ctx("editor"), input(mode));
  await f.service.disclose(f.ctx("editor"), p.id, p.hash);
  await f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash);
  await f.service.review(f.ctx("reviewer"), p.id, p.hash);
  await f.service.publish(f.ctx("reviewer"), p.id, p.hash);
  return p;
}
test("all audience creation and public reads deny by default", async () => {
  const f = await setup();
  const old = process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
  delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
  try {
    for (const mode of ["company", "guest", "anonymous"])
      await expect(
        f.service.create(f.ctx("editor"), input(mode)),
      ).rejects.toThrow("FEATURE_DISABLED");
    await expect(f.service.read(f.workspaceId, "unknown")).rejects.toThrow();
  } finally {
    if (old === undefined)
      delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    else process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = old;
    await f.pool.end();
  }
});
test("separate explicit projection requires current source consent and independent approval, then revocation denies", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    const p = await f.service.create(f.ctx("editor"), input());
    await expect(
      f.service.publish(f.ctx("reviewer"), p.id, p.hash),
    ).rejects.toThrow();
    await expect(
      f.service.disclose(f.ctx("reader"), p.id, p.hash),
    ).rejects.toThrow();
    await f.service.disclose(f.ctx("editor"), p.id, p.hash);
    await expect(
      f.service.review(f.ctx("editor"), p.id, p.hash),
    ).rejects.toThrow();
    await f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash);
    await f.service.review(f.ctx("reviewer"), p.id, p.hash);
    await f.service.publish(f.ctx("reviewer"), p.id, p.hash);
    expect(await f.service.read(f.workspaceId, p.id)).toEqual({
      title: "공개 안내",
      text: "승인된 내용입니다.",
      expiresAt: p.expiresAt,
      mode: "anonymous",
    });
    await f.service.revoke(f.ctx("editor"), p.id);
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("a publisher who loses the session at final live validation cannot release an anonymous projection", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    await f.pool.query("UPDATE access_principals SET issuer='https://approved.example',subject=id WHERE id='fixture-owner'");
    await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING", [f.workspaceId]);
    const p = await f.service.create(f.ctx("editor"), input());
    await f.service.disclose(f.ctx("editor"), p.id, p.hash);
    await f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash);
    await f.service.review(f.ctx("reviewer"), p.id, p.hash);
    let validations = 0;
    const actor = f.ctx("fixture-owner");
    actor.authorization!.revalidate = async () => {
      if (++validations === 2) throw Error("UNAUTHENTICATED");
    };
    await expect(f.service.publish(actor,p.id,p.hash)).rejects.toThrow("UNAUTHENTICATED");
    await expect(f.service.read(f.workspaceId,p.id)).rejects.toThrow();
    expect((await f.service.inspect(f.ctx("editor"), p.id)).status).toBe("draft");
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("a canonical page reader cannot inspect a guest draft or its recipient", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"guest":true}';
  try {
    const p = await f.service.create(f.ctx("editor"), {...input("guest"),guestSubject:"synthetic-invite"});
    await expect(f.service.inspect(f.ctx("reader"), p.id)).rejects.toThrow("NOT_FOUND");
    expect((await f.service.inspect(f.ctx("reviewer"), p.id)).guestSubject).toBe("synthetic-invite");
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});
test("source policy revocation, private scope, missing authority and stale ancestors block disclosure", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    const p = await publish(f);
    await f.pool.query(
      "UPDATE access_source_policy SET export_allowed=false WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
    await f.pool.query(
      "UPDATE access_source_policy SET export_allowed=true WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await f.pool.query(
      "UPDATE sources SET data=jsonb_set(data,'{scope}','\"private\"') WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(f.service.create(f.ctx("editor"), input())).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("retention inventories exact lineage without text; resource erasure and replay scrub audience projections", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  const { inventory } = await import("../retention/inventory");
  const { replayProductErasure } = await import("../operations/erasure");
  try {
    const p = await publish(f);
    const db = await f.pool.connect();
    try {
      await db.query("BEGIN");
      const rows = await inventory(db, f.workspaceId);
      const row = rows.find(
        (r) => r.table === "workflow_audience_publications",
      )!;
      expect(JSON.stringify(row)).not.toContain("승인된 내용입니다.");
      expect(row.data.data).toMatchObject({
        sourceIds: ["source-a"],
        pageIds: ["topic"],
      });
      await db.query(
        "ALTER TABLE workflow_audience_publications ADD COLUMN unclassified_text text",
      );
      await expect(inventory(db, f.workspaceId)).rejects.toThrow(
        "RETENTION_GRAPH_UNSUPPORTED",
      );
      await db.query("ROLLBACK");
      await db.query("BEGIN");
      await replayProductErasure(db, f.workspaceId, [
        { kind: "source", id: "source-a" },
      ]);
      await db.query("COMMIT");
    } finally {
      db.release();
    }
    expect(
      JSON.stringify(
        (
          await f.pool.query(
            "SELECT data FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
            [f.workspaceId, p.id],
          )
        ).rows,
      ),
    ).not.toContain("승인된 내용입니다.");
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("unknown source authority, older inherited private input, policy drift and locked revocation cannot publish", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    await f.pool.query(
      "DELETE FROM audit WHERE workspace_id=$1 AND operation='source.register'",
      [f.workspaceId],
    );
    await expect(f.service.create(f.ctx("editor"), input())).rejects.toThrow(
      "SOURCE_DISCLOSURE_REQUIRED",
    );
    await f.pool.query(
      "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,'editor','source.register','source-a')",
      [f.workspaceId],
    );
    const p = await f.service.create(f.ctx("editor"), input());
    await f.service.disclose(f.ctx("editor"), p.id, p.hash);
    await f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash);
    await f.service.review(f.ctx("reviewer"), p.id, p.hash);
    const db = await f.pool.connect();
    await db.query("BEGIN");
    await db.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      f.workspaceId,
    ]);
    const race = f.service.publish(f.ctx("reviewer"), p.id, p.hash).then(
      () => false,
      () => true,
    );
    await db.query(
      "UPDATE access_source_policy SET export_allowed=false,revision=revision+1 WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await db.query("COMMIT");
    db.release();
    expect(await race).toBe(true);
    expect(
      (
        await f.pool.query(
          "SELECT status FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
          [f.workspaceId, p.id],
        )
      ).rows[0].status,
    ).toBe("draft");
    await f.pool.query(
      "UPDATE access_source_policy SET export_allowed=true,revision=revision+1 WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(
      f.service.publish(f.ctx("reviewer"), p.id, p.hash),
    ).rejects.toThrow("STALE_VERSION");
    await f.pool.query(
      "UPDATE sources SET data=jsonb_set(data,'{scope}','\"private\"') WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await expect(f.service.create(f.ctx("editor"), input())).rejects.toThrow(
      "SOURCE_DISCLOSURE_REQUIRED",
    );
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("a restrictive parent and its sources participate in the exact output binding", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    const p = await publish(f);
    await f.pool.query(
      "INSERT INTO workflow_document_state(workspace_id,page_id,parent_id,state,revision,data) VALUES($1,'topic','unknown-parent','active',1,'{}')",
      [f.workspaceId],
    );
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
    await expect(f.service.create(f.ctx("editor"), input())).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("legal hold blocks source erasure including audience derivative; release permits exact resource erasure", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  const { OperationsService } = await import("../operations/service"),
    { authorizeInTransaction } = await import("../access/index"),
    { previewErasure, executeErasure } = await import("../operations/erasure");
  try {
    await f.pool.query(
      "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
      [f.workspaceId],
    );
    const p = await publish(f),
      ops = new OperationsService(f.pool, authorizeInTransaction),
      owner = { workspaceId: f.workspaceId, principalId: "fixture-owner" };
    await f.pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'audience-hold','source','source-a','fixture-owner')",
      [f.workspaceId],
    );
    const request = {
      scope: "resource" as const,
      resource: { kind: "source" as const, id: "source-a" },
    };
    const preview = await previewErasure(ops, owner, request);
    expect(preview.counts.workflow_audience_publications).toBe(1);
    await expect(
      executeErasure(ops, owner, {
        ...request,
        previewHash: preview.previewHash,
        confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
      }),
    ).rejects.toThrow("LEGAL_HOLD");
    expect((await f.service.read(f.workspaceId, p.id)).title).toBe("공개 안내");
    await f.pool.query(
      "UPDATE operations_legal_holds SET active=false WHERE workspace_id=$1",
      [f.workspaceId],
    );
    const fresh = await previewErasure(ops, owner, request);
    const receipt = await executeErasure(ops, owner, {
      ...request,
      previewHash: fresh.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    });
    expect(receipt.status).toBe("completed");
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("registration is only claimant eligibility: absent, forged and revoked source-authority attestations deny", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    const p = await f.service.create(f.ctx("editor"), input());
    await expect(
      f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash),
    ).rejects.toThrow("SOURCE_DISCLOSURE_REQUIRED");
    await f.service.disclose(f.ctx("editor"), p.id, p.hash);
    await expect(
      f.service.authorizeDisclosure(f.ctx("editor"), p.id, p.hash),
    ).rejects.toThrow("INDEPENDENT_REVIEW_REQUIRED");
    await expect(
      f.service.review(f.ctx("reviewer"), p.id, p.hash),
    ).rejects.toThrow("SOURCE_DISCLOSURE_REQUIRED");
    await f.service.authorizeDisclosure(f.ctx("reviewer"), p.id, p.hash);
    await f.service.review(f.ctx("reviewer"), p.id, p.hash);
    await f.service.publish(f.ctx("reviewer"), p.id, p.hash);
    const stored = (
      await f.pool.query(
        "SELECT data FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
        [f.workspaceId, p.id],
      )
    ).rows[0].data;
    expect(stored.attestations[0]).toMatchObject({
      sourceId: "source-a",
      claimant: "editor",
      approvedBy: "reviewer",
      mode: "anonymous",
    });
    await f.pool.query(
      "UPDATE workflow_audience_publications SET data=jsonb_set(data,'{attestations,0,sourceHash}','\"forged\"') WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, p.id],
    );
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow(
      "SOURCE_DISCLOSURE_REQUIRED",
    );
    await f.pool.query(
      "UPDATE workflow_audience_publications SET data=$3 WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, p.id, stored],
    );
    await f.pool.query(
      "UPDATE access_team_members SET role='member' WHERE principal_id='reviewer' AND team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$1)",
      [f.workspaceId],
    );
    await expect(f.service.read(f.workspaceId, p.id)).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("site permission alone cannot opt a workspace into optional audiences", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    await f.pool.query(
      "DELETE FROM feature_policies WHERE workspace_id=$1 AND feature='anonymous'",
      [f.workspaceId],
    );
    await expect(f.service.create(f.ctx("editor"), input())).rejects.toThrow(
      "FEATURE_DISABLED",
    );
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("source revocation committed during post-read identity revalidation prevents the response", async () => {
  const f = await setup();
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"company":true}';
  try {
    const p = await publish(f, "company");
    let revalidations = 0;
    const viewer = f.ctx("reader");
    viewer.authorization!.revalidate = async () => {
      if (++revalidations === 2)
        await f.pool.query(
          "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='editor'",
          [f.workspaceId],
        );
    };
    await expect(f.service.read(f.workspaceId, p.id, viewer)).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await f.pool.end();
  }
});

test("signed current erasure ledger scrubs both audience tables in an isolated old backup", async () => {
  const { randomUUID } = await import("node:crypto"),
    { Pool } = await import("pg"),
    { runTestPgTool: run } = await import("../operations/test-pg-tools"),
    { OperationsService } = await import("../operations/service"),
    { authorizeInTransaction } = await import("../access/index"),
    { previewErasure, executeErasure } = await import("../operations/erasure"),
    { captureRecoveryLedger, readRecoveryLedger, secureRestoredDatabase } =
      await import("../operations/recovery");
  const f = await setup(),
    database = "akh_ops_restore_" + randomUUID().replaceAll("-", "");
  let created = false,
    restored: InstanceType<typeof Pool> | undefined;
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"anonymous":true}';
  try {
    await f.pool.query(
      "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
      [f.workspaceId],
    );
    const publication = await publish(f);
    await f.pool.query(
      "UPDATE workflow_audience_publications SET data=data || $3::jsonb WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId, publication.id, JSON.stringify({tokenHash:"historical-invite"})],
    );
    await f.pool.query(
      "INSERT INTO workflow_audience_sessions(workspace_id,id,page_id,publication_id,principal_id,kind,expires_at,data) VALUES($1,'old-guest','topic',$2,'external-only','session',now()+interval '10 minutes',$3)",
      [
        f.workspaceId,
        publication.id,
        { accessToken: "SYNTHETIC_OLD_GUEST_SECRET", subject: "external-only" },
      ],
    );
    await f.pool.query(
      "INSERT INTO workflow_audience_sessions(workspace_id,id,page_id,publication_id,principal_id,kind,expires_at,data) VALUES($1,'pending-guest','topic',$2,'unregistered','login',now()+interval '1 minute',$3)",
      [f.workspaceId, publication.id, { verifier:"SYNTHETIC_PENDING_VERIFIER" }],
    );
    const key = "audience-recovery-key".repeat(4);
    const signing = "independent-audience-signing-key".repeat(4);
    const earlier = readRecoveryLedger(await captureRecoveryLedger(f.pool,key,signing),key,signing);
    const sourceDb = (await f.pool.query("SELECT current_database() AS name"))
        .rows[0].name,
      dump = run(["pg_dump", "-U", "knowledge", "-d", sourceDb, "-Fc"]),
      ops = new OperationsService(f.pool, authorizeInTransaction),
      owner = { workspaceId: f.workspaceId, principalId: "fixture-owner" },
      request = {
        scope: "resource",
        resource: { kind: "source", id: "source-a" },
      },
      preview = await previewErasure(ops, owner, request);
    expect(preview.counts.workflow_audience_publications).toBe(1);
    expect(preview.counts.workflow_audience_sessions).toBe(2);
    await executeErasure(ops, owner, {
      ...request,
      previewHash: preview.previewHash,
      confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
    });
    run(["createdb", "-U", "knowledge", database]);
    created = true;
    run(
      [
        "pg_restore",
        "-U",
        "knowledge",
        "--no-owner",
        "--exit-on-error",
        "-d",
        database,
      ],
      dump,
    );
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = "/" + database;
    restored = new Pool({ connectionString: url.href });
    await secureRestoredDatabase(restored, earlier);
    expect((await restored.query(
      "SELECT id FROM workflow_audience_sessions WHERE workspace_id=$1",[f.workspaceId],
    )).rowCount).toBe(0);
    const preErasure = await restored.query(
      "SELECT data FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
      [f.workspaceId,publication.id],
    );
    expect(preErasure.rows[0].data.draft.text).toBe("승인된 내용입니다.");
    expect(Object.hasOwn(preErasure.rows[0].data,"tokenHash")).toBe(false);
    const sealed = await captureRecoveryLedger(f.pool, key, signing);
    expect(() =>
      readRecoveryLedger(sealed, key, "wrong-signing-key".repeat(5)),
    ).toThrow();
    await secureRestoredDatabase(
      restored,
      readRecoveryLedger(sealed, key, signing),
      undefined,
      true,
    );
    for (const table of [
      "workflow_audience_publications",
      "workflow_audience_sessions",
    ]) {
      const rows = (
        await restored.query(
          `SELECT data FROM ${table} WHERE workspace_id=$1`,
          [f.workspaceId],
        )
      ).rows;
      expect(JSON.stringify(rows)).not.toContain("SYNTHETIC_OLD_GUEST_SECRET");
      expect(JSON.stringify(rows)).not.toContain("external-only");
      expect(JSON.stringify(rows)).not.toContain("승인된 내용입니다.");
    }
    await expect(
      new ControlledAudiences(restored).read(f.workspaceId, publication.id),
    ).rejects.toThrow();
  } finally {
    delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    await restored?.end();
    if (created) run(["dropdb", "-U", "knowledge", database]);
    await f.pool.end();
  }
}, 120000);
