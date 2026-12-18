import { browserOptions, origin } from "./e2e-support.mjs";
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

test.use({
  ...browserOptions,
  hasTouch: true,
});
// The samples are local, untracked and supplied explicitly by the operator.
for (const [file, width] of [
  [process.env.DOUGE_JPG, 1024],
  [process.env.DOUGE_PNG, 1180],
]) {
  test("local pendant comparison at " + width, async ({ page }) => {
    test.skip(!file, "Provide a licensed local file");
    await page.setViewportSize({ width, height: 820 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (r) => {
      const url = new URL(r.request().url());
      if (
        url.origin !== origin ||
        r.request().method() !== "GET" ||
        url.pathname.includes("/archive")
      )
        return r.abort();
      if (url.pathname.includes("cat.svg"))
        return r.fulfill({
          contentType: width === 1024 ? "image/jpeg" : "image/png",
          body: readFileSync(file),
        });
      return r.continue();
    });
    await page.goto("/?lab=1");
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.locator("input[type=file]").first().setInputFiles(file);
    await expect(page.locator(".source small")).toHaveText("原图");
    await page.getByRole("button", { name: /53 × 61/ }).click();
    await button("小挂件").click();
    await button("动漫").click();
    const foot = page.locator(".qFoot");
    await expect(foot).toHaveCount(2);
    const full = await foot.allTextContents();
    expect(full.every((t) => t.includes("细连接"))).toBeTruthy();
    await button("主体特写").click();
    await expect(button("主体特写")).toBeDisabled();
    await expect(page.getByText(/调整取景 · 1.80/)).toBeVisible();
    await button("完整构图").click();
    await expect(foot).toHaveCount(2);
    await expect
      .poll(async () => (await foot.allTextContents()).sort())
      .toEqual(full.sort());
    await button("连接短间隙 开").click();
    await button("标出结构风险").click();
    await page
      .locator(".qCards canvas")
      .first()
      .click({ position: { x: 5, y: 5 } });
    await expect(page.locator(".quality")).toContainText("保留区 · 1 格");
    await button("暂存未完成").click();
    await expect(page.locator(".quality")).toContainText("已保存到本机");
    const row = await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries[0],
    );
    expect(row.algo).toBe("mini/1");
    expect(row.snapshot.proposed[0]).toBe(row.snapshot.base[0]);
    expect(
      row.snapshot.proposed.every((v, i) => v < 0 === row.snapshot.base[i] < 0),
    ).toBeTruthy();
    expect(
      await page.evaluate(() => document.body.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await button("再评一次").click();
    await page.getByLabel("评价者代号").fill("P01");
    await button("直接用").click();
    await button("配对修另一稿").click();
    await button("确认无需再修").click();
    await expect(page.getByText(/另一稿已修/)).toBeVisible();
    const paired = await page.evaluate(
      () => JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries,
    );
    expect(paired).toHaveLength(2);
    expect(paired[0].peerChanged).toEqual(0);
    const { base, proposed, final, peer } = paired[0].snapshot;
    expect(final).toEqual(paired[0].selected === "基线" ? base : proposed);
    expect(peer).toEqual(paired[0].selected === "候选" ? base : proposed);
    await button("退出小挂件").click();
    await expect(page.getByLabel("宽", { exact: true })).toHaveValue("53");
    await expect(page.getByLabel("高", { exact: true })).toHaveValue("61");
    await expect(page.locator("article canvas")).toHaveCount(3);
    expect(errors).toEqual([]);
  });
}
