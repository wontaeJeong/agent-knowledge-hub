const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 960 },
        locale: "ko-KR",
      });
      const uploads = [];
      const chunks = [];
      let finish, arrived;
      const pending = new Promise((r) => (finish = r)),
        requested = new Promise((r) => (arrived = r));
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request(),
          p = new URL(request.url()).pathname.replace("/api/v1", "");
        let data = { items: [] };
        if (p === "/me")
          data = {
            principalId: "writer",
            workspaceId: "team",
            role: "editor",
            csrfToken: "fixture",
            capabilities: [
              "knowledge.read",
              "source.create",
              "changeset.propose",
            ],
          };
        if (p === "/imports/config") data = { reviewers: [], personal: false };
        if (p === "/model") data = { configured: false, model: null };
        if (p === "/imports" && request.method() === "POST") {
          uploads.push(request.postDataJSON().files.map((f) => f.name));
          data = { id: "item" };
        }
        if (p === "/imports/item")
          data = {
            id: "item",
            title: "배포 자료",
            revision: 1,
            status: "ready",
            files: [],
            runs: [],
            selection: {
              format: "auto",
              timezone: "unknown",
              encoding: "utf-8",
              namespace: "",
              project: "",
              from: "",
              to: "",
              excludedIds: [],
              acknowledgeWarnings: false,
              csv: {},
            },
          };
        if (p.includes("/parts/"))
          chunks.push(
            Buffer.from(request.postDataJSON().data, "base64").toString(),
          );
        if (p === "/imports/item/finalize" && uploads.length === 1) {
          arrived();
          await pending;
        }
        return route.fulfill({
          json: data,
          headers: { "X-Personal-Scope-Verified": "1" },
        });
      });
      await page.goto(
        new URL(
          "/?app=1#imports",
          process.env.APP_ORIGIN || "http://localhost:5173",
        ).href,
      );
      const memo = page.getByLabel("텍스트 붙여넣기"),
        picker = page.locator("input[type=file]");
      await memo.fill("첫 번째 자료");
      await picker.setInputFiles({
        name: "first.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("first"),
      });
      const upload = page.getByRole("button", { name: "개인 수집함에 업로드" });
      await upload.click();
      await requested;
      await memo.fill("다음 배포 메모");
      const transfer = await page.evaluateHandle(() => {
        const d = new DataTransfer();
        d.items.add(new File(["next"], "next.txt", { type: "text/plain" }));
        return d;
      });
      await page
        .locator(".import-drop")
        .dispatchEvent("drop", { dataTransfer: transfer });
      finish();
      await page.getByText(/업로드를 수락했습니다/).waitFor();
      assert.equal(await memo.inputValue(), "다음 배포 메모");
      assert.match(await page.locator(".import-drop").innerText(), /next.txt/);
      assert.deepEqual(uploads, [["first.txt", "붙여넣기.txt"]]);
      assert.deepEqual(chunks, ["first", "첫 번째 자료"]);
      await memo.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: require("node:path").join(
          process.env.CAPTURE_DIR || __dirname,
          "next-" + width + ".png",
        ),
      });
      await upload.click();
      await page.waitForFunction(
        () =>
          document.querySelector(".import-workbench textarea")?.value === "",
      );
      assert.deepEqual(uploads, [
        ["first.txt", "붙여넣기.txt"],
        ["next.txt", "붙여넣기.txt"],
      ]);
      assert.deepEqual(chunks, [
        "first",
        "첫 번째 자료",
        "next",
        "다음 배포 메모",
      ]);
      assert.doesNotMatch(
        await page.locator(".import-drop").innerText(),
        /next.txt/,
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
