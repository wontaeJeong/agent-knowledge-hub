import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSelection } from "../../src/domain/imports";
import { hash } from "./parser";
import { isolatedParse, spawnParser } from "./isolated-parser";

const testLinux = test.skipIf(process.platform !== "linux");

testLinux("bounded child parses bytes over IPC and respects its parent deadline", async () => {
  const bytes = Buffer.from("bounded import");
  const files = [{ id: "one", name: "note.txt", bytes, sha256: hash(bytes) }];
  const result = await isolatedParse(files, defaultSelection);
  expect(result.records[0]?.text).toBe("bounded import");
  await expect(isolatedParse(files, defaultSelection, 1)).rejects.toThrow("PARSER_LIMIT");
});

testLinux("parser's own kernel limit blocks excess allocation and its environment excludes parent and dotenv secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "akh-parser-limit-"));
  const marker = "AKH_TEST_PARSER_INHERIT";
  const previous = process.env[marker];
  process.env[marker] = "synthetic";
  try {
    const probe = join(root, "probe.ts");
    await writeFile(join(root, ".env"), "AKH_TEST_PARSER_DOTENV=synthetic\n");
    await writeFile(probe, `
      import { readFileSync } from "node:fs";
      process.once("message", () => {
        const limits = readFileSync("/proc/self/limits", "utf8");
        const bounded = /^Max data size\\s+268435456\\s+268435456\\s+bytes/m.test(limits);
        const clean = !process.env.AKH_TEST_PARSER_INHERIT && !process.env.AKH_TEST_PARSER_DOTENV;
        let denied = false;
        try { Buffer.alloc(257 * 1024 * 1024, 1); }
        catch (e) { denied = e instanceof RangeError; }
        process.send({ bounded, clean, denied });
      });
    `);
    const reply = await new Promise((resolve, reject) => {
      const child = spawnParser(probe, root);
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("message", (value) => { resolve(value); child.kill("SIGKILL"); });
      child.once("error", reject);
      child.once("exit", () => { clearTimeout(timer); reject(Error("probe exited")); });
      child.send({});
    });
    expect(reply).toEqual({ bounded: true, clean: true, denied: true });
  } finally {
    if (previous === undefined) delete process.env[marker];
    else process.env[marker] = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("host parser requires a Linux worker when the kernel limit is unavailable", async () => {
  await expect(isolatedParse([], defaultSelection)).rejects.toThrow("PARSER_REQUIRES_LINUX");
});
