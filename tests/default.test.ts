import { expect, test } from "bun:test";

test("default web and script suites", async () => {
  const child = Bun.spawn([process.execPath, "run", "test"], {
    cwd: import.meta.dir + "/..",
    stdout: "inherit",
    stderr: "inherit",
  });
  expect(await child.exited).toBe(0);
}, 600_000);
