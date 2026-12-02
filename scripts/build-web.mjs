import { cp, mkdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

export async function bundleWeb(development = false) {
  const build = await Bun.build({
    entrypoints: ["src/main.tsx"],
    target: "browser",
    format: "esm",
    splitting: true,
    metafile: true,
    publicPath: "/assets/",
    naming: {
      entry: "[name]-[hash].[ext]",
      chunk: "[name]-[hash].[ext]",
      asset: "[name]-[hash].[ext]",
    },
    sourcemap: "linked",
    minify: !development,
    env: "disable",
    external: ["/brand/*", "/fonts/*"],
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        development ? "development" : "production",
      ),
    },
  });
  const files = new Map(
    build.outputs.map((file) => ["/assets/" + basename(file.path), file]),
  );
  const [main, entry] = Object.entries(build.metafile.outputs).find(
    ([, output]) =>
      output.entryPoint &&
      resolve(output.entryPoint) === resolve("src/main.tsx"),
  );
  // The entry's CSS bundle includes styles from its lazy imports. The CSS
  // artifacts for those chunks duplicate rules already included here.
  const page = new HTMLRewriter()
    .on('script[src="/src/main.tsx"]', {
      element(el) {
        el.setAttribute("src", "/assets/" + basename(main));
      },
    })
    .on("head", {
      element(el) {
        if (entry.cssBundle)
          el.append(
            `<link rel="stylesheet" href="/assets/${basename(entry.cssBundle)}">`,
            { html: true },
          );
        if (development)
          el.append('<script src="/__dev/reload.js" defer></script>', {
            html: true,
          });
      },
    })
    .transform(new Response(Bun.file("index.html")));
  files.set(
    "/index.html",
    new Blob([await page.text()], { type: "text/html;charset=utf-8" }),
  );
  return files;
}

if (import.meta.main) {
  const files = await bundleWeb();
  await rm("dist", { recursive: true, force: true });
  await mkdir("dist/assets", { recursive: true });
  await cp("public", "dist", { recursive: true });
  await Promise.all(
    [...files].map(([url, file]) => Bun.write(join("dist", url), file)),
  );
  console.log(`Built ${files.size} browser files and copied public/ to dist/`);
}
