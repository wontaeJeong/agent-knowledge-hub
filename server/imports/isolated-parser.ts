import { spawn, type SpawnOptions } from "node:child_process";
import { boundWindowsParser } from "./windows-parser-job.mjs";
import { fileURLToPath } from "node:url";
import type { ParserFile } from "./parser";
import type { ImportSelection, ParsedImport } from "../../src/domain/imports";
const dataLimit = 256 * 1024 * 1024;

export function spawnParser(entry: string, cwd = process.cwd()) {
  const args = ["--no-env-file", entry];
  const options: SpawnOptions = {
    cwd,
    env: {
      LANG: "C.UTF-8",
      NODE_ENV: "production",
      // Darwin bounds the guest's Wasm memory. The other hosts also need
      // Bun's own allocations to fit within their process allocation limit.
      ...(process.platform === "darwin"
        ? {}
        : {
            BUN_JSC_useJIT: "false",
            BUN_JSC_structureHeapSizeInKB: "65536",
            MIMALLOC_ARENA_RESERVE: "8192",
            MALLOC_ARENA_MAX: "1",
          }),
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced",
  };
  if (process.platform === "win32") {
    return boundWindowsParser(
      () => spawn(process.execPath, args, options),
      dataLimit,
    );
  }
  if (process.platform === "linux") {
    return spawn(
      "/usr/bin/prlimit",
      [`--data=${dataLimit}:${dataLimit}`, "--", process.execPath, ...args],
      options,
    );
  }
  if (process.platform === "darwin")
    return spawn(process.execPath, args, options);
  throw Error("PARSER_UNSUPPORTED_PLATFORM");
}

export async function isolatedParse(
  files: ParserFile[],
  selection: ImportSelection,
  timeout = 30_000,
): Promise<ParsedImport> {
  return new Promise((resolve, reject) => {
    const child = spawnParser(
      fileURLToPath(new URL("./parser-child.ts", import.meta.url)),
    );
    let settled = false;
    const done = (error: Error | null, result?: ParsedImport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => done(Error("PARSER_LIMIT")), timeout);
    timer.unref();
    child.once("error", () => done(Error("PARSER_FAILED")));
    child.once("exit", () => done(Error("PARSER_FAILED")));
    child.once(
      "message",
      (value: { ok: boolean; result?: ParsedImport; code?: string }) => {
        if (value.ok && value.result) done(null, value.result);
        else
          done(
            Error(
              value.code && /^[A-Z_]{1,80}$/.test(value.code)
                ? value.code
                : "PARSER_FAILED",
            ),
          );
      },
    );
    child.send({ files, selection }, (error) => {
      if (error) done(Error("PARSER_FAILED"));
    });
  });
}
