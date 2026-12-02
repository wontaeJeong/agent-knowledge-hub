// Convenience entry point for the local compose fixture and optional web tests.
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { repositoryRoot, runServerTests } from "../../scripts/test-server.mjs";

const filters =
  process.argv.length > 2
    ? process.argv.slice(2)
    : ["server/questions/service.test.ts"];
const web = [],
  server = [];
for (const filter of filters) {
  const path = relative(repositoryRoot, resolve(repositoryRoot, filter))
    .split(sep)
    .join("/");
  if (path === "src" || path.startsWith("src/")) web.push("./" + path);
  else server.push(filter);
}
let status = 0;
if (server.length) {
  const compose = YAML.parse(
    await readFile(new URL("../../compose.test.yaml", import.meta.url), "utf8"),
  );
  const env = compose.services["postgres-test"].environment;
  const url = new URL(`postgresql://127.0.0.1:55439/${env.POSTGRES_DB}`);
  url.username = env.POSTGRES_USER;
  url.password = env.POSTGRES_PASSWORD;
  status = await runServerTests({
    filters: server,
    env: { ...process.env, TEST_DATABASE_URL: url.href },
  });
}
if (web.length) {
  const child = Bun.spawn([process.execPath, "test", "--isolate", ...web], {
    cwd: repositoryRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) status = 1;
}
process.exitCode = status;
