/** @jest-environment jsdom */
import { useFakeTimers, useRealTimers, advanceTimersByTimeAsync } from "../../../tests/support/clock";
import { stubGlobal, unstubAllGlobals } from "../../../tests/support/stubs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "bun:test";
import type { OperationalApi } from "../api";
let roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  Reflect.deleteProperty(document, "visibilityState");
  document.body.innerHTML = "";
  useRealTimers();
  vi.restoreAllMocks();
  unstubAllGlobals();
});
const item = (n: number) => ({
  id: `n${n}`,
  sequence: n + 1,
  revision: 1,
  type: "document-updated",
  createdAt: "2026-11-17T00:00:00Z",
  readAt: null,
  archivedAt: null,
  target: { kind: "document", pageId: `page${n}` },
  title: `문서 ${n}`,
  actionState: "published",
});
async function mountBell(api: OperationalApi) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const module = await import(
    String("./NotificationBell")
  ).catch(() => ({ NotificationBell: undefined }));
  expect(
    module.NotificationBell,
    "global bell preview component",
  ).toBeDefined();
  const Bell = module.NotificationBell!;
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () =>
    root.render(
      <Bell
        api={api}
        spaceId="space"
        principalId="reader"
        onOpenInbox={() => {}}
        onNavigate={() => true}
      />,
    ),
  );
  return { element, root };
}
test("bell requests five safe preview targets and Escape returns focus to its trigger", async () => {
  const paths: string[] = [];
  const api = {
    get: async (path: string) => {
      paths.push(path);
      return {
        items: Array.from({ length: 5 }, (_, i) => item(i)),
        unreadCount: 8,
        nextCursor: "next",
        readBoundary: "signed",
      };
    },
  } as unknown as OperationalApi;
  const { element } = await mountBell(api);
  const trigger = element.querySelector("button")!;
  trigger.focus();
  await act(async () => trigger.click());
  expect(
    paths.some(
      (path) => new URL(path, "https://test").searchParams.get("limit") === "5",
    ),
  ).toBe(true);
  expect(element.querySelectorAll('a[href*="document="]')).toHaveLength(5);
  expect(element.textContent).toContain("8");
  await act(async () =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  expect(document.activeElement).toBe(trigger);
  expect(element.querySelector('[role="dialog"]')).toBeNull();
});
test("thirty second refresh preserves the focused preview link and stops while hidden", async () => {
  useFakeTimers();
  let calls = 0;
  const api = {
    get: async () => {
      calls++;
      return {
        items: [item(1)],
        unreadCount: 1,
        nextCursor: null,
        readBoundary: "signed",
      };
    },
  } as unknown as OperationalApi;
  const { element } = await mountBell(api);
  await act(async () => element.querySelector("button")!.click());
  const link = element.querySelector("a")!;
  link.focus();
  const before = calls;
  await act(async () => advanceTimersByTimeAsync(30000));
  expect(calls).toBeGreaterThan(before);
  expect(document.activeElement).toBe(link);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  const hidden = calls;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await advanceTimersByTimeAsync(60000);
  });
  expect(calls).toBe(hidden);
});
test("full inbox sends server filters and does not treat read state as business completion", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const module = await import(
    String("./NotificationInbox")
  ).catch(() => ({ NotificationInbox: undefined }));
  expect(module.NotificationInbox, "full filtered inbox").toBeDefined();
  const Inbox = module.NotificationInbox!;
  const paths: string[] = [];
  const api = {
    get: async (path: string) => {
      paths.push(path);
      return {
        items: [item(0)],
        unreadCount: 1,
        nextCursor: null,
        readBoundary: "signed",
      };
    },
    post: async () => ({
      ...item(0),
      readAt: "2026-11-17T01:00:00Z",
      revision: 2,
    }),
  } as unknown as OperationalApi;
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () =>
    root.render(
      <Inbox
        api={api}
        spaceId="space"
        principalId="reader"
        onNavigate={() => true}
      />,
    ),
  );
  const filter = element.querySelector(
    'select[aria-label="알림 상태"]',
  ) as HTMLSelectElement;
  expect(filter).not.toBeNull();
  await act(async () => {
    filter.value = "archived";
    filter.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(paths.at(-1)).toContain("state=archived");
  expect(element.textContent).not.toContain("검토 완료");
});
test("exact rejected review renders outcome without approval actions", async () => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { ReviewSelection } = await import("./ReviewSelection");
  const api = {
    get: async (path: string) =>
      path === "/changesets/b1"
        ? {
            id: "b1",
            status: "rejected",
            readOnly: true,
            reviewFeedback: { reason: "수정 필요" },
          }
        : { items: [] },
  } as unknown as OperationalApi;
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () =>
    root.render(
      <ReviewSelection api={api} initialTargetId="b1" items={[]}>
        {() => <button>승인</button>}
      </ReviewSelection>,
    ),
  );
  expect(element.textContent).toContain("수정 필요");
  expect(element.textContent).not.toContain("승인");
});
test.each([{capabilities:["knowledge.read"]},{capabilities:["knowledge.read","space.admin"]}])("exact own access decision opens without requesting administrative lists $capabilities", async ({capabilities}) => {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { GovernanceWorkbench } = await import("../governance");
  const paths: string[] = [];
  const api = async (path: string) => {
    paths.push(path);
    if (path === "/api/v1/governance/access-requests/r1")
      return { id: "r1", status: "rejected", revision: 2, readOnly: true };
    throw Error("FORBIDDEN");
  };
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  roots.push(root);
  await act(async () =>
    root.render(
      <GovernanceWorkbench
        api={api as any}
        capabilities={capabilities}
        initialAccessRequestId="r1"
        onChanged={() => {}}
        onExpired={() => {}}
      />,
    ),
  );
  expect(element.textContent).toContain("반려");
  expect(paths).toEqual(["/api/v1/governance/access-requests/r1"]);
});
test("late refresh cannot restore titles after a newer tab invalidation loses access", async () => {
  let release!: (value: unknown) => void;
  let calls = 0;
  const api = {
    get: async () => {
      calls++;
      if (calls === 1)
        return new Promise((resolve) => {
          release = resolve;
        });
      throw Error("접근할 수 없습니다.");
    },
  } as unknown as OperationalApi;
  const { element } = await mountBell(api);
  await act(async () => element.querySelector("button")!.click());
  await act(async () => window.dispatchEvent(new Event("akh:inbox-changed")));
  await act(async () =>
    release({
      items: [{ ...item(1), title: "철회된 제목" }],
      unreadCount: 1,
      nextCursor: null,
      readBoundary: "old",
    }),
  );
  expect(element.textContent).not.toContain("철회된 제목");
  expect(element.textContent).toContain("접근할 수 없습니다.");
});
test("the integrated preferences panel can retain settings without a duplicate inbox",async()=>{
 stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);const {NotificationPanel}=await import("../notifications");const Panel=NotificationPanel as any;
 const api={get:async(path:string)=>path==="/collaboration/preferences"?{revision:1,mentions:true,subscriptions:true,dailyDigest:false,weeklyDigest:false,timezone:"UTC",dailyAt:"09:00",weeklyAt:"09:00",weeklyDay:1,quietHours:{enabled:false,start:"22:00",end:"07:00"}}:path.startsWith("/collaboration/notifications")?{items:[{pageId:"topic",title:"중복 목록 제목",events:[{id:"n",read:false}]}]}:{items:[],topics:[]}} as unknown as OperationalApi;
 const element=document.createElement("div");document.body.append(element);const root=createRoot(element);roots.push(root);await act(async()=>root.render(<Panel api={api} capabilities={["knowledge.read"]} spaceId="space" showInbox={false}/>));expect(element.textContent).toContain("알림 설정");expect(element.textContent).not.toContain("중복 목록 제목");
});

const inboxPage = (items: ReturnType<typeof item>[]) => ({ items, unreadCount: items.length, nextCursor: null, readBoundary: "signed" });
async function mountInbox(api: OperationalApi) {
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { NotificationInbox } = await import("./NotificationInbox");
  const element = document.createElement("div"); document.body.append(element);
  const root = createRoot(element); roots.push(root);
  await act(async () => root.render(<NotificationInbox api={api} spaceId="space" principalId="reader" />));
  return element;
}
test.each([
  ["state", "resolve"], ["state", "reject"], ["type", "resolve"], ["type", "reject"],
])("late mutation %s/%s cannot replace the current filtered view", async (filterKind, outcome) => {
  let resolvePost!: (value: unknown) => void, rejectPost!: (error: Error) => void;
  let filteredReads = 0;
  const api = {
    get: async (path: string) => {
      const q = new URL(path, "https://test").searchParams;
      const filtered = filterKind === "state" ? q.get("state") === "archived" : q.get("type") === "mention";
      if (!filtered) return inboxPage([item(0)]);
      if (++filteredReads === 1) return inboxPage([item(9)]);
      return new Promise(() => {}); // Later refresh intentionally held to expose obsolete state.
    },
    post: () => new Promise((resolve, reject) => { resolvePost = resolve; rejectPost = reject; }),
  } as unknown as OperationalApi;
  const element = await mountInbox(api);
  await act(async () => [...element.querySelectorAll("button")].find(b => b.textContent === "읽음으로 표시")!.click());
  const select = element.querySelector(`select[aria-label="알림 ${filterKind === "state" ? "상태" : "유형"}"]`) as HTMLSelectElement;
  await act(async () => { select.value = filterKind === "state" ? "archived" : "mention"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(element.textContent).toContain("문서 9");
  await act(async () => { if (outcome === "resolve") resolvePost(item(0)); else rejectPost(Error("이전 필터의 실패")); });
  expect(element.textContent).toContain("문서 9");
  expect(element.textContent).not.toContain("문서 0");
  expect(element.textContent).not.toContain("이전 필터의 실패");
  expect(select.value).toBe(filterKind === "state" ? "archived" : "mention");
});
test.each(["arrival", "revoked-empty", "revoked-error"])("preview keeps safe keyboard focus when fifth entry is removed by %s", async (change) => {
  let changed = false;
  const api = { get: async () => {
    if (!changed) return inboxPage([0, 1, 2, 3, 4].map(item));
    if (change === "revoked-error") throw Error("접근할 수 없습니다.");
    return inboxPage(change === "arrival" ? [5, 0, 1, 2, 3].map(item) : []);
  } } as unknown as OperationalApi;
  const { element } = await mountBell(api);
  const trigger = element.querySelector("button")!;
  await act(async () => trigger.click());
  const fifth = element.querySelectorAll("a")[4]; fifth.focus();
  changed = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(element.textContent).not.toContain("문서 4");
  const panel = element.querySelector('[role="dialog"]')!;
  expect(panel.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(document.body);
  if (change === "arrival") expect(document.activeElement).toBe(element.querySelectorAll("a")[4]);
  else expect(document.activeElement?.tagName).toBe("BUTTON");
  const controls = [...panel.querySelectorAll<HTMLElement>("a,button")];
  controls.at(-1)!.focus();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(controls[0]);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(controls.at(-1)!);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.activeElement).toBe(trigger);
});

test("completion of an old filter mutation cannot clear a newer operation's busy state", async () => {
  const pending: ((value: unknown) => void)[] = [];
  const api = {
    get: async (path: string) => inboxPage([item(path.includes("state=archived") ? 9 : 0)]),
    post: () => new Promise(resolve => pending.push(resolve)),
  } as unknown as OperationalApi;
  const element = await mountInbox(api);
  const mark = () => [...element.querySelectorAll("button")].find(b => b.textContent === "읽음으로 표시")!;
  await act(async () => mark().click());
  const filter = element.querySelector('select[aria-label="알림 상태"]') as HTMLSelectElement;
  await act(async () => { filter.value = "archived"; filter.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(mark().disabled).toBe(false);
  await act(async () => mark().click());
  expect(pending).toHaveLength(2);
  expect(mark().disabled).toBe(true);
  await act(async () => pending[0](item(0)));
  expect(mark().disabled).toBe(true);
  await act(async () => pending[1](item(9)));
  expect(mark().disabled).toBe(false);
});

test.each(["arrival", "revoked-empty", "revoked-error"].flatMap(change => ["link", "read", "archive"].map(control => [change, control]))) (
  "full inbox keeps authorized keyboard position after %s removes focused %s", async (change, control) => {
    let changed = false;
    const api = { get: async () => {
      if (!changed) return inboxPage(Array.from({ length: 25 }, (_, n) => item(n)));
      if (change === "revoked-error") throw Error("접근할 수 없습니다.");
      return inboxPage(change === "arrival" ? [item(25), ...Array.from({ length: 24 }, (_, n) => item(n))] : []);
    } } as unknown as OperationalApi;
    const element = await mountInbox(api);
    const row = element.querySelectorAll(".inbox-list li")[24];
    const focused = row.querySelectorAll<HTMLElement>("a,button")[control === "link" ? 0 : control === "read" ? 1 : 2];
    focused.focus(); expect(document.activeElement).toBe(focused);
    changed = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(element.textContent).not.toContain("문서 24");
    expect(element.contains(document.activeElement), `removed row focus became ${document.activeElement?.tagName}`).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    if (change === "arrival") {
      const currentRow = element.querySelectorAll(".inbox-list li")[24];
      expect(document.activeElement).toBe(currentRow.querySelectorAll("a,button")[control === "link" ? 0 : control === "read" ? 1 : 2]);
    } else expect(document.activeElement).toBe(element.querySelector('select[aria-label="알림 상태"]'));
  },
);
test.each([
  ["all", "보관"], ["unread", "읽음으로 표시"], ["archived", "보관 해제"],
])("full inbox preserves a neighboring action after mutation removes its focused row in %s", async (state, label) => {
  let removed = false;
  const api = {
    get: async () => ({ ...inboxPage([]), items: (removed ? [item(0)] : [item(0), item(1)]).map(i => ({ ...i, archivedAt: state === "archived" ? "2026-11-17T01:00:00Z" : null })) }),
    post: async () => { removed = true; return {}; },
  } as unknown as OperationalApi;
  const element = await mountInbox(api);
  const filter = element.querySelector('select[aria-label="알림 상태"]') as HTMLSelectElement;
  if (state !== "all") await act(async () => { filter.value = state; filter.dispatchEvent(new Event("change", { bubbles: true })); });
  const last = element.querySelectorAll(".inbox-list li")[1];
  const button = [...last.querySelectorAll("button")].find(b => b.textContent === label)!;
  button.focus();
  await act(async () => button.click());
  expect(element.textContent).not.toContain("문서 1");
  expect(document.activeElement).toBe([...element.querySelectorAll(".inbox-list button")].find(b => b.textContent === label)!);
});
test.each(["outside-control", "filter", "outside-pointer"])("full inbox refresh does not steal focus after user leaves via %s", async (destination) => {
  let changed = false;
  const api = { get: async () => inboxPage(changed ? [] : [item(0)]) } as unknown as OperationalApi;
  const element = await mountInbox(api);
  (element.querySelector(".inbox-list a") as HTMLElement).focus();
  const outside = document.createElement("button");document.body.append(outside);
  if (destination === "outside-control") outside.focus();
  else if (destination === "filter") (element.querySelector("select") as HTMLElement).focus();
  else document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  const prior = document.activeElement;
  changed = true;await act(async () => window.dispatchEvent(new Event("focus")));
  if (destination === "outside-pointer") expect(document.activeElement).toBe(document.body);
  else expect(document.activeElement).toBe(prior);
});
