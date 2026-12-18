import { browserOptions, origin } from "./e2e-support.mjs";
import { test, expect } from "@playwright/test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { readFileSync } from "node:fs";
test.use({
  ...browserOptions,
  hasTouch: true,
});
test("quality comparison locks cells and exports the saved grid", async ({
  page,
}) => {
  const uploads = [],
    errors = [];
  page.on("request", (r) => {
    if (
      /archive\/(put|import)/.test(r.url()) ||
      (/^https?:/.test(r.url()) && !r.url().startsWith(origin + "/"))
    )
      uploads.push(r.url());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const upload = page.locator("input[type=file]").first();
  await page.goto("/?lab=1");
  await button("质量试验").click();
  await upload.setInputFiles({
    name: "bad.png",
    mimeType: "image/png",
    buffer: Buffer.from("broken"),
  });
  await expect(page.getByText(/图片读取失败/)).toBeVisible();
  const c = createCanvas(240, 240),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#f4ad73";
  ctx.fillRect(0, 0, 240, 240);
  ctx.fillStyle = "#211714";
  ctx.fillRect(65, 65, 25, 18);
  for (const [width, height, fmt, category] of [
    [1024, 768, "png", "宠物"],
    [1180, 820, "jpeg", "人像"],
    [1366, 1024, "webp", "动漫"],
  ]) {
    await page.setViewportSize({ width, height });
    await upload.setInputFiles({
      name: "sample." + fmt,
      mimeType: "image/" + fmt,
      buffer: c.toBuffer("image/" + fmt),
    });
    await expect(page.getByText(/图片读取失败/)).toHaveCount(0);
    await button(category).click();
    await expect(button(category)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".qCards canvas")).toHaveCount(2);
    expect(
      await page.evaluate(() => document.body.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await button("放大对照").click();
  const panels = page.locator(".qViewport");
  await panels.first().evaluate((e) => (e.scrollLeft = 75));
  await expect.poll(() => panels.last().evaluate((e) => e.scrollLeft)).toBe(75);
  await button("缩小对照").click();
  const preview = page.locator(".qCards canvas").first();
  await preview.click({ position: { x: 5, y: 5 } });
  await expect(page.locator(".quality")).toContainText("保留区 · 1 格");
  await page.screenshot({ path: test.info().outputPath("compare.png") });
  await button("还要修").click();
  const grid = page.locator(".editor .paper canvas");
  await button("橡皮").click();
  await grid.click({ position: { x: 4, y: 4 } });
  await expect(page.locator(".editor")).toContainText("改动 0 格");
  await grid.click({ position: { x: 44, y: 44 } });
  await expect(page.locator(".editor")).toContainText("改动 1 格");
  expect(
    await page
      .locator(".editor")
      .evaluate((el) => !!el.closest("dialog:modal")),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await page.locator(".editor").dispatchEvent("drop");
  await expect(page.locator(".editor")).toContainText("改动 1 格");
  await button("撤销").click();
  await expect(page.locator(".editor")).toContainText("改动 0 格");
  await button("重做").click();
  await button("画笔").click();
  await page.locator(".chips button").filter({ hasText: /^H7$/ }).click();
  await grid.click({ position: { x: 88, y: 44 } });
  await expect(page.locator(".editor")).toContainText("改动 2 格");
  await button("保存修图").click();
  await expect(page.locator(".quality")).toContainText("已保存到本机");
  await button("关闭试验").click();
  await expect(page.locator("article canvas")).toHaveCount(3);
  await page.reload();
  await button("质量试验").click();
  await page.getByText(/本机试验记录 ·/).click();
  const row = await page.evaluate(
    () => JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries[0],
  );
  expect(row.changed).toBe(2);
  expect(row.snapshot.final[0]).toBe(row.snapshot.base[0]);
  const downloaded = page.waitForEvent("download");
  await button("下载 PNG").click();
  const img = await loadImage(await (await downloaded).path());
  const output = createCanvas(img.width, img.height),
    g = output.getContext("2d");
  g.drawImage(img, 0, 0);
  const colors = Object.values(
    JSON.parse(readFileSync("src/assets/palette.json", "utf8")),
  );
  for (const [i, id] of row.snapshot.final.entries()) {
    const rgb = Array.from(
      g.getImageData(
        49 + (i % row.w) * 32,
        49 + Math.floor(i / row.w) * 32,
        1,
        1,
      ).data,
    ).slice(0, 3);
    expect(rgb).toEqual(
      Array.from(Buffer.from(id < 0 ? "ffffff" : colors[id].slice(1), "hex")),
    );
  }
  await button("打开修图").click();
  await expect(page.locator(".editor")).toContainText("改动 2 格");
  expect(errors).toEqual([]);
  expect(uploads).toEqual([]);
});

test("rapid parameter change and unavailable local storage keep an exportable draft", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k.startsWith("douge-quality"))
        throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, k, v);
    };
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto("/?lab=1");
  await button("质量试验").click();
  await button("24²").click();
  await button("16²").click();
  await button("动漫").click();
  await button("宠物").click();
  await expect(page.locator(".qHead")).toContainText("16 × 16");
  await expect(button("宠物")).toHaveAttribute("aria-pressed", "true");
  await button("直接用").click();
  await expect(page.locator(".quality")).toContainText("保存失败");
  await expect(page.locator(".quality")).not.toContainText("已保存到本机");
  const download = page.waitForEvent("download");
  await button("导出当前稿").click();
  expect((await download).suggestedFilename()).toContain("16x16");
});

test("the same file retains its anonymous code, rejection and unfinished sessions stay distinct", async ({
  page,
}) => {
  await page.goto("/?lab=1");
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  await click("质量试验");
  const c = createCanvas(90, 90),
    g = c.getContext("2d");
  g.fillStyle = "orange";
  g.fillRect(0, 0, 90, 90);
  const upload = async (name) => {
    await page
      .locator("input[type=file]")
      .first()
      .setInputFiles({
        name,
        mimeType: "image/png",
        buffer: c.toBuffer("image/png"),
      });
    await expect(page.locator(".qFoot").first()).toContainText(/(576|900) 颗/);
  };
  await upload("private.png");
  await page.getByLabel("评价者代号").fill("P01");
  await click("都不满意");
  await expect(page.locator(".quality")).toContainText("双拒");
  await click("24²");
  await upload("same.png");
  await page.getByLabel("评价者代号").fill("P02");
  await click("暂存未完成");
  await expect(page.locator(".quality")).toContainText("本机试验记录 · 2");
  const rows = await page.evaluate(
    () => JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries,
  );
  expect(rows[0].sample).toBe(rows[1].sample);
  expect(rows.map((r) => r.complete)).toEqual([false, false]);
  expect(rows.map((r) => r.rater)).toEqual(["P02", "P01"]);
  expect(rows[0].choice).toBeUndefined();
  await page.getByText(/本机试验记录 ·/).click();
  const d = page.waitForEvent("download");
  await click("导出匿名明细");
  const json = readFileSync(await (await d).path(), "utf8");
  for (const key of ["P01", "P02", "private.png", "snapshot", rows[0].sample])
    expect(json).not.toContain(key);
  const report = JSON.parse(json);
  expect(report[0].sample).toBe(report[1].sample);
  expect(report[0].rater).not.toBe(report[1].rater);
});

test("two tabs keep both votes and a stale edit cannot replace a saved one", async ({
  page,
  context,
}) => {
  const second = await context.newPage();
  const pages = [page, second];
  const click = (p, name) =>
    p.getByRole("button", { name, exact: true }).click();
  await Promise.all(
    pages.map(async (p) => {
      await p.goto("/?lab=1");
      await click(p, "质量试验");
      await click(p, "直接用");
      await expect(p.locator(".quality")).toContainText("已保存到本机");
    }),
  );
  for (const p of pages) {
    await p.reload();
    await click(p, "质量试验");
    await p.getByText("本机试验记录 · 2").click();
    await p.getByRole("button", { name: "打开修图" }).first().click();
    await click(p, "橡皮");
    const canvas = p.locator(".editor canvas");
    await canvas.scrollIntoViewIfNeeded();
    const r = await canvas.boundingBox();
    await canvas.click({ position: { x: r.width * 0.5, y: r.height * 0.5 } });
    await expect(p.locator(".editor")).toContainText("改动 1 格");
  }
  await click(page, "保存修图");
  await expect(page.locator(".editor")).toHaveCount(0);
  await click(second, "保存修图");
  await expect(second.locator(".editor")).toContainText("保存失败");
  const rows = await page.evaluate(
    () => JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries,
  );
  expect(rows.map((e) => e.revision)).toEqual([2, 1]);
});

test("local tune applied in selection leaves the lock and exterior unchanged", async ({
  page,
}) => {
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  await page.goto("/?lab=1");
  await click("质量试验");
  const c = createCanvas(240, 240),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#e4b685";
  ctx.fillRect(0, 0, 240, 240);
  await page
    .locator("input[type=file]")
    .first()
    .setInputFiles({
      name: "flat.png",
      mimeType: "image/png",
      buffer: c.toBuffer("image/png"),
    });
  await expect(page.locator(".qFoot").first()).toContainText("900 颗");
  await page
    .locator(".qCards canvas")
    .first()
    .click({ position: { x: 3, y: 3 } });
  await click("还要修");
  await click("智能精修");
  await click("局部换色");
  const canvas = page.getByLabel("拖动框选调优区域");
  await canvas.scrollIntoViewIfNeeded();
  const r = await canvas.boundingBox();
  await page.mouse.move(r.x + 2, r.y + 2);
  await page.mouse.down();
  await page.mouse.move(
    r.x + (2.5 * r.width) / 30,
    r.y + (2.5 * r.height) / 30,
  );
  await page.mouse.up();
  await page.locator(".tune select").last().selectOption({ label: "H7" });
  await click("应用调优");
  await expect(page.locator(".editor")).toContainText("改动 8 格");
  await click("撤销");
  await expect(page.locator(".editor")).toContainText("改动 0 格");
  await click("重做");
  await click("保存修图");
  await expect(page.locator(".quality")).toContainText("已保存到本机");
  const snap = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("douge-quality-eval-v1")).entries[0]
        .snapshot,
  );
  expect(snap.final.flatMap((x, i) => (x === snap.base[i] ? [] : [i]))).toEqual(
    [1, 2, 30, 31, 32, 60, 61, 62],
  );
});
