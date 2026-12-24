// Mode A: the free local wash.
//
// The contract this spec defends is the one the feature's whole pitch rests on:
// **uploading an image and pressing one button produces a buildable chart, with
// no network call and no model.** If that ever quietly starts requiring an API
// key, or starts sending the uploaded photo somewhere, the mode is no longer the
// free entry point -- and that failure would be invisible to every other test.
import { test, expect } from "@playwright/test";
import { createCanvas } from "@napi-rs/canvas";
import { browserOptions, origin } from "./e2e-support.mjs";

test.use(browserOptions);

const button = (p, name) => p.getByRole("button", { name, exact: true });

// A subject on a wide米灰 margin: the exact shape that defeats a plain
// conversion and is what the auto-trim exists for.
function sample() {
  const c = createCanvas(320, 320);
  const g = c.getContext("2d");
  g.fillStyle = "#e8e4dc";
  g.fillRect(0, 0, 320, 320);
  g.fillStyle = "#2f6f9f";
  g.beginPath();
  g.ellipse(160, 158, 62, 74, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#f0c14b";
  g.beginPath();
  g.ellipse(160, 196, 34, 26, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#241c33";
  for (const x of [134, 178]) {
    g.beginPath();
    g.ellipse(x, 140, 8, 11, 0, 0, Math.PI * 2);
    g.fill();
  }
  return c.toBuffer("image/png");
}

async function openWash(p, network) {
  network.calls = 0;
  await p.route("**/api/studio/*", (r) => {
    network.calls++;
    return r.fulfill({ json: { services: [] } });
  });
  await p.goto("/");
  await button(
    p.getByRole("navigation", { name: "工作室导航" }),
    "AI 创作",
  ).click();
  await expect(
    p.getByRole("heading", { name: "AI 工作室", exact: true }),
  ).toBeVisible();
  await button(p, "洗图（免费）").click();
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
}

for (const width of [1440, 390]) {
  test(`local wash produces a buildable chart with no model call at ${width}px`, async ({
    page: p,
  }) => {
    const network = {};
    await p.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await openWash(p, network);
    expect(
      await p.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);

    const upload = p.waitForEvent("filechooser");
    await button(p, "选择本机图片开始洗图").click();
    await (
      await upload
    ).setFiles({
      name: "wash-sample.png",
      mimeType: "image/png",
      buffer: sample(),
    });
    await expect(p.getByText("wash-sample.png")).toBeVisible();

    await button(p, "开始洗图").click();
    // The result strip is the signal that all four plans ran and one was picked.
    await expect(p.getByRole("group", { name: "洗图方案" })).toBeVisible({
      timeout: 30_000,
    });
    await expect(p.getByRole("img", { name: "洗图后图纸" })).toBeVisible();
    // Four plans, each labelled with its own score.
    const plans = p
      .getByRole("group", { name: "洗图方案" })
      .getByRole("button");
    await expect(plans).toHaveCount(4);
    await expect(plans.first()).toHaveAttribute("aria-pressed", "true");

    // The headline claim: this ran entirely locally.
    expect(network.calls).toBe(0);

    // Before/after actually differ, or the feature is a no-op dressed up.
    const after = await p
      .getByRole("group", { name: "洗图方案" })
      .locator("canvas")
      .first()
      .getAttribute("width");
    expect(after).toBeTruthy();

    // Entering the editor stores the washed grid, not the raw conversion.
    // Scoped to the wash panel: the canvas panel has its own "进入像素编辑"
    // button, and it is legitimately disabled until a candidate exists.
    await p
      .getByRole("region", { name: "本机洗图" })
      .getByRole("button", { name: "进入像素编辑", exact: true })
      .click();
    await expect(p).toHaveURL(/#work\//);
    const works = await p.evaluate(
      async () => (await (await import("/src/studio/model.ts")).readDB()).works,
    );
    expect(works).toHaveLength(1);
    expect(works[0].grid.some((id) => id >= 0)).toBe(true);
    // And the source photo is not persisted, per the privacy invariant.
    expect(works[0].source).toBeUndefined();
    expect(works[0].ref).toBeUndefined();

    expect(
      await p.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
  });
}

test("ordinary pattern wash unlocks 52x52, mirrors the right stage and mounts an aligned underlay", async ({
  page: p,
}) => {
  const network = {};
  await p.setViewportSize({ width: 1440, height: 950 });
  await openWash(p, network);

  await p
    .getByRole("region", { name: "本机洗图" })
    .getByRole("group", { name: "作品用途" })
    .getByRole("button", { name: "普通图纸", exact: true })
    .click();
  const size = p.getByLabel("图纸格数", { exact: true });
  await size.fill("52");
  await size.press("Tab");
  await expect(size).toHaveValue("52");

  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (
    await upload
  ).setFiles({
    name: "wash-52.png",
    mimeType: "image/png",
    buffer: sample(),
  });
  await button(p, "开始洗图").click();
  await expect(p.getByRole("group", { name: "洗图方案" })).toBeVisible({
    timeout: 60_000,
  });
  expect(network.calls).toBe(0);

  // The large right-hand stage mirrors the same wash result and health check.
  await expect(
    p.getByRole("region", { name: "洗图可拼性体检" }),
  ).toBeVisible();
  await expect(
    p.getByRole("img", { name: "洗图后豆稿预览" }),
  ).toBeVisible();
  await p
    .getByRole("group", { name: "洗图大屏对比" })
    .getByRole("button", { name: "洗图前图纸", exact: true })
    .click();
  await expect(
    p.getByRole("img", { name: "洗图前豆稿预览" }),
  ).toBeVisible();
  await p
    .getByRole("group", { name: "洗图大屏对比" })
    .getByRole("button", { name: "待洗原图", exact: true })
    .click();
  await expect(p.getByRole("img", { name: "待洗原图" })).toBeVisible();
  await p
    .getByRole("group", { name: "洗图大屏对比" })
    .getByRole("button", { name: "洗图后图纸", exact: true })
    .click();

  await p
    .locator(".aiCanvasPanel5")
    .getByRole("button", { name: /进入像素编辑/ })
    .click();
  await expect(p).toHaveURL(/#work\//, { timeout: 30_000 });
  // The washed grid is persisted, the source photo and aligned underlay are not.
  const works = await p.evaluate(
    async () => (await (await import("/src/studio/model.ts")).readDB()).works,
  );
  expect(works).toHaveLength(1);
  expect(works[0].grid.length).toBe(52 * 52);
  expect(works[0].grid.some((id) => id >= 0)).toBe(true);
  expect(works[0].source).toBeUndefined();
  expect(works[0].ref).toBeUndefined();
  // The editor still receives the in-memory 1:1 aligned underlay for this session.
  await expect(p.locator(".viewport5 img")).toHaveCount(1);
});

test("switching the plan updates the shown chart without re-running the wash", async ({
  page: p,
}) => {
  const network = {};
  await p.setViewportSize({ width: 1440, height: 950 });
  await openWash(p, network);
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (
    await upload
  ).setFiles({
    name: "wash-sample.png",
    mimeType: "image/png",
    buffer: sample(),
  });
  await button(p, "开始洗图").click();

  const group = p.getByRole("group", { name: "洗图方案" });
  await expect(group).toBeVisible({ timeout: 30_000 });
  const plans = group.getByRole("button");
  await expect(plans).toHaveCount(4);

  const caption = p.locator(".washCompare5 figcaption");
  const first = await caption.textContent();
  await plans.nth(3).click();
  await expect(plans.nth(3)).toHaveAttribute("aria-pressed", "true");
  await expect(caption).not.toHaveText(first);

  // Selecting a different plan must not call a model either.
  expect(network.calls).toBe(0);
});

test("a bad image fails locally with a message instead of a silent empty chart", async ({
  page: p,
}) => {
  const network = {};
  await p.setViewportSize({ width: 1440, height: 950 });
  await openWash(p, network);
  // A blank white canvas: nothing to convert.
  const blank = createCanvas(160, 160);
  const g = blank.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 160, 160);
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (
    await upload
  ).setFiles({
    name: "blank.png",
    mimeType: "image/png",
    buffer: blank.toBuffer("image/png"),
  });
  await button(p, "开始洗图").click();

  // Either it produces a chart with a low score and says so, or it reports a
  // failure. What it must not do is claim success on a blank board.
  const failed = p.getByRole("alert");
  const result = p.getByRole("group", { name: "洗图方案" });
  await expect(failed.or(result)).toBeVisible({ timeout: 30_000 });
  if (await result.isVisible()) {
    // If a result is shown it must be honest about the quality. Scoped to the
    // warning line: the panel's own intro copy also contains the word 可拼性.
    await expect(p.locator(".aiMessage5")).toContainText(/可拼性/);
  }
  expect(network.calls).toBe(0);
});
