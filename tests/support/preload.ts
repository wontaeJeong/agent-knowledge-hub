// Bun.main names the current test file in each isolated Bun test realm.
// DOM detection in React happens at import time, before the tests run.
if (Bun.main.endsWith(".test.tsx")) {
  const source = await Bun.file(Bun.main).text();
  if (source.startsWith("/** @jest-environment jsdom */"))
    await import("./dom");
}
