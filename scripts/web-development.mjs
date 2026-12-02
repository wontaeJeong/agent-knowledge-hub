import { watch } from "node:fs";
import { bundleWeb } from "./build-web.mjs";

const reloadClient = new Blob(
  [
    `
  const changes = new WebSocket('/__dev/changes', []);
  changes.onmessage = () => location.reload();
`,
  ],
  { type: "text/javascript;charset=utf-8" },
);

export function development() {
  let bundle;
  return {
    websocket: {
      open(socket) {
        socket.subscribe("changes");
      },
      message() {},
    },
    async file(pathname) {
      if (pathname === "/__dev/reload.js") return reloadClient;
      if (pathname !== "/index.html" && !pathname.startsWith("/assets/"))
        return;
      bundle ??= bundleWeb(true);
      return (await bundle).get(pathname);
    },
    watch(reload) {
      let timer;
      const changed = () => {
        bundle = undefined;
        clearTimeout(timer);
        timer = setTimeout(reload, 80);
      };
      watch("src", { recursive: true }, changed);
      watch("public", { recursive: true }, changed);
      watch(".", (_, name) => {
        if (name === "index.html" || name === "tsconfig.json") changed();
      });
    },
  };
}
