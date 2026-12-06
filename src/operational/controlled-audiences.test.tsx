/** @jest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { test, expect, spyOn } from "bun:test";
import ControlledAudiences from "./ControlledAudiences";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
function capturePolling() {
  let refresh: (() => void) | undefined;
  const timers: { setInterval: (handler: () => void, ms?: number) => ReturnType<typeof setInterval> } = globalThis;
  const originalInterval = timers.setInterval;
  const interval = spyOn(timers, "setInterval").mockImplementation(
    (handler, delay) => {
      if (delay === 15000) {
        refresh = handler;
        return originalInterval(() => {}, 60 * 60_000);
      }
      return originalInterval(handler, delay);
    },
  );
  return { refresh: () => refresh?.(), restore: () => interval.mockRestore() };
}

test("visitor renders reviewed text as text and a newer denial defeats an older successful response", async () => {
  history.replaceState(
    null,
    "",
    "/?audience=1&space=synthetic&publication=synthetic",
  );
  const polling = capturePolling();
  const responses: Array<(r: Response) => void> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((input) =>
    String(input).includes("/me")
      ? Promise.resolve(new Response("{}", { status: 401 }))
      : new Promise<Response>((resolve) => responses.push(resolve)),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const projection = {
    title: "Reviewed heading",
    text: '<img src="/private"> [source](https://private.example)',
    mode: "anonymous",
    expiresAt: "2026-11-18T00:00:00.000Z",
  };
  try {
    await act(async () => root.render(<ControlledAudiences />));
    await act(async () =>
      responses[0](new Response(JSON.stringify(projection))),
    );
    expect(host.textContent).toContain(projection.text);
    expect(host.querySelector("article img")).toBeNull();
    expect(host.querySelector("article a")).toBeNull();
    await act(async () => polling.refresh());
    await act(async () => polling.refresh());
    await act(async () =>
      responses[2](new Response('{"code":"NOT_FOUND"}', { status: 404 })),
    );
    expect(host.textContent).not.toContain("Reviewed heading");
    await act(async () =>
      responses[1](new Response(JSON.stringify(projection))),
    );
    expect(host.textContent).not.toContain("Reviewed heading");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    polling.restore();
    fetch.mockRestore();
    history.replaceState(null, "", "/");
  }
});

test("a read completed after guest logout cannot restore the projection", async () => {
  history.replaceState(null, "", "/?audience=1&space=synthetic&publication=synthetic");
  const polling = capturePolling();
  const responses: Array<(response: Response) => void> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((input) => {
    const path = String(input);
    if (path.endsWith("/me")) return Promise.resolve(new Response("{}", {status:401}));
    if (path.includes("/audience-logout/")) return Promise.resolve(new Response("{}"));
    return new Promise<Response>((resolve) => responses.push(resolve));
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const projection = {
    title:"Guest projection",text:"Guest-only text",mode:"guest",
    expiresAt:"2026-12-08T00:00:00.000Z",
  };
  try {
    await act(async () => root.render(<ControlledAudiences />));
    await act(async () => responses[0](new Response(JSON.stringify(projection))));
    await act(async () => polling.refresh());
    const button = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "게스트 세션 종료",
    )!;
    await act(async () => button.click());
    expect(host.querySelector("article")).toBeNull();
    await act(async () => responses[1](new Response(JSON.stringify(projection))));
    expect(host.querySelector("article")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    polling.restore();
    fetch.mockRestore();
    history.replaceState(null, "", "/");
  }
});
