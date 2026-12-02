import { cp, mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";

export async function bundleWeb(development = false) {
  const build = await Bun.build({
    entrypoints: ["src/main.tsx"],
    target: "browser",
    format: "esm",
    splitting: true,
    publicPath: "/assets/",
    naming: {
      entry: "[name]-[hash].[ext]",
      chunk: "[name]-[hash].[ext]",
      asset: "[name]-[hash].[ext]",
    },
    sourcemap: "linked",
    minify: !development,
    env: "disable",
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        development ? "development" : "production",
      ),
    },
  });
  const files = new Map(
    build.outputs.map((file) => ["/assets/" + basename(file.path), file]),
  );
  const main = build.outputs.find(
    (file) => file.kind === "entry-point" && file.path.endsWith(".js"),
  );
  // Bun emits styles for dynamic imports as separate files. Link the base sheet
  // first so component styles also apply when the browser loads a lazy JS chunk.
  const styles = [...files.keys()].filter((path) => path.endsWith(".css"));
  styles.sort(
    (a, b) =>
      Number(b.startsWith("/assets/main-")) -
      Number(a.startsWith("/assets/main-")),
  );
  const page = new HTMLRewriter()
    .on('script[src="/src/main.tsx"]', {
      element(el) {
        el.setAttribute("src", "/assets/" + basename(main.path));
      },
    })
    .on("head", {
      element(el) {
        for (const href of styles)
          el.append(`<link rel="stylesheet" href="${href}">`, { html: true });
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
