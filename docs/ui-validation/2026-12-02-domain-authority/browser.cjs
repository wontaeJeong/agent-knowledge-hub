const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const path = require("node:path"),
  assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
      });
      const classes = [
        "official-policy",
        "team-decision",
        "experiment",
        "opinion",
      ];
      const policy = {
        domain: "릴리즈 운영",
        revision: 2,
        classes,
        exceptionRule:
          "다른 환경에서 관찰된 반증은 원본과 환경을 기록해 독립적으로 검토한다.",
      };
      const entry = {
        id: "procedure",
        title: "운영 반영 기준",
        summary: "배포 전 검사와 예외",
        content: "기존 기준",
        version: 1,
        currentRecommendation: true,
      };
      let save;
      await page.route("**/api/v1/**", async (route) => {
        const p = new URL(route.request().url()).pathname.replace(
          "/api/v1",
          "",
        );
        let data = { items: [] };
        if (p === "/me")
          data = {
            principalId: "reviewer",
            workspaceId: "space",
            role: "reviewer",
            csrfToken: "test",
            canReviewKnowledge: true,
            capabilities: [
              "knowledge.read",
              "knowledge.protect",
              "changeset.propose",
              "changeset.approve",
              "queue.triage",
              "source.create",
              "lint.run",
            ],
          };
        if (p === "/pages") data = { items: [entry] };
        if (p === "/sources")
          data = {
            items: [
              {
                id: "standard",
                title: "승인된 운영 정책",
                content: "운영 기준",
                targetPageId: "procedure",
              },
            ],
          };
        if (p === "/refinement/authority-policy")
          data = { domain: policy.domain, policy };
        if (p === "/refinement/source-snapshot")
          data = {
            id: "standard",
            title: "승인된 운영 정책",
            content: "고정된 릴리즈의 통과 기록을 점검한다.",
            sourceVersion: "a".repeat(64),
          };
        if (p === "/refinement/authority-policy/revisions") {
          save = route.request().postDataJSON();
          data = { domain: policy.domain, policy: { ...policy, revision: 3 } };
        }
        if (p === "/model") data = { configured: false, model: null };
        if (p === "/changesets")
          data = {
            items: [
              {
                id: "proposal",
                hash: "a".repeat(64),
                status: "pending",
                updates: [
                  {
                    id: entry.id,
                    title: entry.title,
                    content: "신규 요약",
                    baseVersion: 1,
                    links: [],
                    sourceIds: ["summary"],
                  },
                ],
                authorityComparisons: [
                  {
                    ...policy,
                    pageId: entry.id,
                    baseVersion: 1,
                    baseline: [
                      {
                        id: "standard",
                        version: "a".repeat(64),
                        evidenceClass: "official-policy",
                        binding: "current-reference",
                      },
                    ],
                    proposed: [
                      {
                        id: "summary",
                        version: "b".repeat(64),
                        evidenceClass: "opinion",
                      },
                    ],
                    needsHumanProposal: true,
                  },
                ],
              },
            ],
          };
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify(data),
        });
      });
      const origin = process.env.APP_URL || "http://127.0.0.1:14938";
      await page.goto(origin + "/?app=1#refinement");
      await page.getByText("도메인별 근거 권위 규칙", { exact: true }).click();
      await page.getByLabel("도메인을 확인할 문서").selectOption("procedure");
      await page.getByLabel("등급을 지정할 원본").selectOption("standard");
      await page.getByText("분류할 원본 버전", { exact: false }).click();
      await page.getByLabel("원본 등급").selectOption("official-policy");
      await page
        .getByRole("button", { name: "새 규칙 버전 저장" })
        .scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(__dirname, "policy-" + width + ".png"),
      });
      await page.getByRole("button", { name: "새 규칙 버전 저장" }).click();
      await page.getByText("규칙 v3을 저장했습니다.").waitFor();
      assert.equal(save.expectedRevision, 2);
      assert.equal(save.source.version, "a".repeat(64));
      await page.goto(origin + "/?app=1#review");
      await page.reload();
      const comparison = page.getByText("릴리즈 운영 권위 규칙 v2", {
        exact: false,
      });
      await comparison.click();
      const reason = page.getByText("발행 당시 판본을 확인할 수 없어", {
        exact: false,
      });
      await reason.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: path.join(__dirname, "review-" + width + ".png"),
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
