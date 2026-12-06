import { expect, test } from "@playwright/test";

function origin() {
  const port = process.env.AKH_BROWSER_PORT;
  if (!port) throw Error("Playwright did not discover the test server port");
  return "http://127.0.0.1:" + port;
}

test("the public page navigates to the synthetic demo", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin());
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "대화와 업무 결과",
  );
  await page.getByRole("link", { name: "합성 데이터로 둘러보기" }).click();
  await expect(page).toHaveURL(new URL("/?demo=1", origin()).href);
  await expect(page.getByRole("combobox", { name: "데모 역할" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the public page keeps the workspace entry on its sign-in path", async ({
  page,
}) => {
  await page.goto(origin());
  await page.getByRole("link", { name: "지식 공간 시작하기" }).click();
  await expect(page).toHaveURL(new URL("/?app=1", origin()).href);
  await expect(page.getByRole("link", { name: "SSO 로그인" })).toHaveAttribute(
    "href",
    "/auth/login",
  );
});
