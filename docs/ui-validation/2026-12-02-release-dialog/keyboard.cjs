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
      await page.goto(
        new URL("/?demo=1", process.env.APP_ORIGIN || "http://localhost:5173")
          .href,
      );
      const trigger = page
        .getByRole("button", { name: "산출물 등록", exact: true })
        .first();
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "새 산출물 등록" });
      await dialog.waitFor();
      assert.equal(
        await dialog.evaluate((x) => x.matches(":modal")),
        true,
        "native modal isolates the document",
      );
      assert.equal(
        await page.evaluate(() =>
          document.activeElement.getAttribute("aria-label"),
        ),
        "닫기",
      );
      await page.keyboard.press("Shift+Tab");
      assert.match(
        await page.evaluate(() => document.activeElement.textContent),
        /수집함에 등록/,
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() =>
          document.activeElement.getAttribute("aria-label"),
        ),
        "닫기",
      );
      assert.match(await dialog.ariaSnapshot(), /새 산출물 등록/);
      await page.screenshot({
        path: require("node:path").join(
          __dirname,
          "keyboard-" + width + ".png",
        ),
      });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(
        await trigger.evaluate((x) => x === document.activeElement),
        true,
      );
      await trigger.click();
      await page.mouse.click(1, 1);
      await dialog.waitFor({ state: "hidden" });
      assert.equal(
        await trigger.evaluate((x) => x === document.activeElement),
        true,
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
