/** @jest-environment jsdom */
import { stubGlobal, unstubAllGlobals } from "../../tests/support/stubs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "bun:test";
import ImportWorkbench from "./ImportWorkbench";
import { OperationalApi } from "./api";
import { defaultSelection } from "../domain/imports";

afterEach(() => {
  unstubAllGlobals();
  vi.restoreAllMocks();
});
test.each([true, false])(
  "changing review authority retains A only if explicitly checked (%s)",
  async (explicit) => {
    stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Element.prototype.scrollIntoView = vi.fn();
    const get = async (path: string) => {
      if (path === "/imports")
        return { items: [{ id: "item", title: "자료", status: "ready" }] };
      if (path === "/imports/config")
        return { personal: false, reviewers: ["A", "B"] };
      if (path.startsWith("/imports/item?"))
        return {
          id: "item",
          title: "자료",
          revision: 1,
          status: "ready",
          files: [],
          selection: defaultSelection,
          disclosureReaders: ["writer", "A", "B", "reader"],
          runs: [
            {
              id: "run",
              status: "review_ready",
              result: {
                coverage: { selected: 1, processed: 1 },
                topics: [],
                excluded: [],
                calls: 0,
              },
            },
          ],
        };
      return { items: [] };
    };
    const post = vi.fn(async () => ({}));
    const api = { get, post } as unknown as OperationalApi;
    const host = document.createElement("div"),
      root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <ImportWorkbench
            api={api}
            identity={{
              principalId: "writer",
              workspaceId: "space",
              csrfToken: "test",
              role: "editor",
            }}
            onReview={() => {}}
            onExpired={() => {}}
          />,
        ),
      );
      const click = async (text: string) =>
        act(async () =>
          [...host.querySelectorAll("button")]
            .find((b) => b.textContent?.includes(text))!
            .click(),
        );
      await click("자료 입력 확인 가능");
      const label = (id: string) =>
        [...host.querySelectorAll(".import-reader")]
          .find((l) => l.textContent?.trim() === id)
          ?.querySelector("input");
      expect(label("reader")).toBeDefined();
      await act(async () => label("reader")!.click());
      if (explicit) await act(async () => label("A")!.click());
      const select = host.querySelector<HTMLSelectElement>(
        '[aria-label="공개 검토자"]',
      )!;
      for (const id of ["A", "B"])
        await act(async () => {
          select.value = id;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      const readers = [
        "writer",
        "reader",
        "B",
        ...(explicit ? ["A"] : []),
      ].sort();
      expect(host.querySelector("output")?.textContent).toContain(
        readers.join(", "),
      );
      await click("선택 원본과 새 독자 검토 요청");
      expect(post).toHaveBeenCalledWith("/import-runs/run/disclosure", {
        reviewerId: "B",
        readers,
        sourceAuthorization: "request_authorized_source_review",
      });
    } finally {
      await act(async () => root.unmount());
    }
  },
);
