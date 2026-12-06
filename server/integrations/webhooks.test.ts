import { test, expect } from "bun:test";
import { stubEnv, unstubAllEnvs } from "../../tests/support/stubs";
import { createServer } from "node:http";
import { once } from "node:events";
import { fixture } from "../test-support";
import { RuntimeService } from "../runtime/knowledge";
import { createRuntimeHandler } from "../runtime/http";

test("unconfigured inbound endpoint fails closed before cookie authentication", async () => {
  const f = await fixture();
  const server = createServer(
    createRuntimeHandler({
      pool: f.pool,
      service: new RuntimeService(f.pool),
      origin: "http://localhost",
      workspaceId: f.workspaceId,
    }),
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const response = await fetch(
      `http://127.0.0.1:${port}/api/v1/inbound-webhooks/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "WEBHOOK_NOT_CONFIGURED",
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.pool.end();
  }
});

import { createHmac } from "node:crypto";
import { InboundWebhooks, webhookExecutionBindings } from "./webhooks";
import { createRuntimeJobs } from "../jobs/runtime";
import { AccessService, authorizeInTransaction } from "../access/index";
import { adoptFixture, source } from "../test-support";
import { fingerprint } from "../provenance";
import { transaction } from "../database";
import { inventory } from "../retention/inventory";
import { OperationsService } from "../operations/service";
import {
  previewErasure,
  executeErasure,
  replayProductErasure,
} from "../operations/erasure";

const secret = "synthetic-webhook-fixture-secret-32-bytes";
async function setup(mode: "offline" | "model" = "offline") {
  const f = await fixture();
  // The production worker claims globally. This file owns its runner-created UUID DB.
  await f.pool.query(
    "TRUNCATE durable_jobs,durable_schedules,durable_job_stops,durable_budget_days,durable_budget_limits,durable_job_fairness CASCADE",
  );
  await adoptFixture(f.pool, f.workspaceId);
  const owner = { workspaceId: f.workspaceId, principalId: "fixture-owner" };
  const access = new AccessService(f.pool);
  const service = await access.createServicePrincipal(owner, {
    name: "webhook-fixture",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  await f.pool.query(
    "UPDATE access_grants SET role='write' WHERE workspace_id=$1 AND principal_id=$2",
    [f.workspaceId, service.id],
  );
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,$2 FROM resources WHERE workspace_id=$1",
    [f.workspaceId, service.id],
  );
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId],
  );
  const credential = await access.issueServiceCredential(owner, service.id, {
    actions: ["knowledge.read", "changeset.propose"],
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
  });
  const config = {
    id: "fixture",
    workspaceId: f.workspaceId,
    principalId: service.id,
    credentialId: credential.id,
    secret,
    streams: ["source-stream"],
    mode,
  };
  const jobs = createRuntimeJobs(f.pool, new RuntimeService(f.pool), {
    workerCount: 1,
    inboundWebhookBindings: webhookExecutionBindings([config]),
    directoryProviderId: "webhook-synthetic",
    directoryStatus: async (subject) => ({
      ...subject,
      active: true,
      verifiedAt: new Date().toISOString(),
      validUntil: new Date(Date.now() + 10000).toISOString(),
    }),
  });
  const webhooks = new InboundWebhooks(f.pool, jobs, [config]);
  const event = (sequence = 1, eventId = `event-${sequence}`) => ({
    type: "source.ingest.request",
    eventId,
    stream: "source-stream",
    sequence,
    sourceId: "source-a",
    sourceDigest: fingerprint(source),
  });
  const signed = (
    body: unknown,
    timestamp = String(Math.floor(Date.now() / 1000)),
  ) => {
    const bytes = Buffer.from(
      typeof body === "string" ? body : JSON.stringify(body),
    );
    return {
      bytes,
      timestamp,
      signature: `v1=${createHmac("sha256", secret)
        .update(timestamp + ".")
        .update(bytes)
        .digest("hex")}`,
    };
  };
  const receive = (body: unknown) => {
    const s = signed(body);
    return webhooks.receive("fixture", s.bytes, s.timestamp, s.signature);
  };
  return {
    ...f,
    owner,
    jobs,
    webhooks,
    event,
    signed,
    receive,
    service,
    credential,
    config,
  };
}

test("raw byte signature, freshness, strict shape and stream sequence reject without receipts", async () => {
  const f = await setup();
  try {
    const good = f.signed(f.event());
    await expect(
      f.webhooks.receive(
        "fixture",
        Buffer.concat([good.bytes, Buffer.from(" ")]),
        good.timestamp,
        good.signature,
      ),
    ).rejects.toThrow("WEBHOOK_SIGNATURE");
    for (const stamp of [
      "0",
      String(Math.floor(Date.now() / 1000) + 301),
      "1.5",
    ]) {
      const s = f.signed(f.event(), stamp);
      await expect(
        f.webhooks.receive("fixture", s.bytes, s.timestamp, s.signature),
      ).rejects.toThrow("WEBHOOK_TIMESTAMP");
    }
    await expect(
      f.webhooks.receive("fixture", good.bytes, good.timestamp, "v1=invalid"),
    ).rejects.toThrow("WEBHOOK_SIGNATURE");
    await expect(
      f.receive({ ...f.event(), readers: ["everyone"] }),
    ).rejects.toThrow();
    await expect(
      f.receive({ ...f.event(), stream: "untrusted" }),
    ).rejects.toThrow("WEBHOOK_STREAM");
    await expect(f.receive(f.event(2))).rejects.toThrow("WEBHOOK_SEQUENCE");
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM inbound_webhook_receipts WHERE workspace_id=$1",
          [f.workspaceId],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

// Two actual canonical worker runs plus authorization, outbox race and retry round trips.
test("concurrent duplicate creates one proposal and later ordered conflict remains visible", async () => {
  const f = await setup();
  try {
    const results = await Promise.all([
      f.receive(f.event()),
      f.receive(f.event()),
    ]);
    expect(results[0].id).toBe(results[1].id);
    await expect(
      f.receive({ ...f.event(), sourceDigest: "0".repeat(64) }),
    ).rejects.toThrow("WEBHOOK_CONFLICT");
    await expect(f.receive(f.event(1, "new-event"))).rejects.toThrow(
      "WEBHOOK_SEQUENCE",
    );
    await Promise.all([
      f.webhooks.tick(),
      new InboundWebhooks(f.pool, f.jobs, [f.config]).tick(),
    ]);
    await f.webhooks.tick();
    let receipt = (await f.webhooks.list(f.owner)).items[0];
    expect(receipt.state).toBe("submitted");
    expect(receipt.jobId).toBeTruthy();
    await f.receive(f.event(2));
    await f.webhooks.tick();
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::integer n FROM durable_jobs WHERE workspace_id=$1",
          [f.workspaceId],
        )
      ).rows[0].n,
    ).toBe(1);
    await f.jobs.worker.tick();
    await f.webhooks.tick();
    await f.webhooks.tick();
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::integer n FROM durable_jobs WHERE workspace_id=$1",
          [f.workspaceId],
        )
      ).rows[0].n,
    ).toBe(2);
    await f.jobs.worker.tick();
    await f.webhooks.tick();
    receipt = (await f.webhooks.list(f.owner)).items.find(
      (r) => r.id === results[0].id,
    )!;
    expect(receipt.state).toBe("completed");
    expect(
      (
        await f.pool.query(
          "SELECT status,error_code FROM durable_jobs WHERE workspace_id=$1 ORDER BY created_at",
          [f.workspaceId],
        )
      ).rows,
    ).toEqual([
      { status: "succeeded", error_code: null },
      { status: "dead", error_code: "VALIDATION_FAILED" },
    ]);
    expect(
      (
        await f.pool.query("SELECT 1 FROM batches WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await f.pool.query("SELECT 1 FROM publications WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await f.pool.query(
          "SELECT data FROM sources WHERE workspace_id=$1 AND id='source-a'",
          [f.workspaceId],
        )
      ).rows[0].data,
    ).toEqual(source);
    const failed = (await f.webhooks.list(f.owner)).items.find(
      (r) => r.state === "dead",
    )!;
    await f.webhooks.retry(f.owner, failed.id);
    expect(
      (await f.webhooks.list(f.owner)).items.find((r) => r.id === failed.id)
        ?.state,
    ).toBe("submitted");
    expect(
      (
        await f.pool.query("SELECT 1 FROM durable_jobs WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(2);
    const rows = await transaction(f.pool, f.workspaceId, (db) =>
      inventory(db, f.workspaceId),
    );
    expect(rows.some((r) => r.table === "inbound_webhook_receipts")).toBe(true);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
}, 20000);

test("current ACL and credential revocation block queued work and operator retry", async () => {
  const f = await setup();
  try {
    const accepted = await f.receive(f.event());
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id=$2",
      [f.workspaceId, f.service.id],
    );
    await f.webhooks.tick();
    expect((await f.webhooks.list(f.owner)).items[0].state).toBe("dead");
    await expect(f.webhooks.retry(f.owner, accepted.id)).rejects.toThrow();
    await expect(f.webhooks.retry(f.reader, accepted.id)).rejects.toThrow();
    await f.pool.query(
      "INSERT INTO resource_readers VALUES($1,'source','source-a',$2)",
      [f.workspaceId, f.service.id],
    );
    await f.pool.query(
      "UPDATE access_credentials SET revoked=true WHERE id=$1",
      [f.credential.id],
    );
    await expect(f.webhooks.retry(f.owner, accepted.id)).rejects.toThrow();
    expect(
      (
        await f.pool.query("SELECT 1 FROM durable_jobs WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("submission failures back off to dead letter and controlled retry recovers after restart", async () => {
  const f = await setup();
  try {
    const result = await f.receive(f.event());
    const original = f.jobs.submitInteractive;
    f.jobs.submitInteractive = async () => {
      throw Error("synthetic secret must not reach DTO");
    };
    for (let i = 0; i < 3; i++) {
      await f.webhooks.tick();
      await f.pool.query(
        "UPDATE inbound_webhook_receipts SET next_attempt_at=now()-interval '1 second' WHERE workspace_id=$1",
        [f.workspaceId],
      );
    }
    let item = (await f.webhooks.list(f.owner)).items[0];
    expect(item.state).toBe("dead");
    expect(item.attempts).toBe(3);
    expect(JSON.stringify(item)).not.toContain("synthetic secret");
    f.jobs.submitInteractive = original;
    const restarted = new InboundWebhooks(f.pool, f.jobs, [f.config]);
    await restarted.retry(f.owner, result.id);
    await restarted.tick();
    item = (await restarted.list(f.owner)).items[0];
    expect(item.state).toBe("submitted");
    await f.pool.query(
      "UPDATE inbound_webhook_receipts SET state='delivering',lease_until=now()-interval '1 second' WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await restarted.tick();
    expect(
      (
        await f.pool.query("SELECT 1 FROM durable_jobs WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("signed HTTP receipt and source digest failure use mounted runtime paths", async () => {
  const f = await setup();
  const server = createServer(
    createRuntimeHandler({
      pool: f.pool,
      service: new RuntimeService(f.pool),
      jobs: f.jobs,
      webhooks: f.webhooks,
      origin: "http://localhost",
      workspaceId: f.workspaceId,
    }),
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const send = async (body: unknown) => {
      const s = f.signed(body);
      return fetch(base + "/api/v1/inbound-webhooks/fixture", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-akh-timestamp": s.timestamp,
          "x-akh-signature": s.signature,
        },
        body: s.bytes,
      });
    };
    expect(
      (await send({ ...f.event(), sourceDigest: "0".repeat(64) })).status,
    ).toBe(409);
    expect((await send(" ".repeat(9000))).status).toBe(413);
    expect((await send("{")).status).toBe(400);
    const response = await send(f.event());
    expect(response.status).toBe(202);
    expect(JSON.stringify(await response.json())).not.toContain(secret);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("directory outage consumes a bounded attempt budget before submission", async () => {
  const f = await setup();
  try {
    await f.receive(f.event());
    f.jobs.revalidateCredential = async () => {
      throw Error("DIRECTORY_STATUS_UNKNOWN");
    };
    for (let i = 0; i < 3; i++) {
      await f.webhooks.tick();
      await f.pool.query(
        "UPDATE inbound_webhook_receipts SET next_attempt_at=now()-interval '1 second' WHERE workspace_id=$1",
        [f.workspaceId],
      );
    }
    const item = (await f.webhooks.list(f.owner)).items[0];
    expect(item.state).toBe("dead");
    expect(item.attempts).toBe(3);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("policy change and post-submission source revocation never produce a proposal", async () => {
  const f = await setup();
  try {
    await f.receive(f.event());
    await f.pool.query(
      "UPDATE access_spaces SET policy_version=policy_version+1 WHERE workspace_id=$1",
      [f.workspaceId],
    );
    await f.webhooks.tick();
    expect((await f.webhooks.list(f.owner)).items[0]).toMatchObject({
      state: "dead",
      errorCode: "WEBHOOK_POLICY_CHANGED",
    });
    expect(
      (
        await f.pool.query("SELECT 1 FROM durable_jobs WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
  const g = await setup();
  try {
    await g.receive(g.event());
    await g.webhooks.tick();
    await g.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND resource_id='source-a' AND principal_id=$2",
      [g.workspaceId, g.service.id],
    );
    await g.jobs.worker.tick();
    await g.webhooks.tick();
    expect(
      (
        await g.pool.query(
          "SELECT status FROM durable_jobs WHERE workspace_id=$1",
          [g.workspaceId],
        )
      ).rows,
    ).toEqual([{ status: "dead" }]);
    expect((await g.webhooks.list(g.owner)).items[0].state).toBe("dead");
    expect(
      (
        await g.pool.query("SELECT 1 FROM batches WHERE workspace_id=$1", [
          g.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await g.jobs.stop();
    await g.pool.end();
  }
});

test("legal hold blocks receipt erasure and signed recovery replay keeps receipts fenced", async () => {
  const f = await setup();
  try {
    const received = await f.receive(f.event());
    const service = new OperationsService(f.pool, authorizeInTransaction),
      input = { scope: "workspace" as const };
    await f.pool.query(
      "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'hold','workspace',$1,'fixture-owner')",
      [f.workspaceId],
    );
    let preview = await previewErasure(service, f.owner, input);
    await expect(
      executeErasure(service, f.owner, {
        ...input,
        previewHash: preview.previewHash,
        confirm: "ERASE_ENTIRE_WORKSPACE",
      }),
    ).rejects.toThrow("LEGAL_HOLD");
    expect(
      (
        await f.pool.query(
          "SELECT state FROM inbound_webhook_receipts WHERE id=$1",
          [received.id],
        )
      ).rows[0].state,
    ).toBe("pending");
    await f.pool.query(
      "DELETE FROM operations_legal_holds WHERE workspace_id=$1",
      [f.workspaceId],
    );
    preview = await previewErasure(service, f.owner, input);
    expect(
      (
        await executeErasure(service, f.owner, {
          ...input,
          previewHash: preview.previewHash,
          confirm: "ERASE_ENTIRE_WORKSPACE",
        })
      ).status,
    ).toBe("completed");
    expect(
      (
        await f.pool.query(
          "SELECT state,last_error FROM inbound_webhook_receipts WHERE id=$1",
          [received.id],
        )
      ).rows[0],
    ).toEqual({ state: "dead", last_error: "WEBHOOK_ERASED" });
    const db = await f.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "UPDATE inbound_webhook_receipts SET state='pending',last_error=NULL WHERE id=$1",
        [received.id],
      );
      await replayProductErasure(db, f.workspaceId, [], true);
      expect(
        (
          await db.query(
            "SELECT state,last_error FROM inbound_webhook_receipts WHERE id=$1",
            [received.id],
          )
        ).rows[0],
      ).toEqual({ state: "dead", last_error: "WEBHOOK_ERASED" });
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

import * as oidc from "openid-client";
import { OidcAuth, sessionHash } from "../runtime/auth";
test("actual operator OIDC HTTP lists dead letters and retries with CSRF and current source authorization", async () => {
  const f = await setup();
  const provider = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ sub: "fixture-owner", groups: ["owners"] }));
  });
  let handler: ReturnType<typeof createRuntimeHandler>;
  const server = createServer((req, res) => handler(req, res));
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const issuer = `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      config = new oidc.Configuration(
        { issuer, userinfo_endpoint: issuer + "/userinfo" },
        "fixture",
        "synthetic",
      );
    oidc.allowInsecureRequests(config);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const auth = new OidcAuth(f.pool, config, base, f.workspaceId, {
      owners: "editor",
    });
    await f.pool.query(
      "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,'fixture-owner','csrf',now()+interval '1 hour','fixture-owner','synthetic')",
      [sessionHash("webhook-owner"), f.workspaceId],
    );
    handler = createRuntimeHandler({
      pool: f.pool,
      service: new RuntimeService(f.pool),
      auth,
      jobs: f.jobs,
      webhooks: f.webhooks,
      origin: base,
      workspaceId: f.workspaceId,
    });
    const received = await f.receive(f.event());
    const original = f.jobs.submitInteractive;
    f.jobs.submitInteractive = async () => {
      throw Error("synthetic failure");
    };
    for (let i = 0; i < 3; i++) {
      await f.webhooks.tick();
      await f.pool.query(
        "UPDATE inbound_webhook_receipts SET next_attempt_at=now()-interval '1 second' WHERE workspace_id=$1",
        [f.workspaceId],
      );
    }
    f.jobs.submitInteractive = original;
    const headers = {
      cookie: "akh_session=webhook-owner",
      origin: base,
      "content-type": "application/json",
      "x-csrf-token": "csrf",
    };
    let response = await fetch(base + "/api/v1/webhook-receipts", { headers });
    expect(response.status).toBe(200);
    expect((await response.json()).items[0].state).toBe("dead");
    response = await fetch(
      base + `/api/v1/webhook-receipts/${received.id}/retry`,
      {
        method: "POST",
        headers: { ...headers, "x-csrf-token": "invalid" },
        body: "{}",
      },
    );
    expect(response.status).toBe(403);
    response = await fetch(
      base + `/api/v1/webhook-receipts/${received.id}/retry`,
      { method: "POST", headers, body: "{}" },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).state).toBe("pending");
    await f.webhooks.tick();
    expect((await f.webhooks.list(f.owner)).items[0].state).toBe("submitted");
    await f.pool.query(
      "DELETE FROM resource_readers WHERE workspace_id=$1 AND principal_id='fixture-owner' AND kind='source'",
      [f.workspaceId],
    );
    response = await fetch(base + "/api/v1/webhook-receipts", { headers });
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([]);
  } finally {
    server.closeAllConnections();
    provider.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => server.close(() => r())),
      new Promise<void>((r) => provider.close(() => r())),
    ]);
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("unauthorized receipts do not contribute to a visible page or its continuation", async () => {
  const f = await setup();
  try {
    await f.receive(f.event());
    await f.pool.query(
      `INSERT INTO inbound_webhook_receipts
        (workspace_id,id,connection_id,configuration_hash,principal_id,credential_id,stream_hash,event_hash,body_hash,sequence,source_id,source_digest,policy_version,policy_hash,created_at)
      SELECT r.workspace_id,gen_random_uuid(),r.connection_id,r.configuration_hash,r.principal_id,r.credential_id,r.stream_hash,
        'other-'||s, r.body_hash, s, 'hidden-source', r.source_digest,r.policy_version,r.policy_hash,clock_timestamp()
      FROM inbound_webhook_receipts r CROSS JOIN generate_series(2,32) AS s WHERE r.workspace_id=$1`,
      [f.workspaceId],
    );
    const page = await f.webhooks.list(f.owner);
    expect(page.items.map((receipt) => receipt.sourceId)).toEqual(["source-a"]);
    expect(page.nextOffset).toBeNull();
    expect(await f.webhooks.list(f.owner, 1)).toEqual({
      items: [],
      nextOffset: null,
    });
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("source-only erasure follows receipt lineage and unreviewed schema changes fail closed", async () => {
  const f = await setup();
  try {
    const received = await f.receive(f.event());
    await f.pool.query(
      "ALTER TABLE inbound_webhook_receipts ADD COLUMN future_content text",
    );
    try {
      await expect(
        transaction(f.pool, f.workspaceId, (db) =>
          inventory(db, f.workspaceId),
        ),
      ).rejects.toThrow("WEBHOOK_LIFECYCLE_SCHEMA_UNSUPPORTED");
    } finally {
      await f.pool.query(
        "ALTER TABLE inbound_webhook_receipts DROP COLUMN future_content",
      );
    }
    const service = new OperationsService(f.pool, authorizeInTransaction),
      input = {
        scope: "resource" as const,
        resource: { kind: "source" as const, id: "source-a" },
      };
    const preview = await previewErasure(service, f.owner, input);
    expect(
      (
        await executeErasure(service, f.owner, {
          ...input,
          previewHash: preview.previewHash,
          confirm: "ERASE_PREVIEWED_RESOURCE_LINEAGE",
        })
      ).status,
    ).toBe("completed");
    expect(
      (
        await f.pool.query(
          "SELECT state,last_error FROM inbound_webhook_receipts WHERE id=$1",
          [received.id],
        )
      ).rows[0],
    ).toEqual({ state: "dead", last_error: "WEBHOOK_ERASED" });
    await f.webhooks.tick();
    await expect(f.receive(f.event())).rejects.toThrow();
    expect(
      (
        await f.pool.query("SELECT 1 FROM durable_jobs WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("feature-policy revision without space-version change fences queued receipt", async () => {
  const f = await setup();
  try {
    await f.receive(f.event());
    await f.pool.query(
      "INSERT INTO feature_policies VALUES($1,'ingest',true,1)",
      [f.workspaceId],
    );
    await f.webhooks.tick();
    expect((await f.webhooks.list(f.owner)).items[0]).toMatchObject({
      state: "dead",
      errorCode: "WEBHOOK_POLICY_CHANGED",
    });
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});

// No actual model destination is configured or contacted in this synthetic case.
test("model mode reports its configuration failure without offline fallback or publication", async () => {
  stubEnv("AGENT_KNOWLEDGE_HUB_LLM_BASE_URL", "");
  const f = await setup("model");
  try {
    const modelHooks = f.webhooks;
    const signed = f.signed(f.event());
    await modelHooks.receive(
      "fixture",
      signed.bytes,
      signed.timestamp,
      signed.signature,
    );
    await modelHooks.tick();
    await f.jobs.worker.tick();
    await modelHooks.tick();
    const item = (await modelHooks.list(f.owner)).items[0];
    expect(item.state).toBe("dead");
    expect(item.errorCode).toMatch(/MODEL_POLICY_CHANGED/);
    expect(
      (
        await f.pool.query("SELECT 1 FROM batches WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await f.pool.query("SELECT 1 FROM publications WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
    unstubAllEnvs();
  }
});

test("a worker restarted without the connection cannot execute an already submitted receipt", async () => {
  const f = await setup();
  const restarted = createRuntimeJobs(f.pool, new RuntimeService(f.pool), {
    workerCount: 1,
    directoryProviderId: "webhook-synthetic",
    directoryStatus: async (subject) => ({
      ...subject,
      active: true,
      verifiedAt: new Date().toISOString(),
      validUntil: new Date(Date.now() + 10000).toISOString(),
    }),
  });
  try {
    await f.receive(f.event());
    await f.webhooks.tick();
    const receipt = (await f.webhooks.list(f.owner)).items[0];
    expect(receipt.state).toBe("submitted");
    await restarted.worker.tick();
    expect(
      (
        await f.pool.query(
          "SELECT status,error_code FROM durable_jobs WHERE id=$1",
          [receipt.jobId],
        )
      ).rows[0],
    ).toMatchObject({
      status: "dead",
      error_code: "WEBHOOK_POLICY_CHANGED",
    });
    expect(
      (
        await f.pool.query("SELECT 1 FROM batches WHERE workspace_id=$1", [
          f.workspaceId,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(f.jobs.jobs.retry(f.owner, receipt.jobId!)).rejects.toThrow(
      "WEBHOOK_RETRY_REQUIRED",
    );
  } finally {
    await restarted.stop();
    await f.jobs.stop();
    await f.pool.end();
  }
});

test("the bounded receipt inventory preserves source lineage independently of product history capacity", async () => {
  const f = await setup();
  try {
    await f.receive(f.event());
    await f.pool.query(
      `INSERT INTO inbound_webhook_receipts
        (workspace_id,id,connection_id,configuration_hash,principal_id,credential_id,stream_hash,event_hash,body_hash,sequence,source_id,source_digest,policy_version,policy_hash)
      SELECT r.workspace_id,gen_random_uuid(),r.connection_id,r.configuration_hash,r.principal_id,r.credential_id,r.stream_hash,
        'sample-'||s, r.body_hash, s, r.source_id, r.source_digest,r.policy_version,r.policy_hash
      FROM inbound_webhook_receipts r CROSS JOIN generate_series(2,10000) AS s WHERE r.workspace_id=$1`,
      [f.workspaceId],
    );
    const rows = await transaction(f.pool, f.workspaceId, (db) =>
      inventory(db, f.workspaceId),
    );
    const receipts = rows.filter(
      (row) => row.table === "inbound_webhook_receipts",
    );
    expect(receipts).toHaveLength(10000);
    expect(receipts[0].data).toMatchObject({
      source_id: "source-a",
      job_id: null,
    });
    expect(receipts[0].data).not.toHaveProperty("configuration_hash");
    expect(
      rows.some((row) => row.table === "sources" && row.data.id === "source-a"),
    ).toBe(true);
  } finally {
    await f.jobs.stop();
    await f.pool.end();
  }
});
