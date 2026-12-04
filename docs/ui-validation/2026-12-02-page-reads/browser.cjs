const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const path = require("node:path");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
      });
      const reads = [];
      const items = [
        {
          id: "release",
          title: "릴리즈 승인 기준",
          summary: "운영 반영 전 확인 항목",
          version: 2,
          currentRecommendation: true,
        },
        {
          id: "guide",
          title: "온보딩 안내",
          summary: "첫 주 점검 항목",
          version: 1,
          currentRecommendation: true,
        },
      ];
      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        let data = { items: [] };
        if (url.pathname.endsWith("/me"))
          data = {
            principalId: "reader",
            workspaceId: "space",
            role: "reader",
            csrfToken: "synthetic",
          };
        if (url.pathname.endsWith("/pages")) {
          assert.match(route.request().headers().accept, /page-summaries/);
          data = {
            items: url.searchParams.get("q") ? items.slice(0, 1) : items,
            next: null,
          };
        }
        if (url.pathname.endsWith("/pages/release/versions/2")) {
          reads.push(url.pathname);
          data = {
            id: "release",
            title: items[0].title,
            version: {
              number: 2,
              content: "운영 구성 검증 후 버전 고정 검사 결과를 확인한다.",
            },
          };
        }
        if (url.pathname.endsWith("/model"))
          data = { configured: false, model: null };
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(data),
        });
      });
      await page.goto(
        (process.env.APP_URL || "http://127.0.0.1:14938") + "/?app=1#knowledge",
      );
      await page.getByText("온보딩 안내", { exact: true }).waitFor();
      assert.equal(reads.length, 0);
      await page.getByPlaceholder("업무에 필요한 지식 찾기").fill("운영 구성");
      await page
        .getByText("온보딩 안내", { exact: true })
        .waitFor({ state: "detached" });
      const summary = page
        .locator(".op-page-list summary")
        .filter({ hasText: "릴리즈 승인 기준" });
      await summary.focus();
      await page.keyboard.press("Enter");
      await page
        .getByText("운영 구성 검증 후 버전 고정 검사 결과를 확인한다.")
        .waitFor();
      assert.equal(reads.length, 1);
      await page.screenshot({
        path: path.join(__dirname, "page-" + width + ".png"),
      });
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
