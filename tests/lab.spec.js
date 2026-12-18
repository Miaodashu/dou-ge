import { test, expect } from "@playwright/test";
test.use({ channel: "chrome", baseURL: "http://127.0.0.1:5173" });
test("compare and export", async ({ page }) => {
  await page.goto("/?lab=1");
  await expect(page.locator("canvas")).toHaveCount(3);
  for (const width of [390, 820, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.body.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.screenshot({ path: "/tmp/bean" + width + ".png" });
  }
  await page.getByText("24²").click();
  await page.getByLabel("宽", { exact: true }).fill("19");
  await page.getByLabel("宽", { exact: true }).press("Enter");
  await page.locator("input[type=file]").setInputFiles("/tmp/bean390.png");
  await expect(page.locator(".source small")).toHaveText("原图");
  await expect(page.locator("canvas")).toHaveCount(3);
  await page.getByRole("button", { name: "单图查看" }).click();
  await expect(page.locator("canvas")).toHaveCount(1);
  await page.locator(".tabs").getByText("像素画重绘").click();
  await expect(page.locator(".hint")).toContainText("像素画重绘");
  await page.getByText("并排对比").click();
  await page.getByText("算法实验室").click();
  await expect(page.locator("canvas")).toHaveCount(6);
  await page.getByLabel("放大区域主色").click();
  await expect(page.getByRole("dialog")).toContainText("19 × 24");
  const wait = page.waitForEvent("download");
  await page.getByRole("dialog").getByText("导出图纸").click();
  const d = await wait;
  expect(await d.failure()).toBeNull();
  expect(d.suggestedFilename()).toContain("区域主色");
});
