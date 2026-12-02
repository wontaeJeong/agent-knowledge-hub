import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSelection } from "../../src/domain/imports";
import { isolatedParse, spawnParser } from "./isolated-parser";
import { hash, parseImport, type ParserFile } from "./parser";

const testDarwin = test.skipIf(process.platform !== "darwin");
function source(name: string, body: string | Buffer): ParserFile {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return { id: name, name, bytes, sha256: hash(bytes) };
}

// One DEFLATE-compressed Slack JSON export, including its central directory.
const archive = Buffer.from(
  "UEsDBBQAAAAIAJ1eXl0oTAqHPQAAAEUAAAAUAAAAY2hhdC8yMDI2LTEwLTIwLmpzb26LrlYqKVayUlAyNLc0MjG1MDAw0DMAAUMlHQWl0uLUIpBkKJhXklpRAuKFhPgomBm82dKh8GH+jAal2lgAUEsBAhQDFAAAAAgAnV5eXShMCoc9AAAARQAAABQAAAAAAAAAAAAAAIABAAAAAGNoYXQvMjAyNi0xMC0yMC5qc29uUEsFBgAAAAABAAEAQgAAAG8AAAAAAA==",
  "base64",
);

testDarwin(
  "native macOS IPC preserves records, stable IDs, anchors, formats and warnings across mixed imports",
  async () => {
    const files = [
      source(
        "chat.txt",
        "--------------- 2026년 10월 19일 월요일 ---------------\n[민수] [오전 9:00] 점검 😀\n다음 줄",
      ),
      source("note.md", "# 회의록"),
      source(
        "records.json",
        JSON.stringify({
          schemaVersion: 1,
          records: [
            {
              id: "m1",
              text: "정정",
              timestamp: "2026-10-20T10:00:00+09:00",
              event: "edited",
            },
          ],
        }),
      ),
      source(
        "stream.jsonl",
        '{"ts":"1792458000.111111","text":"첫 줄"}\n{"subtype":"message_deleted","deleted_ts":"1792458000.111111"}',
      ),
      source(
        "quotes.csv",
        'id,author,text,timestamp,conversation\r\n1,Lee,"quoted, row\nand newline",2026-10-20T01:00:00Z,ops',
      ),
      source("slack.zip", archive),
      source("users.json", "[]"),
    ];
    const selection = {
      ...defaultSelection,
      namespace: "synthetic",
      timezone: "Asia/Seoul",
    } as const;
    const expected = await parseImport(files, selection);
    const actual = await isolatedParse(files, selection);
    expect(actual).toEqual(expected);
    expect(
      actual.records.some(
        ({ anchor }) => anchor.entry === "chat/2026-10-20.json",
      ),
    ).toBe(true);
    expect(
      actual.warnings.some(({ code }) => code === "METADATA_NOT_IDENTITY"),
    ).toBe(true);
    const selected = {
      ...selection,
      excludedIds: [expected.records[0].id],
      from: "2026-10-20",
    };
    expect(await isolatedParse(files, selected)).toEqual(
      await parseImport(files, selected),
    );
  },
  25_000,
);

testDarwin(
  "native macOS accepts legacy Korean and UTF-16LE input with the canonical decoder",
  async () => {
    const cases = [
      ["euc-kr", Buffer.from([0xb0, 0xa1, 0xb3, 0xaa, 0xb4, 0xd9]), "가나다"],
      ["utf-16le", Buffer.from("\uFEFF참고 😀", "utf16le"), "참고 😀"],
    ] as const;
    for (const [encoding, bytes, text] of cases) {
      const files = [source("legacy.txt", bytes)];
      const selection = { ...defaultSelection, encoding };
      const parsed = await isolatedParse(files, selection);
      expect(parsed).toEqual(await parseImport(files, selection));
      expect(parsed.records[0]?.text).toBe(text);
    }
  },
  25_000,
);

testDarwin(
  "native macOS preserves parser errors, deadline and recovery on the next import",
  async () => {
    const broken = [
      [source("data.json", "{"), "INVALID_JSON"],
      [source("damaged.zip", archive.subarray(0, 44)), "INVALID_ARCHIVE"],
      [source("bad.txt", Buffer.from([0xff])), "ENCODING_REQUIRED"],
      [source("nul.txt", "visible\0trailing"), "ENCODING_REQUIRED"],
      [
        { ...source("stale.md", "note"), sha256: "0".repeat(64) },
        "INPUT_CHANGED",
      ],
    ] as const;
    for (const [file, code] of broken) {
      await expect(isolatedParse([file], defaultSelection)).rejects.toThrow(
        code,
      );
    }
    const files = [source("next.txt", "after timeout")];
    await expect(isolatedParse(files, defaultSelection, 1)).rejects.toThrow(
      "PARSER_LIMIT",
    );
    expect(
      (await isolatedParse(files, defaultSelection)).records[0]?.text,
    ).toBe("after timeout");
  },
  25_000,
);

testDarwin(
  "the real macOS guest denies over-budget typed arrays and heap objects inside a secret-free child",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "akh-darwin-parser-"));
    const marker = "AKH_TEST_DARWIN_PARSER_PARENT";
    const previous = process.env[marker];
    try {
      process.env[marker] = "synthetic";
      await writeFile(
        join(root, ".env"),
        "AKH_TEST_DARWIN_PARSER_DOTENV=synthetic\n",
      );
      const runtime = new URL("./portable/runtime.mjs", import.meta.url).href;
      const probe = join(root, "limit.mjs");
      await writeFile(
        probe,
        `
      import { createParserContext } from ${JSON.stringify(runtime)};
      process.once("message", async () => {
        // Trusted test expressions use the same factory as production parsing.
        async function evaluate(source) {
          const context = await createParserContext();
          try {
            const result = context.evalCode(source);
            if (result.error) {
              const error = context.dump(result.error);
              result.error.dispose();
              return { error: String(error?.message || error) };
            }
            const value = context.dump(result.value);
            result.value.dispose();
            return { value };
          } finally { context.dispose(); }
        }
        const ordinary = await evaluate("new Uint8Array(16 * 1024 * 1024).length");
        const typedArray = await evaluate("new Uint8Array(257 * 1024 * 1024).length");
        const liveObjects = await evaluate("const a = []; for (let i = 0; i < 8192; i++) a.push(new Array(8192).fill(i)); a[8191][0]");
        process.send({
          ordinary, typedArray, liveObjects,
          clean: !process.env.AKH_TEST_DARWIN_PARSER_PARENT && !process.env.AKH_TEST_DARWIN_PARSER_DOTENV,
        });
      });
    `,
      );
      const child = spawnParser(probe, root);
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 25_000);
      try {
        const response = Promise.race([
          once(child, "message").then(([reply]) => reply),
          closed.then(() => {
            throw Error("native parser probe exited before reporting its cap");
          }),
        ]);
        child.send({});
        expect(await response).toMatchObject({
          ordinary: { value: 16 * 1024 * 1024 },
          typedArray: { error: expect.stringMatching(/out of memory/i) },
          liveObjects: { error: expect.stringMatching(/out of memory/i) },
          clean: true,
        });
      } finally {
        clearTimeout(timeout);
        child.kill("SIGKILL");
        await closed;
      }
      const files = [source("resume.txt", "after allocation refusal")];
      expect(
        (await isolatedParse(files, defaultSelection)).records[0]?.text,
      ).toBe("after allocation refusal");
    } finally {
      if (previous === undefined) delete process.env[marker];
      else process.env[marker] = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
