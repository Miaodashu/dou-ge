import { test, expect } from "@playwright/test";
import { browserOptions, origin } from "./e2e-support.mjs";

test.use(browserOptions);

const button = (p, name) => p.getByRole("button", { name, exact: true });

for (const width of [1440, 390]) {
  test(`AI result stays visible after six rounds and enlarges only on request at ${width}px`, async ({
    context,
    page: p,
  }) => {
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || url.pathname.startsWith("/api/archive"))
        return route.abort();
      if (url.pathname.startsWith("/api/studio/"))
        return route.fulfill({ json: { services: [] } });
      return route.continue();
    });
    await p.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await p.goto("/");
    await button(
      p.getByRole("navigation", { name: "工作室导航" }),
      "AI 创作",
    ).click();
    await expect(
      p.getByRole("heading", { name: "AI 工作室", exact: true }),
    ).toBeVisible();
    await button(p, "从想法生成").click();
    const history = p.locator(".aiRounds5");
    const viewer = p.locator(".aiViewer5");
    const preview = viewer.locator(".aiViewport5");

    for (let round = 1; round <= 6; round++) {
      await p
        .getByLabel("描述你的拼豆构想", { exact: true })
        .fill(`灯塔与橘色星星 ${round}`);
      await button(p, "生成候选").click();
      const entry = history.getByRole("region", {
        name: `第 ${round} 轮`,
        exact: true,
      });
      await expect(button(entry, "选择候选 2")).toBeAttached();
      await expect(p.getByRole("dialog")).toHaveCount(0);
    }

    await expect(
      history.getByRole("region", { name: /^第 \d+ 轮$/ }).first(),
    ).toHaveAccessibleName("第 6 轮");
    expect(
      await history.evaluate((node) => node.scrollHeight - node.clientHeight),
    ).toBeGreaterThan(40);
    if (width === 390) {
      await history.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      const scroll = await history.evaluate((node) => node.scrollTop);
      expect(scroll).toBeGreaterThan(40);
      await button(p, "预览").click();
      await expect(preview).toBeInViewport({ ratio: 0.35 });
      await button(p, "对话").click();
      await expect
        .poll(() => history.evaluate((node) => node.scrollTop))
        .toBe(scroll);
      await button(p, "预览").click();
    } else {
      await expect(preview).toBeInViewport({ ratio: 0.35 });
      const before = await preview.boundingBox();
      await history.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await expect
        .poll(() => history.evaluate((node) => node.scrollTop))
        .toBeGreaterThan(40);
      await expect(preview).toBeInViewport({ ratio: 0.35 });
      const after = await preview.boundingBox();
      expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(2);
    }

    const enlarge = button(viewer, "放大预览");
    await expect(enlarge).toBeInViewport();
    await enlarge.click();
    const dialog = p.getByRole("dialog", { name: "放大预览", exact: true });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", { name: "放大预览", exact: true }),
    ).toBeVisible();
    await p.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(enlarge).toBeFocused();
    await expect(preview).toBeInViewport({ ratio: 0.35 });
  });
}
