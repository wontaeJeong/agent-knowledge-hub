import { fileURLToPath } from "node:url";

const guestFile = (name) => fileURLToPath(new URL(name, import.meta.url));
const browserLib = (name) =>
  fileURLToPath(
    new URL(
      `./nodelibs/browser/${name}.js`,
      import.meta.resolve("@jspm/core/package.json"),
    ),
  );

export async function buildGuest() {
  // yauzl.fromBuffer uses these Node-compatible implementations entirely in
  // the guest. Its unused path/fd APIs get no filesystem implementation.
  const aliases = {
    "node:crypto": guestFile("./crypto.mjs"),
    "node:path": browserLib("path"),
    "csv-parse/sync": fileURLToPath(
      import.meta.resolve("csv-parse/browser/esm/sync"),
    ),
    buffer: browserLib("buffer"),
    process: browserLib("process"),
    zlib: browserLib("zlib"),
    stream: browserLib("stream"),
    events: browserLib("events"),
    util: browserLib("util"),
  };
  const { outputs } = await Bun.build({
    entrypoints: [guestFile("./entry.mjs")],
    target: "browser",
    format: "iife",
    env: "disable",
    plugins: [
      {
        name: "isolated-parser",
        setup(builder) {
          builder.onResolve(
            {
              filter:
                /^(node:crypto|node:path|csv-parse\/sync|buffer|process|zlib|stream|events|util)$/,
            },
            ({ path }) => ({ path: aliases[path] }),
          );
          builder.onResolve({ filter: /^fs$/ }, () => ({
            path: "fs",
            namespace: "no-filesystem",
          }));
          builder.onLoad({ filter: /.*/, namespace: "no-filesystem" }, () => ({
            contents: "module.exports = {};",
            loader: "js",
          }));
        },
      },
    ],
  });
  return outputs[0].text();
}
