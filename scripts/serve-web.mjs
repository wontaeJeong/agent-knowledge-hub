import { realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    dev: { type: "boolean" },
    production: { type: "boolean" },
    strictPort: { type: "boolean" },
    host: { type: "string", default: "localhost" },
    port: { type: "string" },
  },
});
const port = Number(values.port ?? (values.dev ? 5173 : 4173));
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw Error("Invalid port");
const root = await realpath(values.dev ? "public" : "dist");
if (!values.dev && !(await Bun.file(resolve(root, "index.html")).exists())) {
  throw Error("Run bun run build to create dist/index.html first.");
}

// Development and preview can bind to a LAN interface. Limit Host names even
// on static files. The production image accepts its deployment's ingress host.
function allowedHost(host) {
  if (!host || /[\s/@?#\\]/.test(host)) return false;
  try {
    const name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    return (
      isIP(name) ||
      name === "localhost" ||
      name.endsWith(".localhost") ||
      name === "terminal.local" ||
      name === values.host
    );
  } catch {
    return false;
  }
}

const dev = values.dev
  ? (await import("./web-development.mjs")).development()
  : null;
async function fetchFile(request, server) {
  if (!values.production && !allowedHost(request.headers.get("host")))
    return new Response(null, { status: 403 });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (pathname === "/") pathname = "/index.html";
  if (dev) {
    if (pathname === "/__dev/changes" && server.upgrade(request)) return;
    const generated = await dev.file(pathname);
    if (generated)
      return new Response(generated, {
        headers: { "Cache-Control": "no-store" },
      });
  }
  const path = resolve(root, "." + pathname);
  if (!path.startsWith(root + sep)) return new Response(null, { status: 404 });
  try {
    const actual = await realpath(path);
    if (actual.startsWith(root + sep) && (await stat(actual)).isFile()) {
      const file = Bun.file(actual);
      return new Response(file, {
        headers: {
          "Content-Type": actual.endsWith(".webmanifest")
            ? "application/manifest+json"
            : file.type,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "ERR_INVALID_ARG_VALUE"].includes(error.code))
      throw error;
  }
  return new Response("Not found", { status: 404 });
}

for (let candidate = port; candidate <= 65535; candidate++) {
  try {
    const server = Bun.serve({
      hostname: values.host,
      port: candidate,
      reusePort: false,
      development: false,
      fetch: fetchFile,
      ...(dev && { websocket: dev.websocket }),
    });
    dev?.watch(() => server.publish("changes", "reload"));
    console.log(`agent-knowledge-hub ${dev ? "dev" : "static"}: ${server.url}`);
    break;
  } catch (error) {
    if (
      error.code !== "EADDRINUSE" ||
      values.strictPort ||
      values.production ||
      candidate === 65535
    )
      throw error;
    console.log(`Port ${candidate} is in use, trying ${candidate + 1}`);
  }
}
