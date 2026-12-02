import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSelection } from "../../src/domain/imports";
import { hash } from "./parser";
import { isolatedParse, spawnParser } from "./isolated-parser";

const testWindows = test.skipIf(process.platform !== "win32");

testWindows(
  "a native Windows parser reads selected bytes and honors its deadline",
  async () => {
    const bytes = Buffer.from("Windows parser input");
    const files = [
      { id: "note", name: "note.txt", bytes, sha256: hash(bytes) },
    ];
    const parsed = await isolatedParse(files, defaultSelection);
    expect(parsed.records[0]?.text).toBe("Windows parser input");
    await expect(isolatedParse(files, defaultSelection, 1)).rejects.toThrow(
      "PARSER_LIMIT",
    );
  },
);

testWindows(
  "the parser's Windows job rejects a private commit over 256 MiB before processing IPC input",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "akh-windows-parser-"));
    const previous = process.env.AKH_TEST_PARSER_INHERIT;
    process.env.AKH_TEST_PARSER_INHERIT = "synthetic";
    try {
      await writeFile(join(root, ".env"), "AKH_TEST_PARSER_DOTENV=synthetic\n");
      const probe = join(root, "probe.mjs");
      await writeFile(
        probe,
        `
      import { dlopen } from "bun:ffi";
      const os = dlopen("kernel32.dll", {
        QueryInformationJobObject: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
        VirtualAlloc: { args: ["ptr", "usize", "u32", "u32"], returns: "ptr" },
        VirtualFree: { args: ["ptr", "usize", "u32"], returns: "i32" },
      }).symbols;
      process.once("message", () => {
        const limits = Buffer.alloc(144);
        const queried = os.QueryInformationJobObject(null, 9, limits, limits.length, null);
        // MEM_COMMIT | MEM_RESERVE charges private pages; PAGE_READWRITE.
        const small = os.VirtualAlloc(null, 4096, 0x3000, 4);
        const oversize = os.VirtualAlloc(null, 257 * 1024 * 1024, 0x3000, 4);
        if (small) os.VirtualFree(small, 0, 0x8000);
        if (oversize) os.VirtualFree(oversize, 0, 0x8000);
        process.send({
          configured: Boolean(queried) && (limits.readUInt32LE(16) & 0x2100) === 0x2100,
          bytes: Number(limits.readBigUInt64LE(112)),
          smallAllowed: Boolean(small),
          oversizeDenied: !oversize,
          clean: !process.env.AKH_TEST_PARSER_INHERIT && !process.env.AKH_TEST_PARSER_DOTENV,
        });
      });`,
      );
      const child = spawnParser(probe, root);
      const exit = new Promise<void>((resolve) =>
        child.once("close", () => resolve()),
      );
      try {
        const response = await new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(Error("Windows parser probe timed out")),
            10_000,
          );
          child.once("message", (value) => {
            clearTimeout(timer);
            resolve(value);
          });
          child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            reject(Error("Windows parser probe exited " + code));
          });
          child.send({});
        });
        expect(response).toEqual({
          configured: true,
          bytes: 256 * 1024 * 1024,
          smallAllowed: true,
          oversizeDenied: true,
          clean: true,
        });
      } finally {
        child.kill("SIGKILL");
        await exit;
      }
    } finally {
      if (previous === undefined) delete process.env.AKH_TEST_PARSER_INHERIT;
      else process.env.AKH_TEST_PARSER_INHERIT = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
