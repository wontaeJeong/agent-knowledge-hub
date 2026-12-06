import {unstubAllEnvs} from "../../tests/support/stubs";
import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtemp, realpath, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import * as oidc from "openid-client";
import { fixture, adoptFixture } from "../test-support";
import { SourceSyncService } from "./service";
import { createRuntimeHandler } from "../runtime/http";
import { RuntimeService } from "../runtime/knowledge";
import { OidcAuth, sessionHash } from "../runtime/auth";
test("native HTTP requires fresh OIDC identity, CSRF and existing operator authority before Git reads", async () => {
  const f = await fixture();
  await adoptFixture(f.pool, f.workspaceId);
  const root = await realpath(await mkdtemp(join(tmpdir(), "akh-sync-http-")));
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-C", root, ...args]);
  git("init", "-b", "main");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.invalid");
  await mkdir(join(root, "docs"));
  await writeFile(
    join(root, "docs/a.md"),
    "## 지식: sync\nNative HTTP synthetic content",
  );
  await writeFile(
    join(root, "acl.json"),
    JSON.stringify({ "docs/a.md": ["staff"] }),
  );
  git("add", ".");
  git("commit", "-m", "synthetic");
  let groups = ["reviewers"];
  const idp = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sub: "reviewer", groups }));
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const issuer = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
  await f.pool.query(
    "UPDATE access_principals SET issuer=$1,subject='reviewer' WHERE id='reviewer'",
    [issuer],
  );
  const config = new oidc.Configuration(
    { issuer, userinfo_endpoint: issuer },
    "client",
    "synthetic",
  );
  oidc.allowInsecureRequests(config);
  const svc = new SourceSyncService(f.pool, [
    {
      id: "approved",
      workspaceId: f.workspaceId,
      principalId: "reviewer",
      issuer,
      subject: "reviewer",
      root,
      ref: "refs/heads/main",
      paths: ["docs/"],
      aclPath: "acl.json",
      groups: { staff: ["reviewer", "editor", "reader"] },
      scope: "team",
      project: "synthetic",
      targetPageId: "topic",
    },
  ]);
  await svc.initialize();
  await f.pool.query(
    "INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,subject,access_token,expires_at) VALUES($1,$2,'reviewer','csrf','reviewer','synthetic',now()+interval '1 hour')",
    [sessionHash("sync-operator"), f.workspaceId],
  );
  const auth = new OidcAuth(f.pool, config, "http://localhost", f.workspaceId, {
    reviewers: "reviewer",
  });
  const runtime = new RuntimeService(f.pool);
  const server = createServer(
    createRuntimeHandler({
      pool: f.pool,
      service: runtime,
      auth,
      origin: "http://localhost",
      workspaceId: f.workspaceId,
      sourceSync: svc,
    }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = {
    Cookie: "akh_session=sync-operator",
    Origin: "http://localhost",
    "X-CSRF-Token": "csrf",
    "Content-Type": "application/json",
  };
  const post = (body: unknown = {}, h = headers) =>
    fetch(base + "/api/v1/source-sync/approved/sync", {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
    });
  try {
    expect((await post({}, {} as typeof headers)).status).toBe(401);
    expect((await post({}, { ...headers, "X-CSRF-Token": "bad" })).status).toBe(
      403,
    );
    const result = await post();
    expect(result.status, await result.clone().text()).toBe(200);
    const receipt = await result.json();
    expect(receipt).toMatchObject({
      status: "review-required",
      published: false,
      created: [expect.stringMatching(/^git-/)],
    });
    expect((await post({ root: "/etc" })).status).toBe(400);
    const inspect = await fetch(base + "/api/v1/source-sync/approved", {
      headers,
    });
    expect(inspect.status).toBe(200);
    expect(await inspect.json()).toMatchObject({
      commit: receipt.commit,
      receipt: { published: false },
    });
    await f.pool.query(
      "UPDATE access_principals SET active=false WHERE id='reviewer'",
    );
    expect((await post()).status).toBeGreaterThanOrEqual(400);
    expect(
      (
        await f.pool.query(
          "SELECT count(*) FROM sources WHERE workspace_id=$1",
          [f.workspaceId],
        )
      ).rows[0].count,
    ).toBe("2");
  } finally {
    unstubAllEnvs();
    await Promise.all([
      new Promise<void>((r) => server.close(() => r())),
      new Promise<void>((r) => idp.close(() => r())),
    ]);
    await f.pool.end();
    await rm(root, { recursive: true, force: true });
  }
});
