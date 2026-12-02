import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { diagnose } from "./doctor.mjs";

test("diagnostics reject unsupported runtimes at the supported boundaries", () => {
  for (const [version, supported] of [
    [undefined, false],
    ["1.3.10", false],
    ["1.4.5", true],
    ["1.4.6", false],
  ]) {
    const result = diagnose({
      bunVersion: version,
      dependenciesInstalled: true,
    });
    assert.equal(result.ok, supported, version);
    if (!supported)
      assert.match(result.messages.join("\n"), /Bun.*1\.4\.5/);
  }
});

test("missing dependencies provide an actionable reproducible install command", () => {
  const result = diagnose({
    bunVersion: "1.4.5",
    dependenciesInstalled: false,
  });
  assert.equal(result.ok, false);
  assert.match(result.messages.join("\n"), /bun install --frozen-lockfile/);
});

test("diagnostic CLI fails without dependencies without reading secrets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "knowledge-doctor-"));
  try {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./doctor.mjs", import.meta.url))],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          AGENT_KNOWLEDGE_HUB_LLM_API_KEY: "must-not-print-this",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /bun install --frozen-lockfile/);
    assert.doesNotMatch(result.stdout + result.stderr, /must-not-print-this/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
