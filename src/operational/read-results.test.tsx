/** @jest-environment jsdom */
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "bun:test";
import { stubGlobal, unstubAllGlobals } from "../../tests/support/stubs";
import OperationalApp from "./App";

let root: ReturnType<typeof createRoot>;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.replaceChildren();
  unstubAllGlobals();
});

const citation = {
  pageId: "doc",
  title: "배포 기준",
  version: 1,
  quote: "검토",
};
const answer = {
  id: "answer",
  content: "검토 결과",
  citations: [citation],
  mode: "offline",
};

async function open(
  tab: string,
  issues: { id: string; kind: string; detail: string }[] = [],
) {
  window.history.replaceState(null, "", "/?app=1#" + tab);
  stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = String(url).split("/api/v1")[1];
      const data =
        path === "/me"
          ? {
              principalId: "writer",
              workspaceId: "space",
              role: "editor",
              csrfToken: "test",
              capabilities: [
                "knowledge.read",
                "changeset.propose",
                "jobs.read",
              ],
            }
          : path === "/lint"
            ? { id: "lint", status: "queued" }
            : path === "/jobs-v2/lint"
              ? { id: "lint", status: "succeeded", result: { issues } }
              : path === "/jobs-v2/query"
                ? { id: "query", status: "succeeded", result: answer }
                : path === "/query"
                  ? { id: "query", status: "queued" }
                  : path === "/answers/answer"
                    ? answer
                    : path === "/pages/doc/versions/1"
                      ? {
                          title: citation.title,
                          version: { number: 1, content: "검토 당시의 본문" },
                        }
                      : path === "/model"
                        ? { configured: true, model: "test" }
                        : { items: [] };
      return Response.json(data);
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <StrictMode>
        <OperationalApp />
      </StrictMode>,
    ),
  );
  return host;
}

async function click(host: HTMLElement, text: string) {
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((b) => b.textContent === text)!
      .click(),
  );
}

test("opening a citation keeps its checked version and body after the request settles", async () => {
  const host = await open("query");
  const prompt = host.querySelector<HTMLTextAreaElement>(
    'textarea[placeholder="적용 환경과 버전을 함께 적어주세요."]',
  )!;
  await act(async () =>
    prompt.form!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    ),
  );
  await click(host, "인용 버전 열기");
  expect(host.textContent).toContain("고정 v1");
  expect(host.textContent).toContain("검토 당시의 본문");
});

test.each([0, 2])(
  "lint keeps its completed %i finding result",
  async (count) => {
    const issues = Array.from({ length: count }, (_, i) => ({
      id: String(i),
      kind: "근거 누락",
      detail: "점검 내용 " + i,
    }));
    const host = await open("lint", issues);
    await click(host, "서버 위키 점검");
    expect(host.textContent).toContain(count + "개 점검 항목");
    for (const issue of issues)
      expect(host.textContent).toContain(issue.detail);
  },
);
