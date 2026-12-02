import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkStaticSite } from "./smoke.mjs";

const html =
  '<!doctype html><div id="root"></div><script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css"><link rel="icon" href="/brand/favicon.svg">';
const assets = {
  "/": ["text/html", html],
  "/assets/app.js": ["application/javascript", "console.log('fixture')"],
  "/assets/app.css": ["text/css", "body { color: black }"],
  "/brand/favicon.svg": [
    "image/svg+xml",
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  ],
};
const servers = new Set();
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
});

async function fixture(overrides = {}) {
  const routes = { ...assets, ...overrides };
  const server = http.createServer((req, res) => {
    const route = routes[req.url];
    res.writeHead(route ? 200 : 404, {
      "Content-Type": route?.[0] || "text/plain",
    });
    res.end(route?.[1] || "not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.add(server);
  return `http://127.0.0.1:${server.address().port}`;
}

test("smoke accepts a complete static build served over HTTP", async () => {
  await checkStaticSite(await fixture());
});
for (const url of ["/assets/app.js", "/assets/app.css", "/brand/favicon.svg"]) {
  test(`smoke rejects missing referenced asset ${url}`, async () => {
    await assert.rejects(
      checkStaticSite(await fixture({ [url]: null })),
      /404/,
    );
  });
}
test("smoke rejects SPA HTML fallback masquerading as JavaScript", async () => {
  await assert.rejects(
    checkStaticSite(await fixture({ "/assets/app.js": ["text/html", html] })),
    /Content-Type/,
  );
});
test("smoke rejects fallback success for an unknown file", async () => {
  await assert.rejects(
    checkStaticSite(
      await fixture({ "/__smoke_missing__.txt": ["text/html", html] }),
    ),
    /404/,
  );
});
test("smoke rejects an empty application shell", async () => {
  await assert.rejects(
    checkStaticSite(await fixture({ "/": ["text/html", "<html></html>"] })),
    /root|script/,
  );
});

async function runCLI(cwd, port, args = []) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./smoke.mjs", import.meta.url)), ...args],
    {
      cwd,
      env: { ...process.env, AGENT_KNOWLEDGE_HUB_DEMO_PORT: String(port) },
    },
  );
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  child.stderr.on("data", (data) => {
    output += data;
  });
  const status = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return { status, output };
}
async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
for (const broken of [false, true]) {
  test(`local smoke stops its demo child after ${broken ? "failure" : "success"}`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "knowledge-smoke-"));
    const port = await freePort();
    try {
      for (const [url, [, body]] of Object.entries(assets)) {
        if (broken && url === "/assets/app.js") continue;
        const filename = join(
          cwd,
          "dist",
          url === "/" ? "index.html" : url.slice(1),
        );
        await mkdir(join(filename, ".."), { recursive: true });
        await writeFile(filename, body);
      }
      const result = await runCLI(cwd, port);
      assert.equal(result.status, broken ? 1 : 0, result.output);
      await assert.rejects(
        fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(1000),
        }),
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15000);
}
test("local smoke reports a missing build without hanging", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "knowledge-no-build-"));
  try {
    const result = await runCLI(cwd, await freePort());
    assert.equal(result.status, 1);
    assert.match(result.output, /bun.*build/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 15000);
test("URL-mode CLI propagates a failed HTTP check", async () => {
  const base = await fixture({ "/assets/app.js": null });
  const result = await runCLI(process.cwd(), 8080, [base]);
  assert.equal(result.status, 1);
  assert.match(result.output, /404/);
});

test("Bun development server rebuilds a changed entry and restricts host and public files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "knowledge-web-"));
  const script = fileURLToPath(new URL("./serve-web.mjs", import.meta.url));
  const entry = join(cwd, "src", "main.tsx");
  let child;
  try {
    await mkdir(join(cwd, "public", "fonts"), { recursive: true });
    await mkdir(join(cwd, "src"));
    await writeFile(
      join(cwd, "index.html"),
      '<head></head><div id="root"></div><script type="module" src="/src/main.tsx"></script>',
    );
    await writeFile(join(cwd, "src", "lazy.ts"), 'import "./lazy.css";');
    await writeFile(
      join(cwd, "src", "lazy.css"),
      ".lazy-fixture { color: green; } @font-face { font-family: fixture; src: url(/fonts/fixture.woff2); }",
    );
    const fontFixture = "font-fixture";
    await writeFile(join(cwd, "public", "fonts", "fixture.woff2"), fontFixture);
    await writeFile(entry, 'console.log("first-source"); import("./lazy");');
    child = Bun.spawn(
      [
        process.execPath,
        script,
        "--dev",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--strictPort",
      ],
      { cwd, stdout: "pipe", stderr: "inherit" },
    );
    const line = new TextDecoder().decode(
      (await child.stdout.getReader().read()).value,
    );
    const base = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    assert.ok(base, line);
    const bundleUrl = async () => {
      const page = await fetch(base, { headers: { Host: "terminal.local" } });
      assert.equal(page.status, 200);
      const script = (await page.text()).match(
        /src="(\/assets\/[^"]+\.js)"/,
      )?.[1];
      assert.ok(script);
      return new URL(script, base);
    };
    const html = await (await fetch(base)).text();
    const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)];
    assert.equal(styles.length, 1);
    const css = await (await fetch(new URL(styles[0][1], base))).text();
    assert.match(css, /\.lazy-fixture/);
    const font = css.match(/(\/fonts\/fixture\.woff2)/)?.[1];
    assert.ok(font, css);
    assert.equal(await (await fetch(new URL(font, base))).text(), fontFixture);
    const first = await bundleUrl();
    assert.match(await (await fetch(first)).text(), /first-source/);
    assert.equal(
      (await fetch(first, { headers: { Host: "unlisted.invalid" } })).status,
      403,
    );
    assert.equal((await fetch(new URL("/src/main.tsx", base))).status, 404);
    assert.equal((await fetch(new URL("/api/model", base))).status, 404);
    const socket = new WebSocket(
      base.replace("http:", "ws:") + "__dev/changes",
    );
    try {
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      const refreshed = new Promise((resolve) => {
        socket.onmessage = (event) => resolve(event.data);
      });
      await writeFile(entry, 'console.log("second-source");');
      assert.equal(await refreshed, "reload");
      const updated = await bundleUrl();
      assert.notEqual(updated.href, first.href);
      assert.match(await (await fetch(updated)).text(), /second-source/);
    } finally {
      socket.close();
    }
    const occupied = Bun.spawn(
      [
        process.execPath,
        script,
        "--dev",
        "--host",
        "127.0.0.1",
        "--port",
        new URL(base).port,
        "--strictPort",
      ],
      { cwd, stderr: "pipe" },
    );
    assert.notEqual(await occupied.exited, 0);
    assert.match(await new Response(occupied.stderr).text(), /EADDRINUSE/);
  } finally {
    child?.kill();
    await child?.exited;
    await rm(cwd, { recursive: true, force: true });
  }
});
