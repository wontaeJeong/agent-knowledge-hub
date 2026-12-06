import { test, expect } from "bun:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, sign, createHash, randomUUID } from "node:crypto";
import * as oidc from "openid-client";
import { fixture, adoptFixture } from "../test-support";
import { OidcAuth, sessionHash } from "../runtime/auth";
import { ControlledAudiences } from "./service";
import { createRuntimeHandler } from "../runtime/http";
import { RuntimeService } from "../runtime/knowledge";
import type { Context } from "../service";
import { bootstrapAccess } from "../access/index";
import { createIdentityRuntime } from "../identity/runtime";
import { initializeSessionPolicy } from "../identity/sessions";

async function guestScenario(scenario: string) {
  const f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  await f.pool.query(
    "INSERT INTO feature_policies(workspace_id,feature,enabled,revision) SELECT $1,feature,true,1 FROM unnest(ARRAY['company','guest','anonymous']) AS feature",
    [f.workspaceId],
  );
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let issuer = "",
    origin = "",
    subject = "external-user",
    nonce = "",
    challenge = "",
    live = true,
    ordinaryGuestEnabled = false;
  let holdExchange: (() => Promise<void>) | undefined;
  const jwt = (claims: unknown) => {
    const data =
      Buffer.from(JSON.stringify({ alg: "RS256", kid: "guest-key" })).toString(
        "base64url",
      ) +
      "." +
      Buffer.from(JSON.stringify(claims)).toString("base64url");
    return (
      data +
      "." +
      sign("RSA-SHA256", Buffer.from(data), keys.privateKey).toString(
        "base64url",
      )
    );
  };
  const provider = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/jwks")
      return res.end(
        JSON.stringify({
          keys: [
            {
              ...keys.publicKey.export({ format: "jwk" }),
              kid: "guest-key",
              alg: "RS256",
              use: "sig",
            },
          ],
        }),
      );
    if (req.url === "/token") {
      let raw = "";
      for await (const chunk of req) raw += chunk.toString();
      const body = new URLSearchParams(raw);
      if (
        body.get("code") !== "valid" ||
        body.get("redirect_uri") !== origin + "/auth/audience/callback" ||
        createHash("sha256")
          .update(body.get("code_verifier") ?? "")
          .digest("base64url") !== challenge
      ) {
        res.writeHead(400);
        return res.end('{"error":"invalid_grant"}');
      }
      const now = Math.floor(Date.now() / 1000);
      await holdExchange?.();
      return res.end(
        JSON.stringify({
          access_token: subject,
          token_type: "Bearer",
          expires_in: 900,
          id_token: jwt({
            iss: issuer,
            sub: subject,
            aud: "guest-client",
            iat: now,
            exp: now + 900,
            nonce,
          }),
        }),
      );
    }
    if (req.url === "/userinfo") {
      if (!live) {
        res.writeHead(401);
        return res.end("{}");
      }
      return res.end(
        JSON.stringify({
          sub: req.headers.authorization?.replace("Bearer ", ""),
          groups:
            req.headers.authorization === "Bearer reviewer"
              ? ["reviewer"]
              : ordinaryGuestEnabled &&
                  req.headers.authorization === "Bearer external-user"
                ? ["admitted"]
                : [],
        }),
      );
    }
    res.writeHead(404);
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  const providerOrigin = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  issuer = "https://guest-issuer.example/" + f.workspaceId;
  const config = new oidc.Configuration(
    {
      issuer,
      authorization_endpoint: providerOrigin + "/authorize",
      token_endpoint: providerOrigin + "/token",
      userinfo_endpoint: providerOrigin + "/userinfo",
      jwks_uri: providerOrigin + "/jwks",
    },
    "guest-client",
    "secret",
  );
  oidc.allowInsecureRequests(config);
  await f.pool.query(
    "UPDATE access_grants SET role='admin' WHERE workspace_id=$1 AND principal_id='editor'",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE access_team_members SET role='owner' WHERE principal_id='reviewer' AND team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$1)",
    [f.workspaceId],
  );
  await f.pool.query(
    "UPDATE access_principals SET issuer=$1,subject=id,company_reader=(id='reviewer') WHERE id IN ('editor','reviewer')",
    [issuer],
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
      verifiedIssuer: issuer,
      assertSession: async () => {},
      revalidate: async () => {},
    },
  });
  const audiences = new ControlledAudiences(f.pool),
    old = process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
  process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS =
    '{"guest":true,"company":true,"anonymous":true}';
  // A separate existing organization is the event authority, never guest admission to the publication space.
  const lifecycle =
    scenario === "held lifecycle disable" ? await fixture() : undefined;
  if (lifecycle) {
    await bootstrapAccess(f.pool, {
      spaces: [
        {
          workspaceId: lifecycle.workspaceId,
          team: { slug: lifecycle.workspaceId, name: "Lifecycle fixture" },
          owners: [{ principalId: "reviewer" }],
          grants: [],
          reviewers: [],
        },
      ],
    });
    await lifecycle.pool.end();
  }
  const eventKeys = generateKeyPairSync("ed25519"),
    eventKey = "guest-lifecycle-" + f.workspaceId,
    namespaceId = lifecycle
      ? (
          await f.pool.query(
            "SELECT namespace_id FROM access_spaces WHERE workspace_id=$1",
            [lifecycle.workspaceId],
          )
        ).rows[0].namespace_id
      : "";
  const identity = createIdentityRuntime(f.pool, {
    directoryEventAuthorities: lifecycle
      ? [
          {
            key: eventKey,
            issuer,
            providerId: "fixture",
            workspaceId: lifecycle.workspaceId,
            namespaceId,
            publicKey: eventKeys.publicKey
              .export({ type: "spki", format: "pem" })
              .toString(),
            admissionGroup: "admitted",
            groups: [],
          },
        ]
      : [],
  });
  const app = createServer().listen(0, "127.0.0.1");
  await once(app, "listening");
  origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  app.on(
    "request",
    createRuntimeHandler({
      pool: f.pool,
      service: new RuntimeService(f.pool),
      origin,
      workspaceId: f.workspaceId,
      auth: new OidcAuth(
        f.pool,
        config,
        origin,
        f.workspaceId,
        { reviewer: "reviewer", admitted: "reader" },
        identity.authOptions,
      ),
      identityServices: identity.httpServices,
    }),
  );
  const request = (path: string, cookie?: string, body?: unknown) =>
    fetch(origin + path, {
      redirect: "manual",
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        Origin: origin,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  try {
    const p = await audiences.create(ctx("editor"), {
      pageId: "topic",
      version: 1,
      mode: "guest",
      guestSubject: "external-user",
      title: "Guest only",
      text: "Explicit guest projection",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    await audiences.disclose(ctx("editor"), p.id, p.hash);
    await audiences.authorizeDisclosure(ctx("reviewer"), p.id, p.hash);
    await audiences.review(ctx("reviewer"), p.id, p.hash);
    await audiences.publish(ctx("reviewer"), p.id, p.hash);
    const invitation = (await audiences.invitation(ctx("editor"), p.id))
        .invitationFragment,
      guestId = sessionHash(issuer + "\0external-user"),
      view = `/api/v1/audience-view/${f.workspaceId}/${p.id}`,
      loginPath = `/api/v1/audience-login/${f.workspaceId}/${p.id}`;
    expect(
      (
        await f.pool.query("SELECT 1 FROM access_principals WHERE id=$1", [
          guestId,
        ])
      ).rowCount,
    ).toBe(0);
    const begin = async (invitationToken = invitation, entry = loginPath) => {
      const r = await request(entry, undefined, {
        token: invitationToken,
      });
      expect(r.status).toBe(200);
      const body = await r.json(),
        url = new URL(body.authorizationUrl);
      nonce = url.searchParams.get("nonce")!;
      challenge = url.searchParams.get("code_challenge")!;
      expect(url.searchParams.get("redirect_uri")).toBe(
        origin + "/auth/audience/callback",
      );
      expect(body.authorizationUrl).not.toContain(invitation);
      return {
        cookie: r.headers.get("set-cookie")!.split(";")[0],
        state: url.searchParams.get("state")!,
      };
    };
    const wrong = await begin();
    subject = "wrong-subject";
    expect(
      (
        await request(
          "/auth/audience/callback?code=valid&state=" + wrong.state,
          wrong.cookie,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await f.pool.query(
          "SELECT data->>'redeemed' AS redeemed FROM workflow_audience_publications WHERE workspace_id=$1 AND id=$2",
          [f.workspaceId, p.id],
        )
      ).rows[0].redeemed,
    ).toBe("false");
    subject = "external-user";
    if (scenario === "baseline") {
      const attempts = [
        await begin(), await begin(), await begin(), await begin(),
      ];
      expect((await request(loginPath, undefined, { token: invitation })).status).toBe(429);
      await f.pool.query(
        "UPDATE workflow_audience_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND publication_id=$2",
        [f.workspaceId,p.id],
      );
      const { expireAudienceCredentials } = await import("./identity");
      await expireAudienceCredentials(f.pool);
      expect((await f.pool.query(
        "SELECT id FROM workflow_audience_sessions WHERE workspace_id=$1 AND publication_id=$2",
        [f.workspaceId,p.id],
      )).rowCount).toBe(0);
      expect((await request(
        "/auth/audience/callback?code=valid&state=" + attempts[0].state, attempts[0].cookie,
      )).status).toBe(401);
    }
    if (scenario === "held lifecycle disable") await begin();
    const started = await begin();
    const callbacks = await Promise.all([
      request(
        "/auth/audience/callback?code=valid&state=" + started.state,
        started.cookie,
      ),
      request(
        "/auth/audience/callback?code=valid&state=" + started.state,
        started.cookie,
      ),
    ]);
    expect(callbacks.map((r) => r.status).sort()).toEqual([302, 401]);
    const accepted = callbacks.find((r) => r.status === 302)!,
      sessionCookie = accepted.headers.get("set-cookie")!.split(";")[0];
    expect(sessionCookie.startsWith("akh_audience_session=")).toBe(true);
    expect(accepted.headers.get("location")).not.toContain(invitation);
    expect((await request(view, sessionCookie)).status).toBe(200);
    // A verified ordinary context for the same human cannot substitute for the
    // exact publication-scoped guest session after invitation redemption.
    await expect(
      audiences.read(f.workspaceId, p.id, ctx(guestId)),
    ).rejects.toThrow("UNAUTHENTICATED");
    for (const table of [
      "memberships",
      "access_team_members",
      "access_group_members",
      "access_grants",
      "runtime_sessions",
    ])
      expect(
        (
          await f.pool.query(`SELECT 1 FROM ${table} WHERE principal_id=$1`, [
            guestId,
          ])
        ).rowCount,
      ).toBe(0);
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM access_namespaces WHERE owner_id=$1",
          [guestId],
        )
      ).rowCount,
    ).toBe(0);
    for (const path of [
      "/api/v1/me",
      "/api/v1/search?q=guest",
      "/api/v1/sources",
      "/api/v1/pages/topic",
      "/api/v1/access",
      "/api/v1/shares",
    ])
      expect((await request(path, sessionCookie)).status).toBe(401);
    if (scenario !== "baseline") {
      const ordinaryCookie = "akh_session=audience-reviewer-" + f.workspaceId,
        operatorSpace = lifecycle?.workspaceId ?? f.workspaceId;
      const ordinarySession = sessionHash("audience-reviewer-" + f.workspaceId);
      await f.pool.query(
        "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,'reviewer','csrf','reviewer','reviewer',clock_timestamp()+interval '1 hour')",
        [ordinarySession, operatorSpace],
      );
      await initializeSessionPolicy(f.pool, {
        sessionId: ordinarySession,
        workspaceId: operatorSpace,
        principalId: "reviewer",
      });
      if (scenario === "cross-mode cookies") {
        const create = async (mode: string) => {
          const projection = await audiences.create(ctx("editor"), {
            pageId: "topic",
            version: 1,
            mode,
            title: "Separate " + mode,
            text: "Reviewed separate projection",
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
            ...(mode === "guest" ? { guestSubject: "external-user" } : {}),
          });
          await audiences.disclose(
            ctx("editor"),
            projection.id,
            projection.hash,
          );
          await audiences.authorizeDisclosure(
            ctx("reviewer"),
            projection.id,
            projection.hash,
          );
          await audiences.review(
            ctx("reviewer"),
            projection.id,
            projection.hash,
          );
          await audiences.publish(
            ctx("reviewer"),
            projection.id,
            projection.hash,
          );
          return `/api/v1/audience-view/${f.workspaceId}/${projection.id}`;
        };
        const anonymous = await create("anonymous"),
          company = await create("company"),
          otherGuest = await create("guest");
        for (const state of ["valid", "expired", "revoked"]) {
          if (state === "expired")
            await f.pool.query(
              "UPDATE workflow_audience_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE principal_id=$1 AND kind='session'",
              [guestId],
            );
          if (state === "revoked")
            await audiences.invitation(ctx("editor"), p.id);
          expect(
            (await request(anonymous, sessionCookie)).status,
            state + " guest cookie must not shadow anonymous",
          ).toBe(200);
          expect(
            (await request(company, sessionCookie + "; " + ordinaryCookie))
              .status,
            state + " guest cookie must not shadow ordinary company session",
          ).toBe(200);
          expect((await request(company, sessionCookie)).status).toBe(401);
          expect((await request(otherGuest, sessionCookie)).status).toBe(401);
          expect((await request(view, ordinaryCookie)).status).toBe(401);
          expect(
            (await request(otherGuest + "?mode=anonymous", sessionCookie))
              .status,
          ).toBe(404);
        }
        process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = "{}";
        expect((await request(anonymous, sessionCookie)).status).toBe(403);
        return;
      }
      const configure = await fetch(
        origin + "/api/v1/identity/directory-events/" + eventKey,
        {
          method: "PUT",
          headers: {
            cookie: ordinaryCookie,
            origin,
            "content-type": "application/json",
            "x-csrf-token": "csrf",
          },
          body: JSON.stringify({ expectedRevision: 0, active: true }),
        },
      );
      expect(configure.status, await configure.text()).toBe(200);
      const deliver = async (sequence: number, active: boolean) => {
        const event = {
          version: 1,
          connectionId: eventKey,
          issuer,
          providerId: "fixture",
          namespaceId,
          eventId: randomUUID(),
          sequence,
          issuedAt: new Date().toISOString(),
          subject: "external-user",
          active,
          groups: active ? ["admitted"] : [],
        };
        const payload = Buffer.from(JSON.stringify(event)).toString(
            "base64url",
          ),
          signature = sign(
            null,
            Buffer.from("akh-directory-event-v1\n" + payload),
            eventKeys.privateKey,
          ).toString("base64url");
        const response = await fetch(
          origin + "/api/v1/directory-events/" + eventKey,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ payload, signature }),
          },
        );
        return { status: response.status, body: await response.json() };
      };
      expect((await deliver(1, true)).body.status).toBe("applied");
      // Explicit fixture ownership of an unrelated organization creates the LAST_OWNER situation only after no-membership guest entry was proved.
      const owned = await fixture();
      await bootstrapAccess(f.pool, {
        spaces: [
          {
            workspaceId: owned.workspaceId,
            team: { slug: owned.workspaceId, name: "Held Owner fixture" },
            owners: [{ principalId: guestId }],
            grants: [],
            reviewers: [],
          },
        ],
      });
      await owned.pool.end();
      ordinaryGuestEnabled = true;
      const ordinaryGuestRaw = "ordinary-existing-owner-" + f.workspaceId,
        ordinaryGuestSession = sessionHash(ordinaryGuestRaw);
      await f.pool.query(
        "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,$3,'csrf','external-user','external-user',clock_timestamp()+interval '1 hour')",
        [ordinaryGuestSession, owned.workspaceId, guestId],
      );
      await initializeSessionPolicy(f.pool, {
        sessionId: ordinaryGuestSession,
        workspaceId: owned.workspaceId,
        principalId: guestId,
      });
      expect(
        (await request("/api/v1/me", "akh_session=" + ordinaryGuestRaw)).status,
      ).toBe(200);
      expect(
        (await request(view, "akh_session=" + ordinaryGuestRaw)).status,
        "a valid ordinary same-human session cannot replace the isolated guest session",
      ).toBe(401);
      expect((await f.pool.query(
        "SELECT 1 FROM workflow_audience_sessions WHERE principal_id=$1 AND kind='login'", [guestId],
      )).rowCount).toBe(0);
      // A pending exchange for a second invitation survives the first
      // redemption and is retired by the authoritative disable below.
      const separate = await audiences.create(ctx("editor"), {
        pageId:"topic",version:1,mode:"guest",guestSubject:"external-user",
        title:"Second guest projection",text:"Second reviewed body",
        expiresAt:new Date(Date.now()+3600000).toISOString(),
      });
      await audiences.disclose(ctx("editor"), separate.id, separate.hash);
      await audiences.authorizeDisclosure(ctx("reviewer"), separate.id, separate.hash);
      await audiences.review(ctx("reviewer"), separate.id, separate.hash);
      await audiences.publish(ctx("reviewer"), separate.id, separate.hash);
      const pending = await audiences.invitation(ctx("editor"), separate.id);
      const exchanging = await begin(
        pending.invitationFragment, `/api/v1/audience-login/${f.workspaceId}/${separate.id}`,
      );
      expect(
        (
          await f.pool.query(
            "SELECT 1 FROM workflow_audience_sessions WHERE principal_id=$1 AND kind='login'",
            [guestId],
          )
        ).rowCount,
      ).toBe(1);
      expect((await request(view, sessionCookie)).status).toBe(200);
      let enterProvider!: () => void, releaseProvider!: () => void;
      const exchangeEntered = new Promise<void>((resolve) => {enterProvider=resolve;});
      const exchangeRelease = new Promise<void>((resolve) => {releaseProvider=resolve;});
      holdExchange = async () => { enterProvider(); await exchangeRelease; };
      const callbackDuringRevocation = request(
        "/auth/audience/callback?code=valid&state=" + exchanging.state, exchanging.cookie,
      );
      try {
        await exchangeEntered;
        const disabled = await deliver(2, false);
        expect(disabled).toMatchObject({
          status: 409,
          body: { code: "LAST_OWNER" },
        });
        expect(
          (
            await f.pool.query(
              "SELECT active FROM access_principals WHERE id=$1",
              [guestId],
            )
          ).rows[0].active,
        ).toBe(true);
        expect(
          (
            await f.pool.query(
              "SELECT role,active FROM access_team_members WHERE principal_id=$1 AND team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$2)",
              [guestId, owned.workspaceId],
            )
          ).rows[0],
        ).toEqual({ role: "owner", active: true });
        expect(
          (await request(view, sessionCookie)).status,
          "held-disable must deny an already redeemed guest while UserInfo is still live",
        ).toBe(401);
        expect(
          (
            await f.pool.query(
              "SELECT 1 FROM workflow_audience_sessions WHERE principal_id=$1",
              [guestId],
            )
          ).rowCount,
        ).toBe(0);
        expect((await deliver(3, true)).body.status).toBe("applied");
        expect(
          (await request(view, sessionCookie)).status,
          "later legitimate re-enable must not revive the old cookie",
        ).toBe(401);
      } finally {
        holdExchange = undefined;
        releaseProvider();
      }
      expect((await callbackDuringRevocation).status).toBe(401);
      const reissued = await audiences.invitation(ctx("editor"), p.id),
        restart = await begin(reissued.invitationFragment),
        callback = await request(
          "/auth/audience/callback?code=valid&state=" + restart.state,
          restart.cookie,
        );
      expect(callback.status).toBe(302);
      const freshCookie = callback.headers.get("set-cookie")!.split(";")[0];
      expect((await request(view, freshCookie)).status).toBe(200);
      // A manual server-owned disable also invalidates old credentials permanently.
      await f.pool.query(
        "UPDATE access_principals SET active=false WHERE id=$1",
        [guestId],
      );
      expect((await request(view, freshCookie)).status).toBe(401);
      expect(
        (
          await f.pool.query(
            "SELECT 1 FROM workflow_audience_sessions WHERE principal_id=$1",
            [guestId],
          )
        ).rowCount,
      ).toBe(0);
      return;
    }
    expect((await request("/auth/logout", sessionCookie, {})).status).toBe(401);
    expect((await request(view, sessionCookie)).status).toBe(200);
    expect(
      (await request(loginPath, undefined, { token: invitation })).status,
    ).toBe(404);
    expect(
      (
        await request(
          `/api/v1/audience-view/${f.workspaceId}/another`,
          sessionCookie,
        )
      ).status,
    ).not.toBe(200);
    process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = "{}";
    expect((await request(view, sessionCookie)).status).toBe(403);
    process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = '{"guest":true}';
    live = false;
    expect((await request(view, sessionCookie)).status).toBe(401);
    live = true;
    expect(
      (
        await request(
          `/api/v1/audience-logout/${f.workspaceId}/${p.id}`,
          sessionCookie,
          {},
        )
      ).status,
    ).toBe(200);
    expect((await request(view, sessionCookie)).status).toBe(401);
    const replacement = (await audiences.invitation(ctx("editor"), p.id))
      .invitationFragment;
    const renewed = await begin(replacement);
    const renewedResponse = await request(
      "/auth/audience/callback?code=valid&state=" + renewed.state,
      renewed.cookie,
    );
    expect(renewedResponse.status).toBe(302);
    const renewedCookie = renewedResponse.headers
      .get("set-cookie")!
      .split(";")[0];
    expect((await request(view, renewedCookie)).status).toBe(200);
    await f.pool.query(
      "UPDATE workflow_audience_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND kind='session'",
      [f.workspaceId],
    );
    expect((await request(view, renewedCookie)).status).toBe(401);
    const pendingInvitation = (await audiences.invitation(ctx("editor"), p.id))
      .invitationFragment;
    const pending = await request(loginPath, undefined, {
      token: pendingInvitation,
    });
    expect(pending.status).toBe(200);
    const { replayProductErasure } = await import("../operations/erasure");
    const erasureDb = await f.pool.connect();
    try {
      await erasureDb.query("BEGIN");
      await replayProductErasure(erasureDb, f.workspaceId, [
        { kind: "source", id: "source-a" },
      ]);
      await erasureDb.query("COMMIT");
    } finally {
      erasureDb.release();
    }
    const rowsAfter = (
      await f.pool.query(
        "SELECT data FROM workflow_audience_sessions WHERE workspace_id=$1",
        [f.workspaceId],
      )
    ).rows;
    expect(JSON.stringify(rowsAfter)).not.toContain("external-user");
    const { inventory } = await import("../retention/inventory");
    const db = await f.pool.connect();
    try {
      const rows = await inventory(db, f.workspaceId);
      expect(
        JSON.stringify(
          rows.filter((r) => r.table === "workflow_audience_sessions"),
        ),
      ).not.toContain("accessToken");
    } finally {
      db.release();
    }
  } finally {
    if (old === undefined)
      delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    else process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = old;
    await new Promise<void>((r) => app.close(() => r()));
    await new Promise<void>((r) => provider.close(() => r()));
    await f.pool.end();
  }
}

test.each(["baseline", "cross-mode cookies", "held lifecycle disable"])(
  "external guest verified without product membership: %s",
  guestScenario,
  30000,
);
