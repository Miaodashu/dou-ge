// Copy this external spec into tests/ for execution, then remove it.
import { test, expect } from "@playwright/test";
import { browserOptions, origin } from "./e2e-support.mjs";
test.use(browserOptions);

const button = (p, name) => p.getByRole("button", { name, exact: true });
const description = (p) => p.getByLabel("描述你的拼豆构想", { exact: true });
const dialogue = (p) =>
  p
    .getByRole("group", { name: "创作对话", exact: true })
    .or(p.getByRole("region", { name: "创作对话", exact: true }));
const preview = (p) =>
  p.getByRole("figure", { name: "当前候选预览", exact: true });
const candidates = (p, n) => button(p, "选择候选 " + n);
const pressed = (p, n) =>
  p.getByRole("button", { name: "选择候选 " + n, exact: true, pressed: true });
const send = async (p, text) => {
  await description(p).fill(text);
  await button(p, "生成候选").click();
};
async function start(page, context, width) {
  const unexpected = [];
  let dialogs = 0;
  page.on("dialog", async (d) => {
    dialogs++;
    await d.dismiss();
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      unexpected.push(url.origin);
      return route.abort();
    }
    if (url.pathname.startsWith("/api/archive")) return route.abort();
    if (url.pathname.startsWith("/api/studio/")) {
      if (!url.pathname.endsWith("/options")) unexpected.push(url.pathname);
      return route.fulfill({ json: { services: [] } });
    }
    return route.continue();
  });
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto("/");
  await button(
    page.getByRole("navigation", { name: "工作室导航" }),
    "AI 创作",
  ).click();
  await expect(
    page.getByRole("heading", { name: "AI 工作室", exact: true }),
  ).toBeVisible();
  await button(page, "从想法生成").click();
  return async () => {
    expect(unexpected).toEqual([]);
    expect(dialogs).toBe(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
}

test("desktop: a new demo round does not replace the active candidate before opt-in", async ({
  page: p,
  context,
}) => {
  const verify = await start(p, context, 1440);
  await expect(dialogue(p)).toBeVisible();
  await send(p, "蓝色灯塔");
  await expect(preview(p)).toBeVisible();
  await expect(pressed(dialogue(p), 1)).toBeVisible();
  await expect(dialogue(p)).toBeVisible();
  await candidates(dialogue(p), 2).click();
  await expect(pressed(dialogue(p), 2)).toBeVisible();
  await send(p, "橙色狐狸");
  const next = button(p, "查看新候选");
  await expect(next).toBeVisible();
  await expect(preview(p)).toBeVisible();
  await expect(pressed(dialogue(p), 2)).toBeVisible();
  await next.click();
  await expect(pressed(dialogue(p), 1)).toBeVisible();
  await expect(next).toBeHidden();
  await verify();
});

test("mobile: dialogue is default, candidates explicitly switch views, drafts survive", async ({
  page: p,
  context,
}) => {
  const verify = await start(p, context, 390);
  await expect(dialogue(p)).toBeVisible();
  await expect(preview(p)).toBeHidden();
  await send(p, "蓝色灯塔");
  await expect(candidates(dialogue(p), 1)).toBeVisible();
  await expect(preview(p)).toBeHidden();
  await button(p, "预览").click();
  await expect(preview(p)).toBeVisible();
  await expect(dialogue(p)).toBeHidden();
  await button(p, "对话").click();
  await description(p).fill("未发送的月亮草稿");
  await candidates(dialogue(p), 2).click();
  await expect(preview(p)).toBeVisible();
  await button(p, "对话").click();
  await expect(description(p)).toHaveValue("未发送的月亮草稿");
  await send(p, "橙色狐狸");
  await expect(candidates(dialogue(p), 1)).toHaveCount(2);
  await expect(dialogue(p)).toBeVisible();
  await expect(preview(p)).toBeHidden();
  await expect(pressed(dialogue(p), 2)).toBeVisible();
  await verify();
});
