import { test, expect } from "vitest";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import * as oidc from "openid-client";
import { Client } from "pg";
import { fixture, adoptFixture } from "../test-support";
import { OidcAuth, sessionHash } from "./auth";
import { transaction } from "../database";
import { RuntimeIdentityAuthority } from "../jobs/identity";
import { createVerifiedOidcDirectoryAdapter } from "../identity/adapters";
import { initializeSessionPolicy } from "../identity/sessions";
import { effectiveAccess, syncIdentity } from "../access/index";
async function host() {
  const f = await fixture();
  const raw = "auth-order-" + f.workspaceId;
  await adoptFixture(f.pool, f.workspaceId);
  let providerStatus = 200, responseDelay = 0, groups = ["editor"];
  const provider = createServer((_req, res) => {
    res.statusCode = providerStatus;
    res.setHeader("content-type", "application/json");
    setTimeout(() => res.end(JSON.stringify({ sub: "editor", groups })), responseDelay);
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const issuer = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  const config = new oidc.Configuration(
    { issuer, userinfo_endpoint: issuer + "/userinfo" },
    "client",
    "secret",
  );
  oidc.allowInsecureRequests(config);
  const auth = new OidcAuth(f.pool, config, "http://localhost", f.workspaceId, {
    editor: "editor",
  });
  await f.pool.query(
    "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,'editor','csrf',now()+interval '1 hour','editor','editor')",
    [sessionHash(raw), f.workspaceId],
  );
  const req = {
    headers: { cookie: "akh_session=" + raw },
    url: "/api/v1/pages",
  } as IncomingMessage;
  return {
    f,
    config,
    issuer,
    setGroups: (value: string[]) => { groups = value; },
    setProviderDelay: (ms: number) => { responseDelay = ms; config.timeout = 0.08; },
    setTransport: (transport: typeof fetch) => { config[oidc.customFetch] = transport as NonNullable<typeof config[typeof oidc.customFetch]>; },
    setProviderStatus: (value: number) => { providerStatus = value; },
    auth,
    req,
    raw,
    close: async () => {
      await new Promise<void>((r) => provider.close(() => r()));
      await f.pool.end();
    },
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
test("authentication refresh and protected effects never invert directory and session row locks", async () => {
  const h = await host();
  const held = deferred(),
    release = deferred();
  const original = Client.prototype.query;
  let pause = true,
    pid = 0;
  let background: Promise<unknown>[] = [];
  try {
    const session = await h.auth.authenticate(h.req, false);
    expect(session).not.toBeNull();
    (Client.prototype as any).query = function (...args: any[]) {
      const result = (original as any).apply(this, args);
      const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (
        pause &&
        sql?.startsWith("UPDATE runtime_sessions SET legacy_role_ceiling")
      ) {
        pause = false;
        pid = this.processID;
        return result.then(async (value: unknown) => {
          held.resolve();
          await release.promise;
          return value;
        });
      }
      return result;
    };
    const authentication = h.auth.authenticate(h.req, false);
    background.push(authentication);
    await held.promise;
    const guard = h.auth.requestGuard(h.req, session!);
    const protectedEffect = transaction(
      h.f.pool,
      h.f.workspaceId,
      async (db) => {
        await effectiveAccess(db, h.f.editor);
        await guard.assertSession(db);
        return true;
      },
    );
    background.push(protectedEffect);
    let blocked = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const row = (
        await h.f.pool.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
          [pid],
        )
      ).rows[0];
      if (row.n > 0) {
        blocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(blocked).toBe(true);
    release.resolve();
    const results = await Promise.all(background);
    expect(results[0]).toMatchObject({ principalId: "editor" });
    expect(results[1]).toBe(true);
    expect(
      (
        await h.f.pool.query("SELECT 1 FROM runtime_sessions WHERE id=$1", [
          sessionHash(h.raw),
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    release.resolve();
    await Promise.allSettled(background);
    Client.prototype.query = original;
    await h.close();
  }
}, 15000);
test("transient database deadlock fails closed without discarding a valid session", async () => {
  const h = await host();
  const original = Client.prototype.query;
  let fail = true;
  try {
    (Client.prototype as any).query = function (...args: any[]) {
      const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (fail && sql?.includes("pg_advisory_xact_lock(7203101)")) {
        fail = false;
        return Promise.reject(
          Object.assign(Error("synthetic deadlock"), { code: "40P01" }),
        );
      }
      return (original as any).apply(this, args);
    };
    await expect(h.auth.authenticate(h.req, false)).rejects.toThrow(
      "AUTH_BACKEND_UNAVAILABLE",
    );
    expect(
      (
        await h.f.pool.query("SELECT 1 FROM runtime_sessions WHERE id=$1", [
          sessionHash(h.raw),
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    Client.prototype.query = original;
    await h.close();
  }
});

test("temporary UserInfo unavailability preserves the session and its grant until definitive denial", async () => {
  const h = await host();
  const id = sessionHash(h.raw);
  const credential = "query-" + h.f.workspaceId;
  const identity = new RuntimeIdentityAuthority(h.f.pool, {
    revalidateInteractiveGrant: (binding) => h.auth.revalidateInteractiveGrant(binding),
    assertInteractiveGrant: (db, binding) => h.auth.assertInteractiveGrant(db, binding),
  });
  try {
    const session = await h.auth.authenticate(h.req);
    const authorization = h.auth.requestGuard(h.req, session!);
    const ctx = { ...h.f.editor, authorization };
    const binding = await identity.prepareSession(ctx);
    await h.f.pool.query("INSERT INTO access_credentials(id,hash,principal_id,workspace_id,actions,expires_at) VALUES($1,$1,'editor',$2,ARRAY['knowledge.read'],now()+interval '20 minutes')", [credential, ctx.workspaceId]);
    await h.f.pool.query(`INSERT INTO runtime_execution_grants(credential_id,workspace_id,principal_id,operation,payload_hash,page_ids,source_ids,parent_session_id,parent_session_snapshot,request_key,timeout_ms,created_at,expires_at)
      VALUES($1,$2,'editor','query','hash','{}','{}',$3,$4,'query-onboarding',3600000,now(),now()+interval '20 minutes')`, [credential, ctx.workspaceId, id, binding.snapshot]);
    h.setProviderStatus(503);
    const child = { principalId: "editor", workspaceId: ctx.workspaceId, credentialId: credential };
    await expect(identity.refresh(child)).rejects.toThrow("AUTH_BACKEND_UNAVAILABLE");
    await expect(h.auth.authenticate(h.req)).rejects.toThrow("AUTH_BACKEND_UNAVAILABLE");
    h.setProviderStatus(200);
    await expect(identity.refresh(child)).resolves.toBeUndefined();
    expect(await h.auth.authenticate(h.req)).toMatchObject({ principalId: "editor" });
    h.setTransport(async () => { throw new TypeError("fetch failed", { cause: Object.assign(Error(), { code: "ENOTFOUND" }) }); });
    await expect(h.auth.authenticate(h.req)).rejects.toThrow("AUTH_BACKEND_UNAVAILABLE");
    h.setTransport(fetch);
    h.setProviderDelay(160);
    await expect(h.auth.authenticate(h.req)).rejects.toThrow("AUTH_BACKEND_UNAVAILABLE");
    h.setProviderDelay(0);
    expect(await h.auth.authenticate(h.req)).toMatchObject({ principalId: "editor" });
    h.setProviderStatus(401);
    expect(await h.auth.authenticate(h.req)).toBeNull();
    expect((await h.f.pool.query("SELECT g.revoked AS grant_revoked,c.revoked FROM runtime_execution_grants g JOIN access_credentials c ON c.id=g.credential_id WHERE c.id=$1", [credential])).rows[0])
      .toEqual({ grant_revoked: true, revoked: true });
    expect((await h.f.pool.query("SELECT 1 FROM identity_events WHERE operation='session.invalidate' AND target_id=$1", [id])).rowCount).toBe(1);
  } finally {
    await h.close();
  }
});

test.each(["request","execution"] as const)("a concurrent proof refresh preserves the older %s session while using fresh identity",async(kind)=>{
  const h=await host();
  const minted=deferred(), resume=deferred();
  let pausedAt=0, calls=0;
  const provider=createVerifiedOidcDirectoryAdapter({issuer:h.issuer,allowLoopbackHttp:true});
  const auth=new OidcAuth(h.f.pool,h.config,"http://localhost",h.f.workspaceId,{editor:"editor",reader:"reader"},{
    directoryProof:async(subject,info)=>{
      const proof=await provider(subject,info);
      if(++calls===1){
        pausedAt=Date.parse(proof.verifiedAt);
        minted.resolve();
        await resume.promise;
      }
      return proof;
    },
  });
  const principalId=await syncIdentity(h.f.pool,{issuer:h.issuer,subject:"editor"});
  const binding={principalId,workspaceId:h.f.workspaceId,sessionId:sessionHash(h.raw+"-first")};
  const req=(suffix:string)=>({headers:{cookie:"akh_session="+h.raw+suffix},url:"/api/v1/pages"} as IncomingMessage);
  let delayed: Promise<unknown>|undefined;
  try {
    await h.f.pool.query("INSERT INTO access_team_members(team_id,principal_id,role) SELECT namespace_id,$2,'member' FROM access_spaces WHERE workspace_id=$1",[h.f.workspaceId,principalId]);
    await h.f.pool.query("INSERT INTO access_grants(id,workspace_id,principal_id,role) VALUES($1,$2,$3,'write')",[h.f.workspaceId+"-grant",h.f.workspaceId,principalId]);
    for(const suffix of ["-first","-second"]){
      const sessionId=sessionHash(h.raw+suffix);
      await h.f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour','editor','editor')",[sessionId,h.f.workspaceId,principalId]);
      await initializeSessionPolicy(h.f.pool,{...binding,sessionId});
    }
    delayed=kind==="request" ? auth.authenticate(req("-first"),false) : auth.revalidateInteractiveGrant(binding);
    await minted.promise;
    // Ensure distinct real-clock samples before the second proof commits first.
    while(Date.now()<=pausedAt)await new Promise((r)=>setTimeout(r,1));
    h.setGroups(["reader"]);
    expect(await auth.authenticate(req("-second"),false)).toMatchObject({principalId,identityRole:"reader",role:"editor"});
    resume.resolve();
    await expect(delayed).resolves.toMatchObject({identityRole:"reader"});
    expect(calls).toBe(3);
    expect((await h.f.pool.query("SELECT 1 FROM runtime_sessions WHERE principal_id=$1",[principalId])).rowCount).toBe(2);
    // A definitive provider denial still retires only the rejecting session.
    h.setProviderStatus(401);
    expect(await auth.authenticate(req("-first"),false)).toBeNull();
    expect((await h.f.pool.query("SELECT 1 FROM runtime_sessions WHERE principal_id=$1",[principalId])).rowCount).toBe(1);
  } finally {resume.resolve(); await delayed?.catch(()=>{}); await h.close();}
},15000);
