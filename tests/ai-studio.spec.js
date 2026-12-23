import { test, expect } from "@playwright/test";
import { browserOptions, origin } from "./e2e-support.mjs";

test.use(browserOptions);

const button = (p, name) => p.getByRole("button", { name, exact: true });
const description = (p) => p.getByLabel("描述你的拼豆构想", { exact: true });
const works = (p) =>
  p.evaluate(
    async () => (await (await import("/src/studio/model.ts")).readDB()).works,
  );

async function offline(context) {
  let generations = 0;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname.startsWith("/api/archive"))
      return route.abort();
    if (url.pathname.startsWith("/api/studio/")) {
      if (url.pathname.endsWith("/generate")) generations++;
      return route.fulfill({ json: { services: [] } });
    }
    return route.continue();
  });
  return () => generations;
}

async function openStudio(p) {
  await p.goto("/");
  await button(
    p.getByRole("navigation", { name: "工作室导航" }),
    "AI 创作",
  ).click();
  await expect(
    p.getByRole("heading", { name: "AI 工作室", exact: true }),
  ).toBeVisible();
  await button(p, "从想法生成").click();
  expect(decodeURIComponent(new URL(p.url()).hash)).toBe("#AI 创作");
}

for (const width of [1440, 390]) {
  test(`standalone offline AI Studio creates an editable work at ${width}px`, async ({
    context,
    page: p,
  }) => {
    const generationCalls = await offline(context);
    await p.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await openStudio(p);
    await expect(p.getByRole("dialog")).toHaveCount(0);
    expect(
      await p.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);

    await description(p).fill("蓝色灯塔和橙色星星");
    await button(p, "小挂件").click();
    await button(p, "生成候选").click();
    const first = button(p, "选择候选 1");
    const second = button(p, "选择候选 2");
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    await first.click();
    await button(p, "AI 原图").click();
    const preview = p.getByLabel("当前候选预览", { exact: true });
    const raster = preview.getByRole("img", { name: "AI 原图", exact: true });
    const pixels1 = await raster.getAttribute("src");
    expect(pixels1).toBeTruthy();
    if (width === 390) await button(p, "对话").click();
    await second.click();
    if (width === 390)
      await expect(
        p.getByText("第 1 轮 · 候选 2", { exact: true }),
      ).toBeVisible();
    else await expect(second).toHaveAttribute("aria-pressed", "true");
    await expect(raster).toBeVisible();
    expect(await raster.getAttribute("src")).not.toBe(pixels1);
    await button(p, "拼豆预览").click();
    await expect(
      preview.getByRole("img", { name: "拼豆图纸预览" }),
    ).toBeVisible();
    const size = p.getByLabel("图纸格数", { exact: true });
    const cap = p.getByLabel("颜色上限", { exact: true });
    await size.fill("20");
    await size.press("Tab");
    await cap.fill("8");
    await cap.press("Tab");
    await expect(size).toHaveValue("20");
    await expect(cap).toHaveValue("8");
    expect(generationCalls()).toBe(0);
    expect(await works(p)).toHaveLength(0);

    await p.reload();
    await expect(description(p)).toHaveValue("蓝色灯塔和橙色星星");
    await expect(second).toHaveAttribute("aria-pressed", "true");
    if (width === 390) await button(p, "预览").click();
    await expect(size).toHaveValue("20");
    await expect(cap).toHaveValue("8");
    expect(await works(p)).toHaveLength(0);

    await expect(button(p, "进入像素编辑")).toBeEnabled();
    await button(p, "进入像素编辑").click();
    await expect(p).toHaveURL(/#work\//);
    await expect(p.locator(".workName5 small")).toHaveText("已保存");
    const [work] = await works(p);
    expect(work.cfg.w).toBe(20);
    expect(work.cfg.max).toBe(8);
    expect(work.grid.length).toBe(work.cfg.w * work.cfg.h);
    expect(work.grid.some((id) => id >= 0)).toBe(true);
    expect(generationCalls()).toBe(0);
  });
}

test("new session does not save a Work; reopen restores the prior session", async ({
  context,
  page: p,
}) => {
  await offline(context);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  const prompt = "蓝色灯塔和橙色星星";
  await description(p).fill(prompt);
  await button(p, "生成候选").click();
  await button(p, "选择候选 2").click();
  await button(p, "新建会话").click();
  await button(p, "从想法生成").click();
  await expect(description(p)).toHaveValue("");
  expect(await works(p)).toHaveLength(0);

  const history = p.getByRole("navigation", { name: "创作会话" });
  const named = button(history, prompt);
  await named.click();
  await expect(named).toHaveAttribute("aria-current", "true");
  await expect(description(p)).toHaveValue(prompt);
  await expect(button(p, "选择候选 2")).toHaveAttribute("aria-pressed", "true");
  expect(await works(p)).toHaveLength(0);
});

test("reduced motion keeps candidate selection and preview without an animation", async ({
  context,
  page: p,
}) => {
  const calls = await offline(context);
  await p.emulateMedia({ reducedMotion: "reduce" });
  await openStudio(p);
  await description(p).fill("狐狸");
  await button(p, "生成候选").click();
  await button(p, "选择候选 2").click();
  const preview = p.getByRole("img", { name: "拼豆图纸预览" });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveCSS("animation-name", "none");
  await expect(button(p, "选择候选 2")).toHaveAttribute("aria-pressed", "true");
  expect(calls()).toBe(0);
});
