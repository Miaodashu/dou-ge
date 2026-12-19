import { test, expect } from "@playwright/test";

const api = "/api/ai-core/v1";
const button = (p, name) => p.getByRole("button", { name, exact: true });
const prompt = (p) => p.getByLabel("描述你的拼豆构想", { exact: true });
const candidate = (p, n) =>
  p.getByRole("region", { name: `第 ${n} 稿`, exact: true });
const preview = (p, n) =>
  p
    .getByRole("figure", { name: "当前候选预览" })
    .getByText(`正在看：第 ${n} 稿`, { exact: true });

test("SQLite AI Studio keeps a pinned preview separate from remix target across reconnect", async ({
  page: p,
  context,
}) => {
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto("/");
  await button(
    p.getByRole("navigation", { name: "工作室导航" }),
    "AI 创作",
  ).click();
  await expect(
    p.getByRole("heading", { name: "AI 工作室", exact: true }),
  ).toBeVisible();
  await button(p, "新建会话").click();
  const root = p.locator("[data-session-id]");
  await expect(root).toHaveAttribute("data-session-id", /.+/);
  const sid = await root.getAttribute("data-session-id");
  const path = api + "/sessions/" + encodeURIComponent(sid);
  async function state() {
    const response = await p.request.get(
      new URL(path + "?after=0", p.url()).href,
      {
        headers: { "X-Douge-Core": "1" },
      },
    );
    expect(response.ok()).toBe(true);
    return response.json();
  }

  async function generate(text) {
    await prompt(p).fill(text);
    const request = p.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URL(req.url()).pathname === path + "/messages" &&
        req.postDataJSON()?.text === text,
    );
    await button(p, "发送").click();
    const message = await request;
    const accepted = await message.response();
    expect(accepted?.ok()).toBe(true);
    const { jobId } = await accepted.json();
    const confirm = p.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          api + "/jobs/" + jobId + "/confirm",
    );
    await button(p, "确认生成").click();
    expect((await confirm).ok()).toBe(true);
    return message;
  }

  const first = "第一轮 蓝色灯塔与星星";
  const second = "第二轮 橙色港湾与灯塔";
  const remix = "仅修改第二稿的天空颜色";
  const sent = await generate(first);
  expect(sent.postDataJSON().baseVersionId ?? null).toBeNull();
  await expect(candidate(p, 1)).toBeVisible();
  await generate(second);
  await expect(candidate(p, 2)).toBeVisible();

  await button(candidate(p, 2), "作为修改对象").click();
  await button(candidate(p, 1), "查看").click();
  await button(p, "采用此稿").click();
  await expect(preview(p, 1)).toBeVisible();
  await expect(p.getByText("修改对象：第 2 稿", { exact: true })).toBeVisible();
  const versions = (doc) =>
    doc.events.filter((e) => e.type === "candidate.ready");
  const before = versions(await state());
  expect(before).toHaveLength(2);
  const version = before[1].payload.versionId;
  const edit = await generate(remix);
  expect(edit.postDataJSON().baseVersionId).toBe(version);

  const reconnectWrites = [];
  p.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname.startsWith(api))
      reconnectWrites.push(req.url());
  });
  await context.setOffline(true);
  await expect(
    p.getByText("已断开，保留当前稿", { exact: true }),
  ).toBeVisible();
  await expect(preview(p, 1)).toBeVisible();
  const catchup = p.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === path &&
      response.ok(),
  );
  await context.setOffline(false);
  await catchup;
  await expect(candidate(p, 3)).toBeVisible();
  await expect(preview(p, 1)).toBeVisible();
  const palette = p.getByRole("group", { name: "点色号高亮" });
  const swatch = palette.locator("button[aria-pressed]").first();
  await swatch.click();
  await expect(swatch).toHaveAttribute("aria-pressed", "true");
  await expect(p.getByText(/正在高亮.*不修改图纸/)).toBeVisible();
  await button(palette, "取消高亮").click();
  await expect(swatch).toHaveAttribute("aria-pressed", "false");
  const after = await state();
  expect(after.selectedVersionId).toBe(before[0].payload.versionId);
  const ready = versions(after);
  expect(ready).toHaveLength(3);
  expect(new Set(ready.map((e) => e.payload.jobId)).size).toBe(3);
  expect(ready[2].payload.parentId).toBe(version);
  expect(reconnectWrites).toEqual([]);
});

test("mobile conversation and canvas preserve draft; memory and color reduction use real SQLite", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  await button(
    p.getByRole("navigation", { name: "工作室导航" }),
    "AI 创作",
  ).click();
  await button(p, "会话").click();
  await button(p, "新建会话").click();
  await prompt(p).fill("蓝围巾橘猫");
  await button(p, "发送").click();
  await button(p, "确认生成").click();
  await expect(candidate(p, 1)).toBeVisible();
  await prompt(p).fill("未发送的下一轮");
  await button(candidate(p, 1), "查看").click();
  await expect(p.getByRole("figure", { name: "当前候选预览" })).toBeVisible();
  const history = p.locator("[data-session-id]");
  const endpoint =
    api + "/sessions/" + (await history.getAttribute("data-session-id"));
  const versionStates = async () =>
    (
      await (
        await p.request.get(new URL(endpoint + "?after=0", p.url()).href)
      ).json()
    ).events
      .filter((e) => e.type === "candidate.ready")
      .map((e) => e.payload);
  const size = p.getByLabel("颜色上限", { exact: true });
  await size.fill("6");
  await size.press("Tab");
  await button(p, "另存转图版本").click();
  await expect.poll(async () => (await versionStates()).length).toBe(2);
  const [base, derived] = await versionStates();
  expect(derived.assetId).toBe(base.assetId);
  expect(derived.parentId).toBe(base.versionId);
  await p.locator(".coreMemory5 summary").click();
  await p.getByLabel("要记住的内容").fill("保留蓝色围巾");
  await button(p, "固定到本会话").click();
  await expect(p.getByText("保留蓝色围巾", { exact: true })).toBeVisible();
  await button(p, "对话").click();
  await expect(prompt(p)).toHaveValue("未发送的下一轮");
  await expect(button(p, "确认生成")).toHaveCount(0);
  await p.reload();
  await expect(prompt(p)).toHaveValue("未发送的下一轮");
  await button(p, "预览").click();
  await p.locator(".coreMemory5 summary").click();
  await expect(p.getByText("保留蓝色围巾", { exact: true })).toBeVisible();
});
