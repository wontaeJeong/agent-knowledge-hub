import { test, expect } from "bun:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as oidc from "openid-client";
import { fixture, adoptFixture } from "../test-support";
import { OidcAuth, sessionHash } from "../runtime/auth";
import { RuntimeService } from "../runtime/knowledge";
import { createRuntimeHandler } from "../runtime/http";

test(
  "native OIDC company, isolated guest, public projection and default-off routes enforce current authority",
  async () => {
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
    const disabled = new Set<string>();
    await f.pool.query(
      "DELETE FROM access_grants WHERE workspace_id=$1 AND principal_id='reader'",
      [f.workspaceId],
    );
    await f.pool.query(
      "DELETE FROM access_team_members WHERE team_id=(SELECT namespace_id FROM access_spaces WHERE workspace_id=$1) AND principal_id='reader'",
      [f.workspaceId],
    );
    const provider = createServer((req, res) => {
      const sub = req.headers.authorization?.replace("Bearer ", "") ?? "";
      res.setHeader("content-type", "application/json");
      if (disabled.has(sub)) {
        res.writeHead(401);
        return res.end("{}");
      }
      res.end(JSON.stringify({ sub, groups: [sub] }));
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    const issuer = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    const configuration = new oidc.Configuration(
      { issuer, userinfo_endpoint: issuer + "/userinfo" },
      "client",
      "secret",
    );
    oidc.allowInsecureRequests(configuration);
    await f.pool.query(
      "UPDATE access_grants SET role='admin' WHERE workspace_id=$1 AND principal_id='editor'",
      [f.workspaceId],
    );
    await f.pool.query(
      "INSERT INTO access_principals(id,kind,display_name) VALUES('outside','human','Outside') ON CONFLICT DO NOTHING",
    );
    await f.pool.query(
      "UPDATE access_principals SET issuer=$1,subject=id WHERE id IN ('editor','reviewer','reader','outside')",
      [issuer],
    );
    await f.pool.query(
      "INSERT INTO memberships VALUES($1,'outside','reader')",
      [f.workspaceId],
    ); // Compatibility FK for a test session; no product grant.
    for (const who of ["editor", "reviewer", "reader", "outside"])
      await f.pool.query(
        "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',clock_timestamp()+interval '1 hour',$3,$3)",
        [sessionHash("audience-" + who), f.workspaceId, who],
      );
    await f.pool.query(
      "INSERT INTO audit(workspace_id,principal_id,operation,resource_id) VALUES($1,'editor','source.register','source-a')",
      [f.workspaceId],
    );
    await f.pool.query(
      "INSERT INTO access_source_policy(workspace_id,source_id,export_allowed) VALUES($1,'source-a',true)",
      [f.workspaceId],
    );
    const auth = new OidcAuth(
      f.pool,
      configuration,
      "http://localhost",
      f.workspaceId,
      {
        editor: "editor",
        reviewer: "reviewer",
        reader: "reader",
        outside: "reader",
      },
    );
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const originalCompanyReaders = process.env.AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON;
    process.env.AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON = '["reader"]';
    server.on(
      "request",
      createRuntimeHandler({
        pool: f.pool,
        service: new RuntimeService(f.pool),
        auth,
        origin: base,
        workspaceId: f.workspaceId,
      }),
    );
    const request = async (path: string, who?: string, body?: unknown) => {
      const r = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(who ? { cookie: "akh_session=audience-" + who } : {}),
          origin: base,
          "x-csrf-token": "csrf",
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: r.status, body: await r.json(), headers: r.headers };
    };
    const old = process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
    const prepare = async (mode: string) => {
      const p = await request("/api/v1/audiences", "editor", {
        pageId: "topic",
        version: 1,
        mode,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        title: "Public heading",
        text: '<img src="/private"> Literal text only.',
        ...(mode === "guest" ? { guestSubject: "outside" } : {}),
      });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      for (const [action, who] of [
        ["disclose", "editor"],
        ["authorize-disclosure", "reviewer"],
        ["review", "reviewer"],
        ["publish", "reviewer"],
      ])
        expect(
          (
            await request(`/api/v1/audiences/${p.body.id}/${action}`, who, {
              hash: p.body.hash,
            })
          ).status,
        ).toBe(200);
      return p.body;
    };
    try {
      delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
      for (const suffix of [
        "",
        "/raw",
        "/attachment",
        "/export",
        "/redirect",
        "/children",
        "/redeem",
      ])
        expect(
          (
            await request(
              `/api/v1/audience-view/${f.workspaceId}/unknown${suffix}`,
            )
          ).status,
        ).not.toBe(200);
      process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS =
        '{"company":true,"guest":true,"anonymous":true}';
      const company = await prepare("company"),
        path = (id: string) => `/api/v1/audience-view/${f.workspaceId}/${id}`;
      expect((await request(path(company.id))).status).toBe(401);
      expect((await request(path(company.id), "outside")).status).toBe(404);
      const companyRead = await request(path(company.id), "reader");
      expect(companyRead.status, JSON.stringify(companyRead.body)).toBe(200);
      expect(companyRead.headers.get("cache-control")).toContain("no-store");
      const publicPage = await prepare("anonymous");
      const publicRead = await request(path(publicPage.id));
      expect(publicRead.status).toBe(200);
      expect(Object.keys(publicRead.body).sort()).toEqual([
        "expiresAt",
        "mode",
        "text",
        "title",
      ]);
      expect(JSON.stringify(publicRead.body)).not.toContain("source-a");
      const evidence = process.env.AKH_AUDIENCE_SCREENSHOT_DIR;
      if (evidence) {
        const { chromium } = await import("@playwright/test");
        const browser = await chromium.launch({ channel:"chrome", headless:true });
        try {
          await mkdir(evidence, {recursive:true});
          for (const width of [1440, 390]) {
            const viewport = {width, height:1000};
            const operator = await browser.newContext({viewport});
            await operator.addCookies([{name:"akh_session",value:"audience-editor",url:base}]);
            const manage = await operator.newPage();
            await manage.goto(base + "/?app=1&space=" + f.workspaceId + "#access");
            await manage.getByRole("link",{name:"공개 범위별 발행"}).click();
            await manage.getByLabel("발행 ID",{exact:true}).fill(publicPage.id);
            await manage.getByRole("button",{name:"불러오기",exact:true}).click();
            await manage.getByRole("heading",{name:"Public heading",exact:true}).waitFor();
            expect(await manage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            await manage.screenshot({path:join(evidence,`operator-${width}.png`),fullPage:true});
            const visitor = await browser.newContext({viewport});
            const visit = await visitor.newPage();
            await visit.goto(base + "/?audience=1&space=" + f.workspaceId + "&publication=" + publicPage.id);
            await visit.getByText("Literal text only.",{exact:false}).waitFor();
            expect(await visit.locator("article img, article a").count()).toBe(0);
            expect(await visit.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            await visit.screenshot({path:join(evidence,`visitor-${width}.png`),fullPage:true});
            await operator.close();
            await visitor.close();
          }
        } finally {
          await browser.close();
        }
      }

      for (const suffix of [
        "/raw",
        "/attachment",
        "/export",
        "/redirect",
        "/children",
        "?token=ignored",
      ])
        expect((await request(path(publicPage.id) + suffix)).status).not.toBe(
          200,
        );
      process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = "{}";
      for (const p of [company, publicPage])
        expect((await request(path(p.id), "outside")).status).toBe(403);
      process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS =
        '{"company":true,"guest":true,"anonymous":true}';
      expect(
        (
          await request(
            `/api/v1/audiences/${publicPage.id}/revoke`,
            "editor",
            {},
          )
        ).status,
      ).toBe(200);
      expect((await request(path(publicPage.id))).status).toBe(404);
      await f.pool.query(
        "DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='editor'",
        [f.workspaceId],
      );
      expect((await request(path(company.id), "reader")).status).not.toBe(200);
    } finally {
      if (old === undefined)
        delete process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS;
      else process.env.AGENT_KNOWLEDGE_HUB_FEATURE_DEFAULTS = old;
      if (originalCompanyReaders === undefined)
        delete process.env.AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON;
      else process.env.AKH_COMPANY_AUDIENCE_PRINCIPALS_JSON = originalCompanyReaders;
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => provider.close(() => r()));
      await f.pool.end();
    }
  },
  process.env.AKH_AUDIENCE_SCREENSHOT_DIR ? 120000 : 30000,
);
