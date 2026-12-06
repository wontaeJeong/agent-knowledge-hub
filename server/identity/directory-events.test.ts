import { createServer, type Server, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import * as oidc from "openid-client";
import { afterEach, expect, test, spyOn } from "bun:test";
import { fixture } from "../test-support";
import {
  bootstrapAccess,
  syncIdentity,
  effectiveAccess,
  authorizeActionDb,
} from "../access/index";
import { OidcAuth, sessionHash } from "../runtime/auth";
import { RuntimeService } from "../runtime/knowledge";
import { createRuntimeHandler } from "../runtime/http";
import { createIdentityRuntime } from "./runtime";
import {
  initializeSessionPolicy,
  identityTransaction,
  assertSessionPolicy,
} from "./sessions";
import {
  DirectoryAuthority,
  syncDirectoryMemberships,
  projectDirectoryMemberships,
  denyGroupMembership,
  setManualGroupMembership,
} from "./directory";
import { inventory } from "../retention/inventory";
import { revokeHistoricalAuthority } from "../operations/current-policy";
import { DirectoryEvents } from "./directory-events";
import { RuntimeIdentityAuthority } from "../jobs/identity";
import { OperationsService } from "../operations/service";
import {
  previewErasure,
  executeErasure,
  replayProductErasure,
} from "../operations/erasure";
import {
  captureRecoveryLedger,
  readRecoveryLedger,
} from "../operations/recovery";
import { authorizeInTransaction, AccessService } from "../access/index";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function host() {
  const f = await fixture();
  cleanup.push(() => f.pool.end());
  const issuer = "https://directory.example/" + f.workspaceId;
  const provider = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        sub: req.headers.authorization?.slice(7),
        groups: ["admitted"],
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  cleanup.push(() => new Promise<void>((r) => provider.close(() => r())));
  const config = new oidc.Configuration(
    {
      issuer,
      userinfo_endpoint: `http://127.0.0.1:${(provider.address() as { port: number }).port}/userinfo`,
    },
    "client",
    "synthetic",
  );
  oidc.allowInsecureRequests(config);
  const owner = await syncIdentity(f.pool, { issuer, subject: "owner" });
  await bootstrapAccess(f.pool, {
    spaces: [
      {
        workspaceId: f.workspaceId,
        team: { slug: f.workspaceId, name: "Directory event fixture" },
        owners: [{ principalId: owner }],
        grants: [],
        reviewers: [],
      },
    ],
  });
  const namespaceId = (
    await f.pool.query(
      "SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",
      [f.workspaceId],
    )
  ).rows[0].namespace_id;
  const groupId = randomUUID();
  await f.pool.query(
    "INSERT INTO access_groups(id,team_id,name) VALUES($1,$2,$1)",
    [groupId, namespaceId],
  );
  const keys = generateKeyPairSync("ed25519");
  const connectionId = "event-" + f.workspaceId;
  const authority = {
    key: connectionId,
    issuer,
    providerId: "signed-fixture",
    namespaceId,
    workspaceId: f.workspaceId,
    publicKey: keys.publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
    admissionGroup: "admitted",
    groups: [{ externalGroupId: "writers", groupId }],
  };
  const identity = createIdentityRuntime(f.pool, {
    directoryEventAuthorities: [authority],
  });
  const auth = new OidcAuth(
    f.pool,
    config,
    "http://localhost",
    f.workspaceId,
    { admitted: "reader" },
    identity.authOptions,
  );
  const server: Server = createServer(
    createRuntimeHandler({
      pool: f.pool,
      service: new RuntimeService(f.pool),
      auth,
      workspaceId: f.workspaceId,
      origin: "http://localhost",
      identityServices: identity.httpServices,
    }),
  ).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const raw = randomUUID(),
    sessionId = sessionHash(raw);
  await f.pool.query(
    "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,$3,'csrf','owner','owner',clock_timestamp()+interval '1 hour')",
    [sessionId, f.workspaceId, owner],
  );
  await initializeSessionPolicy(f.pool, {
    sessionId,
    workspaceId: f.workspaceId,
    principalId: owner,
  });
  async function operator(path: string, method = "GET", body?: unknown) {
    const res = await fetch(
      base +
        "/api/v1/identity/directory-events/" +
        path.replace("synthetic", connectionId),
      {
        method,
        headers: {
          cookie: "akh_session=" + raw,
          origin: "http://localhost",
          "x-csrf-token": "csrf",
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    return { status: res.status, body: await res.json() };
  }
  const event = (sequence: number, changes: Record<string, unknown> = {}) => ({
    version: 1,
    connectionId,
    issuer,
    providerId: "signed-fixture",
    namespaceId,
    eventId: randomUUID(),
    sequence,
    issuedAt: new Date().toISOString(),
    subject: "person",
    active: true,
    groups: ["admitted", "writers"],
    ...changes,
  });
  async function deliver(
    data: Record<string, unknown>,
    privateKey = keys.privateKey,
  ) {
    const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
    const signature = sign(
      null,
      Buffer.from("akh-directory-event-v1\n" + payload),
      privateKey,
    ).toString("base64url");
    const res = await fetch(base + "/api/v1/directory-events/" + connectionId, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload, signature }),
    });
    return { status: res.status, body: await res.json() };
  }
  return {
    ...f,
    namespaceId,
    groupId,
    issuer,
    owner,
    identity,
    operator,
    event,
    deliver,
    base,
    keys,
    connectionId,
    auth,
    authority,
  };
}
test("native signed directory events require owner activation and create one canonical human with member-only admission", async () => {
  const f = await host();
  expect(
    (
      await f.operator("synthetic", "PUT", {
        expectedRevision: 0,
        active: true,
      })
    ).status,
  ).toBe(200);
  const data = f.event(1),
    result = await f.deliver(data);
  expect(result.status).toBe(202);
  const p = (
    await f.pool.query(
      "SELECT * FROM access_principals WHERE issuer=$1 AND subject=$2",
      [f.issuer, "person"],
    )
  ).rows[0];
  expect(p.id).toBe(sessionHash(f.issuer + "\0person"));
  expect(p.kind).toBe("human");
  expect(p.active).toBe(true);
  expect(p.team_create).toBe(false);
  expect(
    (
      await f.pool.query(
        "SELECT role FROM access_team_members WHERE team_id=$1 AND principal_id=$2",
        [f.namespaceId, p.id],
      )
    ).rows,
  ).toEqual([{ role: "member" }]);
  expect(
    (
      await f.pool.query(
        "SELECT * FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, p.id],
      )
    ).rowCount,
  ).toBe(1);
  expect((await f.deliver(data)).body).toMatchObject({ status: "duplicate" });
  expect(
    (
      await f.pool.query(
        "SELECT id FROM access_principals WHERE issuer=$1 AND subject=$2",
        [f.issuer, "person"],
      )
    ).rowCount,
  ).toBe(1);
});

test("ordered stream rejects gaps, ties and event-id mutations; authentic retries are idempotent across service reconstruction", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  const second = f.event(2, { subject: "second" });
  expect((await f.deliver(second)).body).toMatchObject({
    status: "rejected",
    code: "DIRECTORY_EVENT_SEQUENCE",
  });
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_principals WHERE issuer=$1 AND subject=$2",
        [f.issuer, "second"],
      )
    ).rowCount,
  ).toBe(0);
  const first = f.event(1);
  const results = await Promise.all([f.deliver(first), f.deliver(first)]);
  expect(results.map((r) => r.body.status).sort()).toEqual([
    "applied",
    "duplicate",
  ]);
  expect((await f.deliver({ ...first, active: false })).body.code).toBe(
    "DIRECTORY_EVENT_CONFLICT",
  );
  expect((await f.deliver(f.event(1, { subject: "tie" }))).body.code).toBe(
    "DIRECTORY_EVENT_SEQUENCE",
  );
  expect((await f.deliver(second)).body.status).toBe("applied");
  expect((await f.operator("synthetic")).body.connection.last_sequence).toBe(
    "2",
  );
  const payload = Buffer.from(JSON.stringify(second)).toString("base64url");
  const signature = sign(
    null,
    Buffer.from("akh-directory-event-v1\n" + payload),
    f.keys.privateKey,
  ).toString("base64url");
  expect(
    await new DirectoryEvents(f.pool, [f.authority]).receive(f.connectionId, {
      payload,
      signature,
    }),
  ).toMatchObject({ status: "duplicate" });
  expect(
    (
      await f.deliver(
        f.event(3, {
          subject: "second",
          displayName: "Updated synthetic profile",
        }),
      )
    ).body.status,
  ).toBe("applied");
  expect(
    (
      await f.pool.query(
        "SELECT data->>'name' AS name FROM access_audit WHERE operation='legacy.principal.name' AND target_id=$1 ORDER BY id DESC LIMIT 1",
        [sessionHash(f.issuer + "\0second")],
      )
    ).rows[0].name,
  ).toBe("Updated synthetic profile");
});

test("removal from the admission group revokes the bound subject and advances the stream", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
  await f.deliver(f.event(1));
  const who = sessionHash(f.issuer + "\0person");
  await f.pool.query(
    "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour','person','fixture')",
    [randomUUID(), f.workspaceId, who],
  );
  expect((await f.deliver(f.event(2, {groups:[]}))).body.status).toBe("applied");
  expect((await f.pool.query("SELECT 1 FROM runtime_sessions WHERE principal_id=$1", [who])).rowCount).toBe(0);
  expect((await f.pool.query(
    "SELECT active FROM access_team_members WHERE team_id=$1 AND principal_id=$2",
    [f.namespaceId, who],
  )).rows).toEqual([{active:false}]);
  expect((await f.deliver(f.event(3, {subject:"next"}))).body.status).toBe("applied");
});

test("a first negative event cannot claim or disable a person outside the connection", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
  const subject = "another-namespace";
  const who = sessionHash(f.issuer + "\0" + subject);
  await f.pool.query(
    "INSERT INTO access_principals(id,kind,issuer,subject,active) VALUES($1,'human',$2,$3,true)",
    [who, f.issuer, subject],
  );
  expect((await f.deliver(f.event(1, {subject, active:false, groups:[]}))).body.code).toBe("DIRECTORY_ADMISSION_REQUIRED");
  expect((await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [who])).rows).toEqual([{active:true}]);
  expect((await f.pool.query("SELECT 1 FROM identity_event_subjects WHERE principal_id=$1", [who])).rowCount).toBe(0);
});

test("current Owner can deactivate after automatic group policy drifts", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
  await f.deliver(f.event(1));
  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,group_id,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), f.workspaceId, f.groupId],
  );
  expect((await f.operator("synthetic", "PUT", {expectedRevision:1, active:false})).status).toBe(200);
  expect((await f.pool.query(
    "SELECT active FROM identity_event_connections WHERE id=$1", [f.connectionId],
  )).rows).toEqual([{active:false}]);
});

test("a released historical snapshot cannot restart an unrecorded provider sequence", async () => {
  const f = await host();
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "INSERT INTO operations_recovery_releases(id,backup_id,source_database,source_system_identifier,policy_hash,preview_hash,operator_id,status) VALUES('restore-binding','fixture','fixture','1','fixture','fixture','fixture','previewed')",
    );
    await db.query("COMMIT");
    const activation = await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
    expect(activation.body.code).toBe("DIRECTORY_RECOVERY_BLOCKED");
  } finally {
    await db.query("DELETE FROM operations_recovery_releases WHERE id='restore-binding'");
    db.release();
  }
});

test("a held directory Owner does not count as the other acting Owner of a second team", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
  await f.deliver(f.event(1, {subject:"first-owner"}));
  await f.deliver(f.event(2, {subject:"second-owner"}));
  const first = sessionHash(f.issuer + "\0first-owner");
  const second = sessionHash(f.issuer + "\0second-owner");
  const spaces = [[first], [first, second]].map((owners) => {
    const workspaceId = randomUUID();
    return {
      workspaceId, team: {slug:workspaceId, name:"Synthetic second team"},
      owners:owners.map(principalId => ({principalId})), grants:[], reviewers:[],
    };
  });
  for (const space of spaces) await f.pool.query("INSERT INTO workspaces VALUES($1)", [space.workspaceId]);
  await bootstrapAccess(f.pool, {spaces});
  expect((await f.deliver(f.event(3, {subject:"first-owner",active:false}))).body.code).toBe("LAST_OWNER");
  expect((await f.deliver(f.event(4, {subject:"second-owner",active:false}))).body.code).toBe("LAST_OWNER");
  expect((await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [second])).rows).toEqual([{active:true}]);
});

test("removal from an automatic group preserves a separate manual grant to the same group", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", {expectedRevision:0, active:true});
  await f.deliver(f.event(1));
  const who = sessionHash(f.issuer + "\0person");
  await f.pool.query("INSERT INTO identity_manual_group_members VALUES($1,$2)", [f.groupId, who]);
  expect((await f.deliver(f.event(2, {groups:["admitted"]}))).body.status).toBe("applied");
  const keep = await f.pool.query(
    "SELECT 1 FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
    [f.groupId, who],
  );
  expect(keep.rowCount).toBe(1);
});
test("signature, binding, freshness, strict schema and transport limits fail before admission", async () => {
  const f = await host();
  expect((await f.deliver(f.event(1))).body.code).toBe(
    "DIRECTORY_CONNECTION_DISABLED",
  );
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  expect(
    (await f.deliver(f.event(1), generateKeyPairSync("ed25519").privateKey))
      .status,
  ).toBe(401);
  for (const changes of [
    { issuer: "https://evil.example" },
    { namespaceId: randomUUID() },
    { providerId: "other" },
  ])
    expect((await f.deliver(f.event(1, changes))).body.code).toBe(
      "DIRECTORY_IDENTITY_CONFLICT",
    );
  expect((await f.deliver(f.event(1, { principalId: f.owner }))).status).toBe(
    400,
  );
  expect((await f.deliver(f.event(1, { groups: [] }))).body.code).toBe(
    "DIRECTORY_ADMISSION_REQUIRED",
  );
  expect(
    (await f.deliver(f.event(1, { issuedAt: "2020-01-01T00:00:00.000Z" }))).body
      .code,
  ).toBe("DIRECTORY_EVENT_STALE");
  expect(
    (await f.deliver(f.event(1, { issuedAt: "2099-01-01T00:00:00.000Z" }))).body
      .code,
  ).toBe("DIRECTORY_EVENT_STALE");
  const big = await fetch(
    f.base + "/api/v1/directory-events/" + f.connectionId,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: "a".repeat(40000), signature: "x" }),
    },
  );
  expect(big.status).toBe(413);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_principals WHERE issuer=$1 AND subject=$2",
        [f.issuer, "person"],
      )
    ).rowCount,
  ).toBe(0);
});
test("disable atomically revokes human sessions, scoped/device credentials and sponsored service execution; newer admission never revives them", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const principal = sessionHash(f.issuer + "\0person"),
    raw = randomUUID(),
    sid = sessionHash(raw),
    service = randomUUID(),
    credential = randomUUID(),
    execution = randomUUID();
  await f.pool.query(
    "INSERT INTO access_principals(id,kind) VALUES($1,'service')",
    [service],
  );
  await f.pool.query(
    "INSERT INTO access_service_accounts(principal_id,namespace_id,name,sponsor_id,expires_at) VALUES($1,$2,'synthetic',$3,clock_timestamp()+interval '1 hour')",
    [service, f.namespaceId, principal],
  );
  for (const [id, who] of [
    [credential, principal],
    [execution, service],
  ])
    await f.pool.query(
      "INSERT INTO access_credentials(id,hash,principal_id,workspace_id,actions,expires_at) VALUES($1,$2,$3,$4,ARRAY['knowledge.read'],clock_timestamp()+interval '1 hour')",
      [id, sessionHash(id), who, f.workspaceId],
    );
  await f.pool.query(
    "INSERT INTO runtime_execution_grants(credential_id,workspace_id,principal_id,operation,payload_hash,page_ids,source_ids,request_key,timeout_ms,created_at,expires_at) VALUES($1,$2,$3,'query','hash','{}','{}','synthetic',3600000,clock_timestamp(),clock_timestamp()+interval '30 minutes')",
    [execution, f.workspaceId, service],
  );
  await f.pool.query(
    "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,$3,'csrf','person','person',clock_timestamp()+interval '1 hour')",
    [sid, f.workspaceId, principal],
  );
  await initializeSessionPolicy(f.pool, {
    sessionId: sid,
    workspaceId: f.workspaceId,
    principalId: principal,
  });
  const device = randomUUID(),
    key = randomUUID();
  await f.pool.query(
    "INSERT INTO agent_device_clients(id,workspace_id,principal_id,name) VALUES($1,$2,$3,'synthetic')",
    [device, f.workspaceId, principal],
  );
  await f.pool.query(
    "INSERT INTO agent_api_keys(id,workspace_id,principal_id,device_client_id,name,token_hash,suffix,scope,expires_at) VALUES($1,$2,$3,$4,'synthetic',$5,'fixture','read',clock_timestamp()+interval '1 hour')",
    [key, f.workspaceId, principal, device, sessionHash(key)],
  );
  const disable = f.event(2, { active: false, groups: [] });
  expect((await f.deliver(disable)).body.status).toBe("applied");
  expect(
    (
      await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
        principal,
      ])
    ).rows[0].active,
  ).toBe(false);
  await expect(
    identityTransaction(f.pool, (db) =>
      assertSessionPolicy(db, {
        sessionId: sid,
        workspaceId: f.workspaceId,
        principalId: principal,
      }),
    ),
  ).rejects.toThrow("UNAUTHENTICATED");
  expect(
    (
      await f.pool.query(
        "SELECT revoked FROM access_credentials WHERE id=ANY($1::text[])",
        [[credential, execution]],
      )
    ).rows,
  ).toEqual([{ revoked: true }, { revoked: true }]);
  expect(
    (
      await f.pool.query(
        "SELECT revoked FROM runtime_execution_grants WHERE credential_id=$1",
        [execution],
      )
    ).rows[0].revoked,
  ).toBe(true);
  await expect(
    new AccessService(f.pool).authenticateCredential(credential),
  ).rejects.toThrow("UNAUTHENTICATED");
  const executionIdentity = new RuntimeIdentityAuthority(f.pool, {});
  await expect(
    identityTransaction(f.pool, (db) =>
      executionIdentity.resolve(db, {
        workspaceId: f.workspaceId,
        principalId: service,
        credentialId: execution,
      }),
    ),
  ).rejects.toThrow("CREDENTIAL_REVOKED");
  expect(
    (
      await f.pool.query(
        "SELECT revoked_at IS NOT NULL AS revoked FROM agent_api_keys WHERE id=$1",
        [key],
      )
    ).rows[0].revoked,
  ).toBe(true);
  expect((await f.deliver(f.event(1))).body.code).toBe(
    "DIRECTORY_EVENT_SEQUENCE",
  );
  expect((await f.deliver(f.event(3))).body.status).toBe("applied");
  expect(
    (
      await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
        principal,
      ])
    ).rows[0].active,
  ).toBe(true);
  expect(
    (await f.pool.query("SELECT 1 FROM runtime_sessions WHERE id=$1", [sid]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await f.pool.query("SELECT revoked FROM access_credentials WHERE id=$1", [
        credential,
      ])
    ).rows[0].revoked,
  ).toBe(true);
});
test("removal tombstones override old and newly verified UserInfo, even absent canonical rows; manual denials survive new adds", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const principal = sessionHash(f.issuer + "\0person");
  await f.pool.query(
    "INSERT INTO identity_directory_bindings(id,issuer,external_group_id,group_id,approved_by) VALUES($1,$2,'writers',$3,$4)",
    [randomUUID(), f.issuer, f.groupId, f.owner],
  );
  const authority = new DirectoryAuthority({
    issuer: f.issuer,
    maxAgeSeconds: 60,
    fetchVerifiedUserInfo: async () => ({
      issuer: f.issuer,
      subject: "person",
      groups: ["writers"],
    }),
  });
  const old = await authority.verify("person");
  await identityTransaction(f.pool, async (db) => {
    await db.query("SELECT set_config('akh.identity_projection','on',true)");
    await db.query("DELETE FROM access_group_members WHERE principal_id=$1", [
      principal,
    ]);
  });
  expect(
    (await f.deliver(f.event(2, { groups: ["admitted"] }))).body.status,
  ).toBe("applied");
  await expect(
    identityTransaction(f.pool, (db) => syncDirectoryMemberships(db, old)),
  ).rejects.toThrow("STALE_DIRECTORY_PROOF");
  const appliedAt = (
    await f.pool.query(
      "SELECT max(at) AS at FROM identity_event_receipts WHERE connection_id=$1 AND status='applied'",
      [f.connectionId],
    )
  ).rows[0].at.getTime();
  await new Promise((r) =>
    setTimeout(r, Math.max(0, appliedAt - Date.now() + 3)),
  );
  const fresh = await authority.verify("person");
  await identityTransaction(f.pool, (db) =>
    syncDirectoryMemberships(db, fresh),
  );
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, principal],
      )
    ).rowCount,
  ).toBe(0);
  await identityTransaction(f.pool, (db) =>
    denyGroupMembership(db, f.groupId, principal),
  );
  expect((await f.deliver(f.event(3))).body.status).toBe("applied");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM identity_group_denies WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, principal],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, principal],
      )
    ).rowCount,
  ).toBe(0);
});
test("last Owner, current approver and group policy changes fail closed with inspectable retry receipts", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });

  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,group_id,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), f.workspaceId, f.groupId],
  );
  expect((await f.deliver(f.event(1))).body.code).toBe(
    "DIRECTORY_GROUP_POLICY_CHANGED",
  );
  await f.pool.query(
    "UPDATE access_grants SET revoked=true WHERE group_id=$1",
    [f.groupId],
  );
  await f.pool.query(
    "UPDATE access_team_members SET role='member' WHERE team_id=$1 AND principal_id=$2",
    [f.namespaceId, f.owner],
  );
  expect((await f.deliver(f.event(1))).body.code).toBe(
    "DIRECTORY_OWNER_REQUIRED",
  );
  expect(
    (
      await f.operator("synthetic", "PUT", {
        expectedRevision: 1,
        active: true,
      })
    ).status,
  ).toBe(403);
});
test("manual principal and team revocation are not reenabled by a later event", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const principal = sessionHash(f.issuer + "\0person");
  await f.pool.query(
    "UPDATE access_team_members SET active=false WHERE team_id=$1 AND principal_id=$2",
    [f.namespaceId, principal],
  );
  await f.deliver(f.event(2, { active: false, groups: [] }));
  await f.deliver(f.event(3));
  expect(
    (
      await f.pool.query(
        "SELECT active FROM access_team_members WHERE team_id=$1 AND principal_id=$2",
        [f.namespaceId, principal],
      )
    ).rows[0].active,
  ).toBe(false);
  await f.pool.query("UPDATE access_principals SET active=false WHERE id=$1", [
    principal,
  ]);
  expect((await f.deliver(f.event(4))).body.code).toBe("DIRECTORY_MANUAL_DENY");
  expect(
    (
      await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
        principal,
      ])
    ).rows[0].active,
  ).toBe(false);
});
test("transaction failure never acknowledges or advances partially disabled identity; same event retries after repair", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const principal = sessionHash(f.issuer + "\0person");
  await f.pool.query(
    `CREATE FUNCTION event_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.principal_id='${principal}' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER event_test_failure BEFORE UPDATE ON identity_event_memberships FOR EACH ROW EXECUTE FUNCTION event_test_failure()`,
  );
  const disable = f.event(2, { active: false, groups: [] });
  try {
    expect((await f.deliver(disable)).body).toMatchObject({
      status: "rejected",
      code: "DIRECTORY_EVENT_UNAVAILABLE",
    });
    expect(
      (
        await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
          principal,
        ])
      ).rows[0].active,
    ).toBe(true);
    expect((await f.operator("synthetic")).body.connection.last_sequence).toBe(
      "1",
    );
  } finally {
    await f.pool.query(
      "DROP TRIGGER event_test_failure ON identity_event_memberships; DROP FUNCTION event_test_failure()",
    );
  }
  expect((await f.deliver(disable)).body.status).toBe("applied");
});
test("exact control inventory accepts event metadata and rejects extra content columns; recovery cannot reactivate a restored stream", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await expect(inventory(db, f.workspaceId)).resolves.toBeDefined();
    for (const table of [
      "identity_event_connections",
      "identity_event_subjects",
      "identity_event_memberships",
      "identity_event_receipts",
    ]) {
      await db.query(
        `ALTER TABLE ${table} ADD COLUMN future_private_body text`,
      );
      await expect(inventory(db, f.workspaceId)).rejects.toThrow(
        "RETENTION_GRAPH_UNSUPPORTED",
      );
      await db.query(`ALTER TABLE ${table} DROP COLUMN future_private_body`);
    }
    await revokeHistoricalAuthority(db);
    expect(
      (
        await db.query(
          "SELECT active,recovery_blocked FROM identity_event_connections WHERE id=$1",
          [f.connectionId],
        )
      ).rows[0],
    ).toEqual({ active: false, recovery_blocked: true });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("last Owner disable retains canonical ownership but commits held fence and revocations before 409; older re-enable cannot restore access", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  const disable = f.event(1, { subject: "owner", active: false, groups: [] });
  expect((await f.deliver(disable)).body).toMatchObject({
    status: "rejected",
    code: "LAST_OWNER",
  });
  expect(
    (
      await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
        f.owner,
      ])
    ).rows[0].active,
  ).toBe(true);
  expect(
    (
      await f.pool.query(
        "SELECT role,active FROM access_team_members WHERE team_id=$1 AND principal_id=$2",
        [f.namespaceId, f.owner],
      )
    ).rows[0],
  ).toEqual({ role: "owner", active: true });
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM runtime_sessions WHERE principal_id=$1",
        [f.owner],
      )
    ).rowCount,
  ).toBe(0);
  await expect(
    syncIdentity(f.pool, { issuer: f.issuer, subject: "owner" }),
  ).rejects.toThrow("UNAUTHENTICATED");
  await expect(
    effectiveAccess(f.pool, {
      workspaceId: f.workspaceId,
      principalId: f.owner,
    }),
  ).rejects.toThrow("UNAUTHENTICATED");
  expect(
    (await f.deliver({ ...disable, active: true, groups: ["admitted"] })).body
      .status,
  ).toBe("rejected");
  expect(
    (
      await f.pool.query(
        "SELECT active FROM identity_event_subjects WHERE principal_id=$1",
        [f.owner],
      )
    ).rows[0].active,
  ).toBe(false);
  expect(
    (
      await f.pool.query(
        "SELECT last_sequence FROM identity_event_connections WHERE id=$1",
        [f.connectionId],
      )
    ).rows[0].last_sequence,
  ).toBe("1");
});

test("existing foreign identity/service records cannot be taken over, and configured group namespace must remain exact", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  const target = sessionHash(f.issuer + "\0person");
  await f.pool.query(
    "INSERT INTO access_principals(id,kind) VALUES($1,'service')",
    [target],
  );
  expect((await f.deliver(f.event(1))).body.code).toBe(
    "DIRECTORY_IDENTITY_CONFLICT",
  );
  expect(
    (
      await f.pool.query(
        "SELECT kind,issuer FROM access_principals WHERE id=$1",
        [target],
      )
    ).rows[0],
  ).toEqual({ kind: "service", issuer: null });
  const other = await syncIdentity(f.pool, {
    issuer: "https://other.example/" + f.workspaceId,
    subject: "other",
  });
  const elsewhere = randomUUID();
  await f.pool.query(
    "INSERT INTO access_namespaces(id,kind,slug,name,owner_id) VALUES($1,'personal',$1,'Elsewhere',$2)",
    [elsewhere, other],
  );
  await f.pool.query("UPDATE access_groups SET team_id=$2 WHERE id=$1", [
    f.groupId,
    elsewhere,
  ]);
  expect((await f.deliver(f.event(1, { subject: "new" }))).body.code).toBe(
    "DIRECTORY_GROUP_POLICY_CHANGED",
  );
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_principals WHERE issuer=$1 AND subject=$2",
        [f.issuer, "new"],
      )
    ).rowCount,
  ).toBe(0);
});
test("server configuration removal/change retires existing stream contribution before accepting any stale identity", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  await new DirectoryEvents(f.pool, [f.authority]).reconcileConfiguration();
  expect(
    (
      await f.pool.query(
        "SELECT active FROM identity_event_connections WHERE id=$1",
        [f.connectionId],
      )
    ).rows[0].active,
  ).toBe(true);
  await new DirectoryEvents(f.pool, []).reconcileConfiguration();
  expect(
    (
      await f.pool.query(
        "SELECT active FROM identity_event_connections WHERE id=$1",
        [f.connectionId],
      )
    ).rows[0].active,
  ).toBe(false);
  const principal = sessionHash(f.issuer + "\0person");
  await expect(
    effectiveAccess(f.pool, {
      workspaceId: f.workspaceId,
      principalId: principal,
    }),
  ).rejects.toThrow("UNAUTHENTICATED");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_group_members WHERE group_id=$1",
        [f.groupId],
      )
    ).rowCount,
  ).toBe(0);
});
test("workspace erasure respects hold and retires exact directory authority; signed erasure ledger replay cannot revive it", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  await f.pool.query(
    "INSERT INTO resource_readers SELECT workspace_id,kind,id,$2 FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",
    [f.workspaceId, f.owner],
  );
  const ctx = { workspaceId: f.workspaceId, principalId: f.owner },
    service = new OperationsService(f.pool, authorizeInTransaction),
    input = { scope: "workspace" as const };
  await f.pool.query(
    "INSERT INTO operations_legal_holds(workspace_id,id,resource_kind,resource_id,placed_by) VALUES($1,'directory-hold','workspace',$1,$2)",
    [f.workspaceId, f.owner],
  );
  let preview = await previewErasure(service, ctx, input);
  await expect(
    executeErasure(service, ctx, {
      ...input,
      previewHash: preview.previewHash,
      confirm: "ERASE_ENTIRE_WORKSPACE",
    }),
  ).rejects.toThrow("LEGAL_HOLD");
  expect(
    (
      await f.pool.query(
        "SELECT active FROM identity_event_connections WHERE id=$1",
        [f.connectionId],
      )
    ).rows[0].active,
  ).toBe(true);
  await f.pool.query(
    "DELETE FROM operations_legal_holds WHERE workspace_id=$1 AND id='directory-hold'",
    [f.workspaceId],
  );
  preview = await previewErasure(service, ctx, input);
  expect(
    (
      await executeErasure(service, ctx, {
        ...input,
        previewHash: preview.previewHash,
        confirm: "ERASE_ENTIRE_WORKSPACE",
      })
    ).status,
  ).toBe("completed");
  const key = "a".repeat(64),
    signing = "b".repeat(64),
    signed = await captureRecoveryLedger(f.pool, key, signing),
    ledger = readRecoveryLedger(signed, key, signing);
  expect(
    ledger.erasureScopes?.some((e) => e.workspace_id === f.workspaceId),
  ).toBe(true);
  expect(() => readRecoveryLedger(signed, key, "c".repeat(64))).toThrow();
  const db = await f.pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      "UPDATE identity_event_connections SET active=true,recovery_blocked=false WHERE id=$1",
      [f.connectionId],
    );
    for (const scope of ledger.erasureScopes ?? [])
      await replayProductErasure(db, scope.workspace_id, [], true);
    expect(
      (
        await db.query(
          "SELECT active,recovery_blocked FROM identity_event_connections WHERE id=$1",
          [f.connectionId],
        )
      ).rows[0],
    ).toEqual({ active: false, recovery_blocked: true });
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS count FROM identity_event_receipts WHERE connection_id=$1",
          [f.connectionId],
        )
      ).rows[0].count,
    ).toBe(1);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
  expect((await f.deliver(f.event(2))).body.code).toBe(
    "DIRECTORY_RECOVERY_BLOCKED",
  );
});
test("an event membership never acquires Admin through a later group-grant change", async () => {
  const f = await host();
  await f.operator("synthetic", "PUT", { expectedRevision: 0, active: true });
  await f.deliver(f.event(1));
  const principal = sessionHash(f.issuer + "\0person"),
    grant = randomUUID();
  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,group_id,role) VALUES($1,$2,$3,'write')",
    [grant, f.workspaceId, f.groupId],
  );
  expect(
    (
      await effectiveAccess(f.pool, {
        workspaceId: f.workspaceId,
        principalId: principal,
      })
    ).role,
  ).toBe("write");
  await f.pool.query("UPDATE access_grants SET role='admin' WHERE id=$1", [
    grant,
  ]);
  expect(
    (
      await effectiveAccess(f.pool, {
        workspaceId: f.workspaceId,
        principalId: principal,
      })
    ).capabilities,
  ).not.toContain("space.admin");
});

test("held-disabled approving Owner stops existing automatic contributions, preserves manual rights and needs current Owner reapproval", async () => {
  const f = await host();
  expect(
    (
      await f.operator("synthetic", "PUT", {
        expectedRevision: 0,
        active: true,
      })
    ).status,
  ).toBe(200);
  const admission = f.event(1);
  for (const e of [
    admission,
    f.event(2, { subject: "manual-person" }),
    f.event(3, { subject: "denied-person" }),
  ])
    expect((await f.deliver(e)).body.status).toBe("applied");
  const person = sessionHash(f.issuer + "\0person"),
    manual = sessionHash(f.issuer + "\0manual-person"),
    denied = sessionHash(f.issuer + "\0denied-person");
  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,group_id,role) VALUES($1,$2,$3,'write')",
    [randomUUID(), f.workspaceId, f.groupId],
  );
  // An independent direct read grant must survive loss of the automatic write path.
  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,principal_id,role) VALUES($1,$2,$3,'read')",
    [randomUUID(), f.workspaceId, person],
  );
  await identityTransaction(f.pool, (db) =>
    setManualGroupMembership(
      db,
      { workspaceId: f.workspaceId, principalId: f.owner },
      f.groupId,
      manual,
      true,
      undefined,
      { canonicalMutation: true },
    ),
  );
  await identityTransaction(f.pool, (db) =>
    denyGroupMembership(db, f.groupId, denied),
  );
  const authority = new DirectoryAuthority({
    issuer: f.issuer,
    maxAgeSeconds: 60,
    fetchVerifiedUserInfo: async () => ({
      issuer: f.issuer,
      subject: "person",
      groups: ["writers"],
    }),
  });
  const oldProof = await authority.verify("person");
  await f.pool.query(
    "INSERT INTO identity_directory_bindings(id,issuer,external_group_id,group_id,approved_by) VALUES($1,$2,'writers',$3,$4)",
    [randomUUID(), f.issuer, f.groupId, f.owner],
  );
  const actor = { workspaceId: f.workspaceId, principalId: person };
  expect((await effectiveAccess(f.pool, actor)).role).toBe("write");
  // Exercise the same current-policy assertion used before a queued lint effect.
  const parent = randomUUID(),
    execution = randomUUID();
  for (const credential of [parent, execution])
    await f.pool.query(
      "INSERT INTO access_credentials(id,hash,principal_id,workspace_id,actions,expires_at) VALUES($1,$2,$3,$4,ARRAY['knowledge.read','lint.run'],clock_timestamp()+interval '1 hour')",
      [credential, sessionHash(credential), person, f.workspaceId],
    );
  await f.pool.query(
    "INSERT INTO runtime_execution_grants(credential_id,workspace_id,principal_id,operation,payload_hash,page_ids,source_ids,parent_credential_id,request_key,timeout_ms,created_at,expires_at) VALUES($1,$2,$3,'lint','hash','{}','{}',$4,$1,3600000,clock_timestamp(),clock_timestamp()+interval '30 minutes')",
    [execution, f.workspaceId, person, parent],
  );
  const jobs = new RuntimeIdentityAuthority(f.pool, {});
  const lint = () =>
    identityTransaction(f.pool, async (db) => {
      const ctx = await jobs.resolve(db, { ...actor, credentialId: execution });
      await authorizeActionDb(db, ctx, "lint.run");
    });
  await lint();
  // A held disable retains canonical active/Owner rows, which previously kept
  // the other subject's automatic group eligible. Its credentials are revoked.
  const ownerCredential = randomUUID();
  await f.pool.query(
    "INSERT INTO access_credentials(id,hash,principal_id,workspace_id,actions,expires_at) VALUES($1,$2,$3,$4,ARRAY['knowledge.read'],clock_timestamp()+interval '1 hour')",
    [ownerCredential, sessionHash(ownerCredential), f.owner, f.workspaceId],
  );
  expect(
    (
      await f.deliver(
        f.event(4, { subject: "owner", active: false, groups: [] }),
      )
    ).body.code,
  ).toBe("LAST_OWNER");
  expect(
    (
      await f.pool.query("SELECT active FROM access_principals WHERE id=$1", [
        f.owner,
      ])
    ).rows[0].active,
  ).toBe(true);
  expect((await effectiveAccess(f.pool, actor)).role).toBe("read");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, person],
      )
    ).rowCount,
  ).toBe(0);
  await expect(lint()).rejects.toThrow("FORBIDDEN");
  expect(
    (await effectiveAccess(f.pool, { ...actor, principalId: manual })).role,
  ).toBe("write");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM identity_group_denies WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, denied],
      )
    ).rowCount,
  ).toBe(1);
  // Neither old signed admission nor genuine UserInfo may recreate that edge.
  expect((await f.deliver(admission)).body.status).toBe("duplicate");
  await identityTransaction(f.pool, (db) =>
    syncDirectoryMemberships(db, oldProof),
  );
  expect((await effectiveAccess(f.pool, actor)).role).toBe("read");
  async function session(subject: string, principalId: string) {
    const raw = randomUUID(),
      sessionId = sessionHash(raw);
    await f.pool.query(
      "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,$3,'csrf',$4,$4,clock_timestamp()+interval '1 hour')",
      [sessionId, f.workspaceId, principalId, subject],
    );
    await initializeSessionPolicy(f.pool, {
      sessionId,
      workspaceId: f.workspaceId,
      principalId,
    });
    return {
      raw,
      req: { headers: { cookie: "akh_session=" + raw } } as IncomingMessage,
    };
  }
  const renewed = await session("person", person),
    authenticated = await f.auth.authenticate(renewed.req);
  expect(authenticated?.role).toBe("reader");
  expect(
    (
      await effectiveAccess(f.pool, {
        ...actor,
        authorization: f.auth.requestGuard(renewed.req, authenticated!),
      })
    ).capabilities,
  ).not.toContain("lint.run");
  // Establish a separately current Owner as synthetic fixture setup; reapproval
  // itself MUST use native authenticated HTTP, never mutate approved_by directly.
  const replacement = await syncIdentity(f.pool, {
    issuer: f.issuer,
    subject: "replacement-owner",
  });
  await f.pool.query(
    "INSERT INTO access_team_members(team_id,principal_id,role) VALUES($1,$2,'owner')",
    [f.namespaceId, replacement],
  );
  const replacementSession = await session("replacement-owner", replacement);
  const response = await fetch(
    f.base + "/api/v1/identity/directory-events/" + f.connectionId,
    {
      method: "PUT",
      headers: {
        cookie: "akh_session=" + replacementSession.raw,
        origin: "http://localhost",
        "x-csrf-token": "csrf",
        "content-type": "application/json",
      },
      body: JSON.stringify({ expectedRevision: 1, active: true }),
    },
  );
  expect(response.status).toBe(200);
  expect((await effectiveAccess(f.pool, actor)).role).toBe("write");
  expect(
    (await effectiveAccess(f.pool, { ...actor, principalId: manual })).role,
  ).toBe("write");
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM access_group_members WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, denied],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM identity_group_denies WHERE group_id=$1 AND principal_id=$2",
        [f.groupId, denied],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await f.pool.query("SELECT revoked FROM access_credentials WHERE id=$1", [
        ownerCredential,
      ])
    ).rows[0].revoked,
  ).toBe(true);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM runtime_sessions WHERE principal_id=$1",
        [f.owner],
      )
    ).rowCount,
  ).toBe(0);
  await expect(
    syncIdentity(f.pool, { issuer: f.issuer, subject: "owner" }),
  ).rejects.toThrow("UNAUTHENTICATED");
  await lint();
});

test("one directory projection reconciles disjoint memberships and advances only affected space policies", async () => {
  const f = await host();
  expect(
    (
      await f.operator("synthetic", "PUT", {
        expectedRevision: 0,
        active: true,
      })
    ).status,
  ).toBe(200);
  expect((await f.deliver(f.event(1))).body.status).toBe("applied");
  const principal = sessionHash(f.issuer + "\0person");
  const sibling = randomUUID(),
    foreign = randomUUID();
  await f.pool.query("INSERT INTO workspaces VALUES($1),($2)", [
    sibling,
    foreign,
  ]);
  await f.pool.query(
    "INSERT INTO access_spaces(workspace_id,namespace_id,slug) VALUES($1,$2,'sibling')",
    [sibling, f.namespaceId],
  );
  await bootstrapAccess(f.pool, {
    spaces: [
      {
        workspaceId: foreign,
        team: { slug: foreign, name: "Independent directory namespace" },
        owners: [{ principalId: f.owner }],
        grants: [{ principalId: principal, role: "read" }],
        reviewers: [],
      },
    ],
  });
  const foreignNamespace = (
    await f.pool.query(
      "SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",
      [foreign],
    )
  ).rows[0].namespace_id;
  const manual = randomUUID(),
    denied = randomUUID(),
    foreignGroup = randomUUID();
  await f.pool.query(
    "INSERT INTO access_groups(id,team_id,name) VALUES($1,$4,$1),($2,$4,$2),($3,$5,$3)",
    [manual, denied, foreignGroup, f.namespaceId, foreignNamespace],
  );
  // Direct writes here seed a manual candidate and a tombstoned candidate that
  // have not yet been projected. The independent namespace has a live edge.
  await f.pool.query("INSERT INTO access_group_members VALUES($1,$2)", [
    foreignGroup,
    principal,
  ]);
  await f.pool.query(
    "INSERT INTO identity_manual_group_members VALUES($1,$3),($2,$3)",
    [manual, denied, principal],
  );
  await f.pool.query(
    "INSERT INTO identity_group_denies(group_id,principal_id) VALUES($1,$2)",
    [denied, principal],
  );
  await f.pool.query(
    "INSERT INTO access_grants(id,workspace_id,group_id,role) VALUES($1,$3,$4,'write'),($2,$3,$5,'read')",
    [randomUUID(), randomUUID(), f.workspaceId, f.groupId, manual],
  );
  // An event group that acquires an Admin grant is no longer a valid automatic
  // contributor. Its live row must be removed alongside the manual addition.
  await f.pool.query(
    "UPDATE access_grants SET role='admin' WHERE workspace_id=$1 AND group_id=$2",
    [f.workspaceId, f.groupId],
  );
  async function members() {
    return (
      await f.pool.query(
        "SELECT group_id FROM access_group_members WHERE principal_id=$1 ORDER BY group_id",
        [principal],
      )
    ).rows.map(({ group_id }) => group_id);
  }
  async function revisions() {
    return Object.fromEntries(
      (
        await f.pool.query(
          "SELECT workspace_id,policy_version FROM access_spaces WHERE workspace_id=ANY($1::text[])",
          [[f.workspaceId, sibling, foreign]],
        )
      ).rows.map(({ workspace_id, policy_version }) => [
        workspace_id,
        policy_version,
      ]),
    );
  }
  const reconcile = () =>
    identityTransaction(f.pool, async (db) => {
      const query = spyOn(db, "query");
      try {
        await projectDirectoryMemberships(db, principal);
        return query.mock.calls.filter(
          ([statement]) =>
            typeof statement === "string" &&
            /\b(?:DELETE FROM|INSERT INTO)\s+access_group_members\b/.test(
              statement,
            ),
        ).length;
      } finally {
        query.mockRestore();
      }
    });
  expect(await members()).toEqual([f.groupId, foreignGroup].sort());
  const before = await revisions();
  const after = {
    [f.workspaceId]: before[f.workspaceId] + 1,
    [sibling]: before[sibling] + 1,
    [foreign]: before[foreign],
  };
  const firstProjectionStatements = await reconcile();
  expect(await members()).toEqual([manual, foreignGroup].sort());
  expect(await revisions()).toEqual(after);
  expect(
    (
      await effectiveAccess(f.pool, {
        workspaceId: f.workspaceId,
        principalId: principal,
      })
    ).role,
  ).toBe("read");
  expect(
    (
      await f.pool.query(
        "SELECT group_id FROM identity_group_denies WHERE principal_id=$1 ORDER BY group_id",
        [principal],
      )
    ).rows,
  ).toEqual([{ group_id: denied }]);
  const repeatProjectionStatements = await reconcile();
  expect(await members()).toEqual([manual, foreignGroup].sort());
  expect(await revisions()).toEqual(after);
  expect([firstProjectionStatements, repeatProjectionStatements]).toEqual([
    1, 1,
  ]);
});
