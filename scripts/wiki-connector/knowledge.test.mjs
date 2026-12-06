import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  readFile,
  symlink,
  mkdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { openClient } from "./client.mjs";

const supported = ["darwin", "linux"].includes(process.platform);

test(
  "explicit selected source survives an unknown response and reconnects with the same key without retaining raw content",
  { skip: !supported },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "akh-selected-"));
    const directory = join(root, "state");
    await writeFile(join(root, "notes.md"), "SELECTED RAW BODY");
    let drop = true;
    const registered = new Map();
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const q = JSON.parse(raw);
      if (q.action === "knowledge-capabilities") {
        res.end(JSON.stringify({ schemaVersion: "1.0", referenceOnly: true }));
        return;
      }
      if (q.action !== "knowledge-register") {
        res.writeHead(400).end(JSON.stringify({ code: "VALIDATION_FAILED" }));
        return;
      }
      const k = q.input.idempotency_key;
      if (!registered.has(k))
        registered.set(k, {
          source_id: "raw-new",
          status: "registered",
          published: false,
        });
      if (drop) {
        drop = false;
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(registered.get(k)));
    }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const options = {
      directory,
      url: `http://127.0.0.1:${server.address().port}/api/v1/connector`,
      token: "fixture",
      sourceRoot: root,
    };
    let c = await openClient(options);
    try {
      await assert.rejects(
        () =>
          c.registerSource({
            id: "pick-1",
            file: "notes.md",
            source: {
              title: "Notes",
              targetPageId: "topic",
              scope: "private",
              readers: ["editor"],
            },
          }),
        /CONNECTION_FAILED/,
      );
      const stored = await readFile(join(directory, "state.json"), "utf8");
      assert.equal(stored.includes("SELECTED RAW BODY"), false);
      assert.equal((await c.knowledgeStatus())[0].status, "outcome-unknown");
      await c.close();
      c = await openClient(options);
      assert.equal((await c.resumeKnowledge("pick-1")).source_id, "raw-new");
      assert.equal(registered.size, 1);
      assert.equal((await c.knowledgeStatus())[0].status, "registered");
    } finally {
      await c.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "source selection rejects escapes, secrets and changed queued source before transmission",
  { skip: !supported },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "akh-path-"));
    const outside = await mkdtemp(join(tmpdir(), "akh-outside-"));
    await writeFile(join(outside, "outside.md"), "outside");
    await symlink(join(outside, "outside.md"), join(root, "link.md"));
    await mkdir(join(root, ".aws"));
    await writeFile(join(root, ".aws", "credentials"), "secret");
    await writeFile(join(root, "notes.md"), "before");
    const c = await openClient({
      directory: join(root, "state"),
      sourceRoot: root,
      url: "http://127.0.0.1:1/api/v1/connector",
      token: "fixture",
    });
    await assert.rejects(
      () => c.knowledge({ id: "bad", kind: "unsupported" }),
      /VALIDATION_FAILED/,
    );
    const select = (file) =>
      c.registerSource({
        id: "same-key",
        file,
        source: {
          title: "Notes",
          targetPageId: "topic",
          scope: "private",
          readers: ["editor"],
        },
      });
    try {
      await assert.rejects(() => select("link.md"), /SOURCE_PATH_DENIED/);
      await assert.rejects(() => select("../outside.md"), /SOURCE_PATH_DENIED/);
      await assert.rejects(
        () => select(".aws/credentials"),
        /SOURCE_PATH_DENIED/,
      );
      await assert.rejects(() => select("notes.md"), /CONNECTION_FAILED/);
      await writeFile(join(root, "notes.md"), "after");
      await assert.rejects(
        () => c.resumeKnowledge("same-key"),
        /SELECTED_SOURCE_CHANGED/,
      );
    } finally {
      await c.close();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  },
);

// Run the real reader in an isolated process so the deterministic filesystem
// scheduling hooks never affect concurrent tests or the connector process cwd.
// This instrumentation uses Node built-in module synchronization. The normal
// selection, file validation and reconnect paths run in the Bun suite too.
for (const mode of [
  "final-open",
  "enter-selected",
  "enter-root",
  "open-directory",
  "final-symlink",
  "partial-read",
  "growing-file",
  "child-failure",
  "unsupported-platform",
]) {
  test(
    `selected read boundary: ${mode}`,
    { skip: !supported || !!process.versions.bun },
    async () => {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const root = await mkdtemp(join(tmpdir(), "akh-selected-race-"));
      const { realpath } = await import("node:fs/promises");
      const base = await realpath(root);
      const approved = join(base, "approved");
      const directory = join(approved, "selected");
      const outside = join(base, "outside");
      await mkdir(directory, { recursive: true });
      await mkdir(outside);
      await writeFile(join(directory, "notes.md"), "APPROVED_SELECTED_CONTENT");
      await writeFile(join(outside, "notes.md"), "OUTSIDE_ROOT_CONTENT");
      const hook = join(base, "schedule.mjs");
      // Only alter scheduling around actual OS operations; reads still use real fds.
      await writeFile(
        hook,
        `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const directory = ${JSON.stringify(directory)}, outside = ${JSON.stringify(outside)};
    const mode = ${JSON.stringify(mode)};
    const replaced = mode === 'enter-root' ? ${JSON.stringify(approved)} : directory;
    const marker = ${JSON.stringify(join(base, "swaps"))};
    function replace() {
      fs.renameSync(replaced, replaced + '-saved');
      fs.symlinkSync(outside, replaced);
      fs.appendFileSync(marker, 'swap\\n');
    }
    function restore() { fs.unlinkSync(replaced); fs.renameSync(replaced + '-saved', replaced); }
    const originalOpen = fs.promises.open;
    fs.promises.open = async function(file, ...args) {
      if (mode !== 'final-open' || file !== directory + '/notes.md') return originalOpen.call(this, file, ...args);
      replace();
      try { return await originalOpen.call(this, file, ...args); } finally { restore(); }
    };
    const selectedFds = new Set();
    const originalChdir = process.chdir;
    process.chdir = function(component) {
      if ((mode === 'enter-selected' && component === 'selected') ||
          (mode === 'enter-root' && component === 'approved')) {
        replace();
        try { return originalChdir.call(this, component); } finally { restore(); }
      }
      try { return originalChdir.call(this, component); }
      finally { if (mode === 'open-directory' && component === 'selected') restore(); }
    };
    const originalStat = fs.fstatSync;
    fs.fstatSync = function(fd, ...args) {
      const stat = originalStat.call(this, fd, ...args);
      if (mode === 'growing-file' && selectedFds.has(fd)) {
        fs.writeFileSync(directory + '/notes.md', 'a'.repeat(400001));
        fs.appendFileSync(marker, 'grow\\n');
      }
      return stat;
    };
    const originalRead = fs.readSync;
    fs.readSync = function(fd, buffer, offset, length, position) {
      if (selectedFds.has(fd)) {
        fs.appendFileSync(${JSON.stringify(join(base, "reads"))}, 'read\\n');
        if (mode === 'partial-read') length = Math.min(length, 7);
      }
      return originalRead.call(this, fd, buffer, offset, length, position);
    };
    const originalSync = fs.openSync;
    fs.openSync = function(file, ...args) {
      if (mode === 'open-directory' && file === 'selected') {
        replace();
        try { return originalSync.call(this, file, ...args); }
        catch (error) { restore(); throw error; }
      }
      if (file !== 'notes.md') return originalSync.call(this, file, ...args);
      if (mode === 'final-symlink') {
        fs.renameSync(directory + '/notes.md', directory + '/notes-saved.md');
        fs.symlinkSync(outside + '/notes.md', directory + '/notes.md');
        fs.appendFileSync(marker, 'swap\\n');
      }
      if (mode === 'final-open') replace();
      try {
        const fd = originalSync.call(this, file, ...args);
        selectedFds.add(fd);
        if (originalStat.call(fs, fd).ino === fs.statSync(outside + '/notes.md').ino)
          fs.appendFileSync(${JSON.stringify(join(base, "outside-opened"))}, 'outside');
        return fd;
      } finally {
        if (mode === 'final-open') restore();
        if (mode === 'final-symlink') {
          fs.unlinkSync(directory + '/notes.md');
          fs.renameSync(directory + '/notes-saved.md', directory + '/notes.md');
        }
      }
    };
    const originalExec = cp.execFile;
    cp.execFile = function(exe, args, ...rest) {
      return originalExec.call(this, exe, ['--import', import.meta.url, ...args], ...rest);
    };
    syncBuiltinESMExports();
    if (process.argv[1]?.endsWith('/read-selected-child.mjs')) {
      if (process.env.AKH_TEST_SECRET || process.env.PATH || process.env.NODE_OPTIONS) throw Error('child inherited environment');
      if (mode === 'child-failure') {
        process.stdout.write('PARTIAL_PRIVATE_CONTENT');
        process.exit(3);
      }
      if (mode === 'unsupported-platform') Object.defineProperty(process, 'platform', { value: 'win32' });
    }
  `,
      );
      try {
        await promisify(execFile)(
          process.execPath,
          [
            "--import",
            hook,
            "--input-type=module",
            "--eval",
            `
      import assert from 'node:assert/strict';
      import { knowledgeMethods } from ${JSON.stringify(new URL("./knowledge.mjs", import.meta.url).href)};
      const initialCwd = process.cwd();
      let transmitted, requests = 0;
      const api = knowledgeMethods({ state: {}, persist: async () => {}, run: f => f(),
        sourceRoot: ${JSON.stringify(approved)}, request: async (action, input) => {
          requests++;
          if (action === 'knowledge-capabilities') return { schemaVersion: '1.0', referenceOnly: true };
          transmitted = input.artifact.content;
          return { source_id: 'synthetic', status: 'registered' };
        }});
      const selected = { id: 'selected-race', file: 'selected/notes.md',
        source: { title: 'Notes', targetPageId: 'topic', readers: ['owner'] }};
      const mode = ${JSON.stringify(mode)};
      if (['final-open', 'partial-read'].includes(mode)) {
        await api.registerSource(selected);
        assert.equal(transmitted, 'APPROVED_SELECTED_CONTENT');
      } else {
        const code = mode === 'growing-file' ? 'SOURCE_FILE_INVALID' : mode === 'unsupported-platform' ? 'SOURCE_PLATFORM_UNSUPPORTED' : 'SOURCE_PATH_DENIED';
        await assert.rejects(() => api.registerSource(selected), { message: code });
        assert.equal(requests, 0);
        assert.equal(transmitted, undefined);
      }
      assert.equal(process.cwd(), initialCwd);
    `,
          ],
          {
            env: {
              ...process.env,
              AKH_TEST_SECRET: "synthetic-secret-must-not-inherit",
            },
          },
        );
        if (
          [
            "final-open",
            "enter-selected",
            "enter-root",
            "open-directory",
            "final-symlink",
            "growing-file",
          ].includes(mode)
        )
          assert.ok((await readFile(join(base, "swaps"), "utf8")).length > 0);
        if (mode === "partial-read")
          assert.ok(
            (await readFile(join(base, "reads"), "utf8")).split("\n").length >
              5,
          );
        if (
          [
            "enter-selected",
            "enter-root",
            "open-directory",
            "final-symlink",
            "child-failure",
            "unsupported-platform",
          ].includes(mode)
        )
          await assert.rejects(() => readFile(join(base, "reads")), {
            code: "ENOENT",
          });
        await assert.rejects(() => readFile(join(base, "outside-opened")), {
          code: "ENOENT",
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test(
  "selected file type, content and size guards reject before requests while in-root aliases remain valid",
  { skip: !supported },
  async () => {
    const { knowledgeMethods } = await import("./knowledge.mjs");
    const root = await mkdtemp(join(tmpdir(), "akh-selected-limits-"));
    let requests = 0;
    const api = knowledgeMethods({
      state: {},
      persist: async () => {},
      run: (f) => f(),
      sourceRoot: root,
      request: async (action, input) => {
        requests++;
        if (action === "knowledge-capabilities")
          return { schemaVersion: "1.0", referenceOnly: true };
        assert.equal(input.artifact.content, "permitted");
        return { source_id: "synthetic", status: "registered" };
      },
    });
    const select = (file) =>
      api.registerSource({
        id: "limits",
        file,
        source: { title: "Notes", targetPageId: "topic", readers: ["owner"] },
      });
    try {
      for (const content of [
        "",
        "\0text",
        "x".repeat(100001),
        "x".repeat(400001),
      ]) {
        await writeFile(join(root, "notes.md"), content);
        await assert.rejects(() => select("notes.md"), /SOURCE_FILE_INVALID/);
      }
      await writeFile(join(root, "notes.md"), Buffer.from([0xff]));
      await assert.rejects(() => select("notes.md"), /SOURCE_FILE_INVALID/);
      await mkdir(join(root, "folder"));
      await assert.rejects(() => select("folder"), /SOURCE_FILE_INVALID/);
      assert.equal(requests, 0);
      await writeFile(join(root, "notes.md"), "permitted");
      await symlink(join(root, "notes.md"), join(root, "alias.md"));
      assert.equal((await select("alias.md")).status, "registered");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "unavailable platform stops selected-source registration before any network request",
  { skip: supported },
  async () => {
    const { knowledgeMethods } = await import("./knowledge.mjs");
    const root = await mkdtemp(join(tmpdir(), "akh-platform-"));
    try {
      await writeFile(join(root, "notes.md"), "selected");
      const methods = knowledgeMethods({
        state: {},
        persist: async () => {},
        run: (operation) => operation(),
        sourceRoot: root,
        request: () => assert.fail("unsupported platform sent a request"),
      });
      await assert.rejects(
        () =>
          methods.registerSource({
            id: "selection",
            file: "notes.md",
            source: {
              title: "Notes",
              targetPageId: "topic",
              readers: ["owner"],
            },
          }),
        /SOURCE_PLATFORM_UNSUPPORTED/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
