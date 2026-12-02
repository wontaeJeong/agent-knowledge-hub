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
      process.once("message", () => {
        const smallAllowed = Buffer.alloc(4096, 1)[4095] === 1;
        let oversizeDenied = false;
        try {
          Buffer.alloc(257 * 1024 * 1024, 1);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          oversizeDenied = true;
        }
        process.send({
          smallAllowed,
          oversizeDenied,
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
