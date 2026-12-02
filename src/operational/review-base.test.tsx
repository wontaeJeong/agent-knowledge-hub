/** @jest-environment jsdom */
import { stubGlobal, unstubAllGlobals } from "../../tests/support/stubs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "bun:test";
import OperationalApp from "./App";

test.each(["record", "empty", "denied", "new"])(
  "review opens the exact proposal base (%s)",
  async (kind) => {
    window.history.replaceState(null, "", "/?app=1#review");
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const calls: string[] = [];
    let denied = kind === "denied";
    stubGlobal("fetch", async (url: string) => {
      const p = String(url).split("/api/v1")[1];
      calls.push(p);
      if (p === "/versions/pages/doc/1" && denied)
        return Response.json({ code: "NOT_FOUND" }, { status: 404 });
      const content = kind === "empty" ? "" : "기준 당시 내용";
      const data =
        p === "/me"
          ? {
              principalId: "member",
              workspaceId: "test",
              role: "reviewer",
              csrfToken: "test",
            }
          : p === "/pages"
            ? {
                items: [
                  {
                    id: "doc",
                    title: "테스트",
                    content: "이후 세 번째 본문",
                    version: 3,
                  },
                ],
              }
            : p === "/changesets"
              ? {
                  items: [
                    {
                      id: "change",
                      hash: "hash",
                      status: "pending",
                      updates: [
                        {
                          id: "doc",
                          baseVersion: kind === "new" ? 0 : 1,
                          title: "제안 제목",
                          content: "제안 문구",
                          sourceIds: [],
                        },
                      ],
                    },
                  ],
                }
              : p === "/versions/pages/doc/1"
                ? { pageId: "doc", number: 1, content }
                : { items: [] };
      return Response.json(data);
    });
    const host = document.createElement("div"),
      root = createRoot(host);
    document.body.append(host);
    try {
      await act(async () => root.render(<OperationalApp />));
      const details =
        host.querySelector<HTMLDetailsElement>(".op-change details")!;
      expect(calls).not.toContain("/versions/pages/doc/1");
      await act(async () => {
        details.open = true;
        details.dispatchEvent(new Event("toggle"));
      });
      expect(details.textContent).not.toContain("이후 세 번째 본문");
      if (kind === "denied")
        expect(details.textContent).toContain("조회할 수 없습니다");
      else if (kind === "new")
        expect(details.textContent).toContain("새 페이지");
      else {
        expect(details.textContent).toContain(
          kind === "empty" ? "빈 본문" : "기준 당시 내용",
        );
        expect(details.textContent).toContain("최근 조회한 발행본은 v3");
        expect(details.textContent).toContain("제안 문구");
        denied = true;
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(details.textContent).toContain("조회할 수 없습니다");
        expect(details.textContent).not.toContain("제안 문구");
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      unstubAllGlobals();
    }
  },
);
