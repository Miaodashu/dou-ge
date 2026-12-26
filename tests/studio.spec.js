import { browserOptions, origin } from "./e2e-support.mjs";
import { test, expect } from "@playwright/test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { readFileSync } from "node:fs";
const palette = JSON.parse(readFileSync("src/assets/palette.json"));
const colors = Object.values(palette),
  black = Object.keys(palette).indexOf("H7");
test.use({
  ...browserOptions,
  hasTouch: true,
  viewport: { width: 1024, height: 768 },
});
const btn = (p, name) => p.getByRole("button", { name, exact: true });
const click = (p, name) => btn(p, name).click();
const db = (p) =>
  p.evaluate(async () => await (await import("/src/studio/model.ts")).readDB());
async function choose(p, title, file) {
  const upload = p.waitForEvent("filechooser");
  await click(p, title);
  await (await upload).setFiles(file);
}
async function data(p, button) {
  const d = p.waitForEvent("download");
  await click(p, button);
  return readFileSync(await (await d).path());
}
async function at(p, x = 0, y = 0) {
  const r = await p.locator(".paint5").boundingBox();
  await p.touchscreen.tap(
    Math.floor(r.x + x * r.width + 3),
    Math.floor(r.y + y * r.height + 3),
  );
}
async function saved(p) {
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
}
test.beforeEach(async ({ context, page }) => {
  await context.route("**/*", (r) => {
    const url = new URL(r.request().url());
    return url.origin !== origin ||
      url.pathname.startsWith("/api/archive") ||
      url.pathname.includes("cat.svg") ||
      url.pathname.endsWith("/generate")
      ? r.abort()
      : r.continue();
  });
  page.on("pageerror", (e) => {
    throw e;
  });
});
for (const [file, width, height] of [
  [process.env.DOUGE_JPG, 1024, 768],
  [process.env.DOUGE_PNG, 1180, 820],
]) {
  test(
    "input, edit, restore, exact mirrored PNG and paginated boards " + width,
    async ({ page: p }) => {
      test.skip(!file, "Local user-provided image required");
      await p.setViewportSize({ width, height });
      await p.goto("/");
      await click(p, "图片转图");
      await choose(p, "选择本机图片", file);
      await click(p, "进入创作台");
      await saved(p);
      const before = (await db(p)).works[0];
      expect(before.source).toBeUndefined();
      expect(before.grid.length).toBe(4096);
      await at(p);
      await saved(p);
      expect((await db(p)).works[0].grid[0]).toBe(black);
      await click(p, "橡皮");
      await at(p);
      await saved(p);
      expect((await db(p)).works[0].grid[0]).toBe(-1);
      await click(p, "撤销");
      await saved(p);
      await click(p, "显示");
      await click(p, "重新取景与转图");
      await click(p, "关闭");
      await p.reload();
      await saved(p);
      const v = (await db(p)).works[0];
      expect(v.grid[0]).toBe(black);
      expect(v.original).toEqual(before.grid);
      await click(p, "导出");
      await p.getByText("左右镜像").check();
      const im = await loadImage(await data(p, "成品 PNG")),
        c = createCanvas(im.width, im.height).getContext("2d");
      c.drawImage(im, 0, 0);
      const bytes = c.getImageData(0, 0, im.width, im.height).data;
      const expected = v.grid.map((_, i) => v.grid[i + 63 - 2 * (i % 64)]);
      const grid = expected.map((_, i) => {
        const s = im.width / 64,
          at =
            4 *
            (Math.floor(((i % 64) + 0.5) * s) +
              im.width * Math.floor((Math.floor(i / 64) + 0.5) * s));
        return bytes[at + 3]
          ? colors.indexOf(
              "#" + Buffer.from(bytes.slice(at, at + 3)).toString("hex"),
            )
          : -1;
      });
      expect(grid).toEqual(expected);
      const w = p.waitForEvent("popup");
      await p.evaluate(() => {
        const open = window.open;
        window.open = (...args) => {
          const win = open(...args);
          win.print = () => {};
          return win;
        };
      });
      await click(p, "打印 / 存为 PDF");
      const tab = await w;
      await expect(tab.locator("canvas")).toHaveCount(9);
      await expect(tab.locator("div").last()).toContainText("起点行 59 列 59");
      await tab.close();
      await click(p, "关闭");
      await click(p, "返回作品库");
      await click(p, "数据实验室");
      await click(p, "从作品纳入");
      await click(p, "确认纳入");
      await expect(p.getByText(/1 个来源/)).toBeVisible();
      await choose(p, "同条件盲选", file);
      await click(p, "都不满意");
      await expect(p.getByText("已保存到样本")).toBeVisible();
      await click(p, "关闭");
      await click(p, "问题回看");
      await expect(p.getByText(/有标记 · 1/)).toBeVisible();
      const anon = JSON.parse((await data(p, "匿名明细")).toString());
      expect(anon[0].choice).toBe("双拒");
      expect(anon[0].snapshot).toBeUndefined();
      await click(p, "样本");
      await click(p, "排除");
      await click(p, "实验结果");
      const coverage = p.getByRole("region", { name: "封存评测覆盖" });
      await expect(coverage).toContainText("人像：0/5");
      await expect(coverage).toContainText("覆盖达标也不代表质量达标");
      await expect(p.getByText("试验记录 · 0")).toBeVisible();
      await click(p, "样本");
      await expect(p.getByText(/0 个来源/)).toBeVisible();
      p.once("dialog", (d) => d.accept());
      await click(p, "撤回并删除");
      await expect(btn(p, "排除")).toHaveCount(0);
    },
  );
}
test("tracing, reposition, opacity and pinch isolation", async ({
  page: p,
  context,
}) => {
  const file = process.env.DOUGE_PNG;
  test.skip(!file, "Local image required");
  await p.setViewportSize({ width: 1366, height: 1024 });
  await p.goto("/");
  await p.getByRole("button", { name: /垫图描绘/ }).click();
  await choose(p, "选择本机图片", file);
  await click(p, "进入创作台");
  await saved(p);
  await expect(btn(p, "跟拼")).toBeDisabled();
  await click(p, "底图已锁定");
  await p.mouse.move(440, 310);
  await p.mouse.down();
  await p.mouse.move(496, 335);
  await p.mouse.up();
  await saved(p);
  const first = (await db(p)).works[0];
  expect(first.layer.x).toBeGreaterThan(0);
  expect(first.grid.every((v) => v < 0)).toBeTruthy();
  await click(p, "拖动定位中");
  const cdp = await context.newCDPSession(p);
  for (const [type, touchPoints] of [
    ["touchStart", [{ x: 500, y: 300 }]],
    [
      "touchStart",
      [
        { x: 500, y: 300 },
        { x: 650, y: 300 },
      ],
    ],
    [
      "touchMove",
      [
        { x: 470, y: 300 },
        { x: 690, y: 300 },
      ],
    ],
    ["touchEnd", []],
  ]) {
    await cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  }
  await expect(btn(p, "跟拼")).toBeDisabled();
  await at(p, 0.5, 0.5);
  await saved(p);
  await p.getByLabel("豆稿不透明度").press("Home");
  await saved(p);
  const v = (await db(p)).works[0];
  expect(v.grid.filter((i) => i >= 0)).toHaveLength(1);
  expect(v.layer.beads).toBe(0);
  await click(p, "导出");
  const doc = JSON.parse((await data(p, "完整作品文件")).toString());
  expect(doc.ref).toBeUndefined();
  expect(doc.grid).toEqual(v.grid);
});
test("stock, resume board, concurrent deduction and reversal", async ({
  page: p,
  context,
}) => {
  await p.goto("/");
  await click(p, "豆仓");
  await click(p, "批量入库");
  await p.locator("textarea").fill("H7,86");
  await click(p, "预览入库");
  await click(p, "确认入库");
  await click(p, "首页");
  await click(p, "自由绘制");
  await click(p, "进入创作台");
  await at(p);
  await click(p, "备料");
  await p.locator("button.supply5").click();
  await saved(p);
  expect(Object.values((await db(p)).stock)).toEqual([86]);
  await click(p, "跟拼");
  await click(p, "本板此色完成");
  await saved(p);
  await p.reload();
  await click(p, "完工 · 核对用量");
  await saved(p);
  const other = await context.newPage();
  await other.goto(p.url());
  await saved(other);
  for (const t of [p, other]) {
    await click(t, "完工扣库存");
    await click(t, "确认扣减");
    if (t === p) await saved(p);
  }
  await expect(other.locator(".error5")).toContainText("其他窗口");
  const retained = other
    .locator("dialog[open]")
    .filter({ hasText: "确认本批实际消耗" });
  await expect(retained.getByRole("status")).toHaveText(
    "扣减未保存，已保留实际用量。",
  );
  await expect(retained.getByLabel("H7 消耗")).toHaveValue("1");
  expect(Object.values((await db(p)).stock)).toEqual([85]);
  await click(p, "返回作品库");
  await click(p, "豆仓");
  await click(p, "出入库流水");
  p.once("dialog", (d) => d.accept());
  await btn(p, "冲销").first().click();
  await expect
    .poll(async () => Object.values((await db(p)).stock))
    .toEqual([86]);
});
test("disabled storage and quota still allow file export", async ({
  page: p,
}) => {
  for (const disabled of [false, true]) {
    await p.addInitScript((disabled) => {
      if (disabled) Object.defineProperty(window, "indexedDB", { value: null });
      else
        IDBObjectStore.prototype.put = function () {
          this.transaction.abort();
        };
    }, disabled);
    await p.goto("/");
    await click(p, "自由绘制");
    await click(p, "进入创作台");
    await expect(p.getByRole("alert")).toBeVisible();
    await click(p, "导出");
    expect(
      JSON.parse((await data(p, "完整作品文件")).toString()).grid.length,
    ).toBe(900);
    await p.goto("about:blank");
  }
});
test("legacy AI route redirects home and historical AI works stay editable", async ({
  page: p,
}) => {
  await p.goto("/#AI 创作");
  await expect(
    p.getByRole("heading", { name: "工作台", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => p.evaluate(() => decodeURIComponent(location.hash)))
    .toBe("#首页");

  // A work created by the retired AI studio must still load, edit and save.
  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const current = await m.readDB();
    const legacy = m.createWork(
      "历史 AI 草稿",
      m.config(4),
      Array(16).fill(-1),
      "AI 创作",
    );
    legacy.grid[0] = 0;
    legacy.original = legacy.grid.slice();
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [legacy],
    });
  });
  await p.reload();
  await click(p, "作品库");
  await expect(p.locator(".card5")).toHaveCount(1);
  await expect(p.getByText("历史 AI 草稿")).toBeVisible();
  await p.getByRole("button", { name: "历史 AI 草稿", exact: true }).click();
  await expect(p.locator(".paint5")).toBeVisible();
  await at(p);
  await saved(p);
  await click(p, "返回作品库");
  await expect(p.locator(".card5")).toHaveCount(1);
});
test("desktop library, revision, deletion undo, copy and damaged import", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 1512, height: 982 });
  await p.goto("/");
  await click(p, "自由绘制");
  await click(p, "进入创作台");
  await at(p);
  await saved(p);
  await click(p, "历史");
  p.once("dialog", (d) => d.accept());
  await p.locator(".version5").first().click();
  await saved(p);
  await expect(btn(p, "跟拼")).toBeDisabled();
  await click(p, "返回作品库");
  await click(p, "管理作品");
  await p.getByLabel("作品名").fill("桌面画稿");
  await click(p, "保存信息");
  await click(p, "管理作品");
  await click(p, "创建副本");
  await saved(p);
  await at(p);
  await saved(p);
  const [copy, orig] = (await db(p)).works;
  expect(copy.id).not.toEqual(orig.id);
  expect(orig.grid[0]).toEqual(-1);
  await click(p, "返回作品库");
  await btn(p, "管理作品").first().click();
  p.once("dialog", (d) => d.accept());
  await click(p, "删除作品");
  await click(p, "撤销删除");
  await expect(p.locator(".card5")).toHaveCount(2);
  await choose(p, "导入作品", {
    name: "bad.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}"),
  });
  await expect(p.getByRole("status")).toContainText("不兼容");
  await expect(p.locator(".card5")).toHaveCount(2);
});

test("color panel defaults closed at 710px and open at 711px", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 710, height: 820 });
  await p.goto("/");
  await click(p, "自由绘制");
  await click(p, "进入创作台");
  await saved(p);
  await expect(p.locator(".inspector5")).toHaveCount(0);
  const toggle = btn(p, "切换侧栏");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  const panel = p.getByRole("complementary", { name: "画布工具面板" });
  await expect(panel).toBeVisible();
  const width = await panel.evaluate((el) => {
    const content = el.querySelector(":scope > .stack5");
    return (
      content.getBoundingClientRect().width / el.getBoundingClientRect().width
    );
  });
  expect(width).toBeGreaterThan(0.85);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await p.keyboard.press("Escape");
  await expect(p.locator(".inspector5")).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await at(p, 0.5, 0.5);
  await saved(p);
  expect((await db(p)).works[0].grid.filter((v) => v >= 0)).toHaveLength(1);

  await p.setViewportSize({ width: 711, height: 820 });
  await p.reload();
  await saved(p);
  await expect(p.locator(".inspector5")).toBeVisible();
  expect((await db(p)).works[0].grid.filter((v) => v >= 0)).toHaveLength(1);
});

test("pendant draft downloads both print views without including the reference image", async ({
  page: p,
}) => {
  const file = process.env.DOUGE_PNG;
  test.skip(!file, "Local image required");
  await p.goto("/");
  await p.getByRole("button", { name: /小挂件/ }).click();
  const dialog = p.getByRole("dialog", { name: "小挂件" });
  await expect(dialog).toBeVisible();
  await choose(p, "选择本机图片", file);
  const html = (await data(p, "下载挂件试拼检查单")).toString("utf8");
  expect(html).toContain("基线（精细像素化）");
  expect(html).toContain("候选（小挂件）");
  expect(html).toContain("不是 1:1 模板");
  expect(html).not.toMatch(/data:image|(?:src|href)="https?:/);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(
    "workbench keeps tools and recent work in the first view at " +
      viewport.width,
    async ({ page: p }) => {
      await p.setViewportSize(viewport);
      await p.goto("/");
      const main = p.getByRole("heading", { name: "工作台", exact: true });
      await expect(main).toBeInViewport();
      await expect(p.getByText("一个宇宙。")).toHaveCount(0);
      await expect(p.getByRole("heading", { name: "最近作品" })).toBeInViewport(
        { ratio: 1 },
      );
      const tools = p.getByRole("group", { name: "创作方式" });
      await expect(tools.getByRole("button")).toHaveCount(5);
      for (const name of ["图片转图", "小挂件", "自由绘制", "垫图描绘"]) {
        await expect(btn(tools, name)).toBeInViewport({ ratio: 1 });
        await btn(tools, name).focus();
        await btn(tools, name).press("Enter");
        const dialog = p.getByRole("dialog", { name, exact: true });
        await expect(dialog).toBeVisible();
        await click(dialog, "关闭");
      }
      await btn(tools, "实拍还原").focus();
      await btn(tools, "实拍还原").press("Enter");
      const scanDialog = p.getByRole("dialog", { name: "实拍还原" });
      await expect(scanDialog).toBeVisible();
      await click(scanDialog, "关闭");
      await expect(scanDialog).toHaveCount(0);
      await expect(p.getByRole("navigation", { name: "工作室导航" })).not.toContainText(
        "AI 创作",
      );
      await click(p.getByRole("navigation", { name: "工作室导航" }), "首页");
      await expect(btn(p, "导入作品")).toBeInViewport({ ratio: 1 });
      expect(
        await p.evaluate(() => document.querySelector(".stage5").scrollWidth),
      ).toBeLessThanOrEqual(
        (await p.locator(".stage5").boundingBox()).width + 1,
      );
    },
  );
}

test("empty-state example opens a real editable draft and only saves on confirmation", async ({
  page: p,
}) => {
  await p.goto("/");
  await click(p, "用示例试一试");
  await expect(btn(p, "进入创作台")).toBeEnabled();
  await click(p, "关闭");
  expect((await db(p)).works).toHaveLength(0);
  await click(p, "用示例试一试");
  await click(p, "进入创作台");
  await saved(p);
  const work = (await db(p)).works[0];
  expect(work.name).toBe("星环示例");
  expect(work.grid.some((n) => n >= 0)).toBeTruthy();
  await p.evaluate(() => {
    location.hash = "首页";
  });
  await expect(btn(p, "用示例试一试")).toHaveCount(0);
  await p.reload();
  await click(p, "继续上次作品：星环示例");
  await expect(p).toHaveURL(new RegExp("/" + work.id + "$"));
});

test("workbench sorts saved works by update time and reopens the selected project", async ({
  page: p,
}) => {
  await p.goto("/");
  await expect(p.getByRole("heading", { name: "工作台" })).toBeVisible();
  const id = await p.evaluate(async () => {
    const { readDB, commit, createWork, config } =
      await import("/src/studio/model.ts");
    const current = await readDB();
    const make = (name, time) => ({
      ...createWork(name, config(4), Array(16).fill(-1), "自由绘制"),
      time,
    });
    const old = make("旧稿", 1),
      newest = make("新稿", 3),
      between = make("中间稿", 2);
    await commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [old, newest, between],
    });
    return newest.id;
  });
  await p.reload();
  await expect(p.locator(".benchRecent5 .title5")).toHaveText([
    "新稿",
    "中间稿",
    "旧稿",
  ]);
  await click(p, "继续上次作品：新稿");
  await expect(p).toHaveURL(new RegExp("/" + id + "$"));
});

test("same-material menus remain readable with depth disabled", async ({
  page: p,
}) => {
  await p.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
  await p.goto("/");
  const nav = p.getByRole("navigation", { name: "工作室导航" });
  const selected = nav.getByRole("button", { name: "首页", exact: true });
  const idle = nav.getByRole("button", { name: "创作", exact: true });
  for (const button of [selected, idle]) {
    await expect(button).toHaveCSS("box-shadow", "none");
    await expect(button).toHaveCSS("background-color", "rgb(230, 233, 239)");
  }
  await expect(selected).toHaveAttribute("aria-current", "page");
  await expect(idle).not.toHaveAttribute("aria-current", "page");
  const marker = await selected.evaluate(
    (el) => getComputedStyle(el, "::after").backgroundColor,
  );
  expect(marker).toBe("rgb(34, 92, 204)");
  expect(
    await idle.evaluate((el) => getComputedStyle(el, "::after").content),
  ).toBe("none");
  await idle.focus();
  await expect(idle).toHaveCSS("outline-style", "solid");
  await idle.press("Enter");
  await expect(
    p.getByRole("heading", { name: "新建作品", exact: true }),
  ).toBeVisible();
});

test("the import entry point reopens a douge/1 file as a fresh editable work", async ({ page: p }) => {
  await p.goto("/");
  const paletteId = await p.evaluate(async () => (await import("/src/studio/model.ts")).palette);
  await choose(p, "导入作品", {
    name: "older.douge.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      format: "douge/1", palette: paletteId, name: "旧版作品",
      cfg: {w: 2, h: 2, max: 8, ink: 65, frame: {x: .5, y: .5, zoom: 1}},
      grid: [0, 1, -1, 1], original: [0, 0, -1, 1], done: [0], ready: [0],
      mode: 7, stage: "创作", bw: 29, bh: 29, spec: "MARD · 2.6 mm",
      id: "old-id", keep: true, source: "data:image/png;base64,private-fixture",
    })),
  });
  await expect(p).toHaveURL(/#work\//);
  await saved(p);
  await expect(p.locator(".paint5")).toBeVisible();
  const [work] = (await db(p)).works;
  expect(work.name).toBe("旧版作品");
  expect(work.grid).toEqual([0, 1, -1, 1]);
  expect(work.id).not.toBe("old-id");
  expect(work.source).toBeUndefined();
});

test("browser conversion preserves the white trim and transparent cutout in a real PNG", async ({page:p})=>{
  const canvas=createCanvas(1024,1024), ctx=canvas.getContext("2d");
  ctx.fillStyle="#ffffff";
  ctx.fillRect(0,0,1024,1024);
  ctx.fillStyle="#1c1b1a";
  ctx.fillRect(16*16,16*16,32*16,32*16);
  ctx.fillStyle="#ffffff";
  ctx.fillRect(21*16,21*16,22*16,22*16);
  ctx.clearRect(27*16,27*16,10*16,10*16);
  await p.goto("/");
  await click(p,"图片转图");
  await choose(p,"选择本机图片",{name:"白色挂绳环.png",mimeType:"image/png",buffer:canvas.toBuffer("image/png")});
  await p.getByLabel("去白底",{exact:true}).check();
  await click(p,"进入创作台");
  await saved(p);
  const work=(await db(p)).works[0], at=(x,y)=>work.grid[y*64+x];
  expect(at(31,31)).toBe(-1);
  expect(at(4,4)).toBe(-1);
  expect(at(30,24)).toBe(Object.keys(palette).indexOf("H1"));
  expect(at(30,18)).toBeGreaterThanOrEqual(0);
});

test("pendant size comparison previews measured options without silently changing or saving the chart",async({page:p})=>{
  const canvas=createCanvas(192,192), ctx=canvas.getContext("2d");
  ctx.fillStyle="#ff8260";
  ctx.fillRect(0,0,192,192);
  await p.goto("/");
  await click(p,"小挂件");
  await choose(p,"选择本机图片",{name:"纯色挂件.png",mimeType:"image/png",buffer:canvas.toBuffer("image/png")});
  const region=p.getByRole("region",{name:"尺寸推荐"});
  await expect(p.getByRole("spinbutton",{name:"宽",exact:true})).toHaveValue("24");
  await region.getByRole("button",{name:"比较推荐尺寸",exact:true}).click();
  await expect(region.getByText("推荐平衡 · 16 × 16 格",{exact:true})).toBeVisible({timeout:20000});
  await expect(region.locator("canvas")).toHaveCount(1);
  expect((await db(p)).works).toHaveLength(0);
  await expect(p.getByRole("spinbutton",{name:"宽",exact:true})).toHaveValue("24");
  await region.getByRole("button",{name:"使用 16 × 16",exact:true}).click();
  await expect(p.getByRole("spinbutton",{name:"宽",exact:true})).toHaveValue("16");
  await expect(btn(p,"进入创作台")).toBeDisabled();
  await click(p,"重新生成图纸");
  await expect(btn(p,"进入创作台")).toBeEnabled();
  await click(p,"进入创作台");
  await saved(p);
  expect((await db(p)).works[0].grid).toHaveLength(256);
});

test("single-piece hanger size advice flags genuine gaps without changing the chart", async ({ page: p }) => {
  const canvas = createCanvas(192, 192);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#222222";
  ctx.fillRect(12, 36, 51, 120);
  ctx.fillRect(127, 36, 51, 120);
  await p.goto("/");
  await click(p, "小挂件");
  await choose(p, "选择本机图片", { name: "双片挂件.png", mimeType: "image/png", buffer: canvas.toBuffer("image/png") });
  await p.getByRole("checkbox", { name: "连接短间隙并加固", exact: true }).uncheck();
  const region = p.getByRole("region", { name: "尺寸推荐" });
  const one = region.getByRole("checkbox", { name: "只推荐一体挂件尺寸" });
  await expect(one).not.toBeChecked();
  await click(region, "比较推荐尺寸");
  await expect(region.getByText(/推荐平衡/)).toBeVisible();
  await one.check();
  await expect(region.getByText(/推荐平衡/)).toHaveCount(0);
  await click(region, "比较推荐尺寸");
  await expect(region.getByRole("status")).toContainText("没有保持一体的尺寸");
  await expect(region.getByText(/2 块（需修补）/).first()).toBeVisible();
  await expect(region.getByText(/推荐平衡/)).toHaveCount(0);
  await expect(p.getByRole("spinbutton", { name: "宽", exact: true })).toHaveValue("24");
  expect((await db(p)).works).toHaveLength(0);
});

test("auto-trim fills the frame and edits keep the 5 mm physical size", async ({
  page: p,
}) => {
  const canvas = createCanvas(400, 400);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 400, 400);
  ctx.fillStyle = "#c0392b";
  ctx.fillRect(300, 280, 70, 70);
  await p.goto("/");
  await click(p, "图片转图");
  const dialog = p.getByRole("dialog", { name: "图片转图" });
  const upload = p.waitForEvent("filechooser");
  await dialog.getByRole("button", { name: "选择本机图片", exact: true }).click();
  await (await upload).setFiles({
    name: "wide-margin.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await dialog.locator("summary", { hasText: "取景与线条" }).click();
  const zoom = dialog.getByLabel("放大", { exact: true });
  await expect(zoom).toHaveValue("100");
  await dialog.getByRole("button", { name: "自动裁边满框", exact: true }).click();
  await expect
    .poll(async () => Number(await zoom.inputValue()))
    .toBeGreaterThan(100);
  await click(dialog, "关闭");

  const dataUrl = canvas.toDataURL("image/png");
  await p.evaluate(async (url) => {
    const m = await import("/src/studio/model.ts");
    const current = await m.readDB();
    const work = {
      ...m.createWork(
        "五毫米稿",
        { ...m.config(64), allowed: [0, 1] },
        new Array(64 * 64).fill(-1),
        "图片转图",
      ),
      spec: "MARD · 5 mm",
      keep: true,
      source: url,
    };
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [work],
      stock: { [m.stockKey(work.spec, 0)]: 30 },
    });
  }, dataUrl);
  await p.reload();
  await click(p, "继续上次作品：五毫米稿");
  await saved(p);
  await click(p, "显示");
  await click(p, "重新取景与转图");
  const retake = p.getByRole("dialog", { name: "重新生成方案" });
  await expect(
    retake.getByText(/64 × 64 格.*约 32\.0 × 32\.0 cm/),
  ).toBeVisible({ timeout: 20_000 });
  await expect(retake.getByText(/不足 2 色/)).toBeVisible();
  await click(retake, "清除旧色表限制");
  await click(retake, "另存新作品");
  await saved(p);
  await p.reload();
  const works = (await db(p)).works;
  expect(works).toHaveLength(2);
  expect(works[0].spec).toBe("MARD · 5 mm");
  expect(works[0].cfg.allowed).toBeUndefined();
  expect(works[1].cfg.allowed).toEqual([0, 1]);
});

test("retouch merges close colours with undo and moves a selection inline", async ({
  page: p,
}) => {
  await p.goto("/");
  const ids = await p.evaluate(async () => {
    const r = await import("/src/render/render.ts");
    const m = await import("/src/studio/model.ts");
    const a4 = r.codes.indexOf("A4"),
      a15 = r.codes.indexOf("A15");
    const w = 8,
      h = 8;
    const grid = Array.from({ length: w * h }, (_, i) =>
      i % w < 4 ? a4 : a15,
    );
    const current = await m.readDB();
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [m.createWork("近色整理", m.config(w), grid, "自由绘制")],
    });
    return { a4, a15 };
  });
  await p.reload();
  await click(p, "继续上次作品：近色整理");
  await saved(p);
  await p.getByRole("button", { name: "精修", exact: true }).click();
  const merges = p.getByRole("group", { name: "相近杂色合并建议" });
  await expect(merges).toBeVisible();
  await merges.getByRole("button").first().click();
  await expect
    .poll(async () => {
      const grid = (await db(p)).works[0].grid;
      return new Set(grid.filter((v) => v >= 0)).size;
    })
    .toBe(1);
  await click(p, "撤销");
  await expect
    .poll(async () => {
      const grid = (await db(p)).works[0].grid;
      return new Set(grid.filter((v) => v >= 0)).size;
    })
    .toBe(2);

  await p.getByRole("button", { name: "框选", exact: true }).click();
  const box = await p.locator(".paint5").boundingBox();
  const at = (cx, cy) => ({
    x: box.x + ((cx + 0.5) * box.width) / 8,
    y: box.y + ((cy + 0.5) * box.height) / 8,
  });
  const from = at(0, 0),
    to = at(1, 1);
  await p.mouse.move(from.x, from.y);
  await p.mouse.down();
  await p.mouse.move(to.x, to.y);
  await p.mouse.up();
  await p.getByLabel("水平偏移", { exact: true }).fill("");
  await p.getByLabel("垂直偏移", { exact: true }).fill("");
  await click(p, "移动选区");
  await expect(p.getByRole("status")).toContainText("请输入两个整数");
  await expect(p.getByRole("dialog", { name: "确认选区变换" })).toHaveCount(0);
  await p.getByLabel("水平偏移", { exact: true }).fill("5");
  await p.getByLabel("垂直偏移", { exact: true }).fill("5");
  const before = (await db(p)).works[0].grid;
  await click(p, "移动选区");
  const confirm = p.getByRole("dialog", { name: "确认选区变换" });
  await expect(confirm).toBeVisible();
  await click(confirm, "应用");
  await expect
    .poll(
      async () =>
        JSON.stringify((await db(p)).works[0].grid) !==
        JSON.stringify(before),
    )
    .toBe(true);
  expect(ids.a4).toBeGreaterThanOrEqual(0);
});

test("follow switches focus on another bead colour and blocks edits when locked", async ({
  page: p,
}) => {
  await p.goto("/");
  const ids = await p.evaluate(async () => {
    const r = await import("/src/render/render.ts");
    const m = await import("/src/studio/model.ts");
    const dark = r.codes.indexOf("H7"),
      red = r.codes.indexOf("F15");
    const w = 6,
      h = 6;
    const grid = Array.from({ length: w * h }, (_, i) =>
      i % w < 3 ? dark : i % w === 3 && i < 2 * w ? -1 : red,
    );
    const current = await m.readDB();
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [m.createWork("跟拼切色", m.config(w), grid, "自由绘制")],
    });
    return { dark, red };
  });
  await p.reload();
  await click(p, "继续上次作品：跟拼切色");
  await saved(p);
  await click(p, "跟拼");
  await expect(p.locator(".follow5")).toBeVisible();
  const redCell = p
    .locator(".board5 button")
    .filter({ hasText: "F15" })
    .first();
  await redCell.click();
  await expect.poll(async () => (await db(p)).works[0].focus).toBe(ids.red);
  await click(p, "锁画布");
  const darkCell = p
    .locator(".board5 button")
    .filter({ hasText: "H7" })
    .first();
  await expect(darkCell).toBeDisabled();
  await expect.poll(async () => (await db(p)).works[0].focus).toBe(ids.red);
  expect(ids.dark).toBeGreaterThanOrEqual(0);
});

test("home primary card hover keeps white copy and icon contrast", async ({
  page: p,
}) => {
  await p.goto("/");
  const card = p
    .getByRole("group", { name: "创作方式" })
    .locator("button.benchPrimary5");
  await expect(card).toBeVisible();
  const measure = () =>
    card.evaluate((el) => {
      const parse = (s) => {
        const m = s.match(/rgba?\(([^)]+)\)/);
        const n = m[1].split(/[,\s/]+/).map(Number);
        return { r: n[0], g: n[1], b: n[2], a: n[3] ?? 1 };
      };
      const blend = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
      });
      const lum = (c) => {
        const f = (v) => {
          v /= 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
      };
      const ratio = (a, b) => {
        const l1 = lum(a),
          l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const bg = parse(getComputedStyle(el).backgroundColor);
      const icon = el.querySelector("i");
      const iconBg = blend(parse(getComputedStyle(icon).backgroundColor), bg);
      const titleColor = parse(getComputedStyle(el.querySelector("b")).color);
      const smallColor = parse(
        getComputedStyle(el.querySelector("small")).color,
      );
      const iconColor = parse(getComputedStyle(icon).color);
      const iconSvgColor = parse(
        getComputedStyle(icon.querySelector("svg")).color,
      );
      const arrowColor = parse(
        getComputedStyle(el.querySelector(".benchArrow5")).color,
      );
      return {
        bg,
        title: ratio(titleColor, bg),
        small: ratio(smallColor, bg),
        icon: ratio(iconColor, iconBg),
        iconSvg: ratio(iconSvgColor, iconBg),
        arrow: ratio(arrowColor, bg),
      };
    });
  const rest = await measure();
  for (const key of ["title", "small", "icon", "iconSvg", "arrow"]) {
    expect(rest[key], "rest " + key).toBeGreaterThanOrEqual(4.5);
  }
  await card.hover();
  await expect(card).toHaveCSS("background-color", "rgb(24, 73, 168)");
  const contrast = await measure();
  expect(contrast.bg).not.toEqual({ r: 230, g: 233, b: 239, a: 1 });
  for (const key of ["title", "small", "icon", "iconSvg", "arrow"]) {
    expect(contrast[key], "hover " + key).toBeGreaterThanOrEqual(4.5);
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 710, height: 820 },
  { width: 390, height: 844 },
]) {
  test(
    "sliders stack on their own rows without overflow at " + viewport.width,
    async ({ page: p }) => {
      await p.setViewportSize(viewport);
      const canvas = createCanvas(64, 64);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 64, 64);
      ctx.fillStyle = "#225ccc";
      ctx.fillRect(12, 12, 40, 40);
      const buffer = canvas.toBuffer("image/png");
      await p.goto("/");
      await click(p, "图片转图");
      await choose(p, "选择本机图片", {
        name: "slider-layout.png",
        mimeType: "image/png",
        buffer,
      });
      await p.getByLabel("去白底", { exact: true }).check();
      const dialog = p.getByRole("dialog", { name: "图片转图" });
      await dialog
        .locator("summary", { hasText: "像素对齐与细节精控" })
        .click();
      await dialog.locator("summary", { hasText: "取景与线条" }).click();
      for (const name of [
        "颜色上限",
        "背景容差",
        "最少单色豆数",
        "渐变抖动",
        "放大",
        "水平",
        "垂直",
        "旋转",
        "线条保护",
      ]) {
        await expect(dialog.getByLabel(name, { exact: true })).toHaveCount(1);
      }
      await expect(
        dialog.getByRole("slider", { name: "颜色上限" }),
      ).toHaveCount(1);
      const dialogLayout = await dialog.evaluate((el) => {
        const ranges = [...el.querySelectorAll(".range5")].filter(
          (r) => r.getClientRects().length,
        );
        const rows = ranges.map((r) => {
          const span = r.querySelector("span");
          const b = r.querySelector("b");
          const input = r.querySelector('input[type="range"]');
          const sr = span.getBoundingClientRect(),
            br = b.getBoundingClientRect(),
            ir = input.getBoundingClientRect();
          return {
            label: input.getAttribute("aria-label"),
            gap: br.left - sr.right,
            inputTop: ir.top,
            labelBottom: Math.max(sr.bottom, br.bottom),
          };
        });
        const stacks = [...el.querySelectorAll("details > .stack5")].map(
          (stack) => {
            const rects = [...stack.children].map((c) =>
              c.getBoundingClientRect(),
            );
            return rects.every(
              (r, i) => i === 0 || rects[i - 1].bottom <= r.top + 1,
            );
          },
        );
        return {
          rows,
          stacks,
          sheet: el.scrollWidth <= el.clientWidth + 1,
          doc:
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth + 1,
        };
      });
      expect(dialogLayout.rows.length).toBeGreaterThanOrEqual(9);
      for (const row of dialogLayout.rows) {
        expect(row.gap, row.label).toBeGreaterThanOrEqual(4);
        expect(row.inputTop, row.label).toBeGreaterThanOrEqual(
          row.labelBottom - 2,
        );
      }
      expect(dialogLayout.stacks).toEqual([true, true]);
      expect(dialogLayout.sheet).toBe(true);
      expect(dialogLayout.doc).toBe(true);
      await click(dialog, "关闭");

      await p.getByRole("button", { name: /垫图描绘/ }).click();
      await choose(p, "选择本机图片", {
        name: "slider-layout.png",
        mimeType: "image/png",
        buffer,
      });
      await click(p, "进入创作台");
      await saved(p);
      if (!(await p.locator(".inspector5").count())) {
        await click(p, "切换侧栏");
      }
      const inspector = p.locator(".inspector5");
      await expect(inspector).toBeVisible();
      const refTab = inspector.getByRole("button", {
        name: "垫图",
        exact: true,
      });
      if ((await refTab.getAttribute("aria-pressed")) !== "true") {
        await refTab.click();
      }
      for (const name of ["底图不透明度", "豆稿不透明度", "缩放", "旋转"]) {
        await expect(inspector.getByLabel(name, { exact: true })).toHaveCount(1);
      }
      const inspectorLayout = await inspector.evaluate((el) => {
        const rows = [...el.querySelectorAll(".range5")]
          .filter((r) => r.getClientRects().length)
          .map((r) => {
            const span = r.querySelector("span");
            const b = r.querySelector("b");
            const input = r.querySelector('input[type="range"]');
            const sr = span.getBoundingClientRect(),
              br = b.getBoundingClientRect(),
              ir = input.getBoundingClientRect(),
              rr = r.getBoundingClientRect();
            return {
              label: input.getAttribute("aria-label"),
              gap: br.left - sr.right,
              inputTop: ir.top,
              labelBottom: Math.max(sr.bottom, br.bottom),
              top: rr.top,
              bottom: rr.bottom,
            };
          });
        return {
          rows,
          ordered: rows.every(
            (r, i) => i === 0 || rows[i - 1].bottom <= r.top + 1,
          ),
          panel: el.scrollWidth <= el.clientWidth + 1,
          doc:
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth + 1,
        };
      });
      expect(inspectorLayout.rows).toHaveLength(4);
      for (const row of inspectorLayout.rows) {
        expect(row.gap, row.label).toBeGreaterThanOrEqual(4);
        expect(row.inputTop, row.label).toBeGreaterThanOrEqual(
          row.labelBottom - 2,
        );
      }
      expect(inspectorLayout.ordered).toBe(true);
      expect(inspectorLayout.panel).toBe(true);
      expect(inspectorLayout.doc).toBe(true);
    },
  );
}

test("export dialog switches board sizes inline and the lab has no dead link", async ({
  page: p,
}) => {
  await p.goto("/");
  await p.evaluate(async () => {
    const r = await import("/src/render/render.ts");
    const m = await import("/src/studio/model.ts");
    const grid = new Array(64 * 64).fill(-1);
    grid[0] = r.codes.indexOf("H7");
    const current = await m.readDB();
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      works: [m.createWork("大板导出", m.config(64), grid, "自由绘制")],
    });
  });
  await p.reload();
  await click(p, "继续上次作品：大板导出");
  await saved(p);
  await click(p, "导出");
  const dialog = p.getByRole("dialog", { name: "导出作品" });
  await expect(dialog.getByText(/9 页/)).toBeVisible();
  await expect(
    dialog.getByRole("checkbox", { name: /显示邻板拼接校准边/ }),
  ).toBeVisible();
  await click(dialog, "整图单页");
  await expect(dialog.getByText(/1 页/)).toBeVisible();
  await click(dialog, "52×52");
  await expect(dialog.getByText(/4 页/)).toBeVisible();
  await click(dialog, "关闭");
  await click(p, "返回作品库");
  await p.getByRole("button", { name: "数据实验室", exact: true }).click();
  await expect(p.getByRole("heading", { name: "数据实验室" })).toBeVisible();
  await expect(p.locator('a[href="/?lab=1"]')).toHaveCount(0);
  await expect(p.getByText("算法对照与批量测试")).toHaveCount(0);
});

test("workbench ux: config hints, manual regeneration and live frame preview", async ({
  page: p,
}) => {
  const canvas = createCanvas(128, 128);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 128, 128);
  ctx.fillStyle = "#c0392b";
  ctx.fillRect(86, 78, 24, 24);
  await p.goto("/");
  await click(p, "图片转图");
  const dialog = p.getByRole("dialog", { name: "图片转图" });
  await p.evaluate(() => {
    window.__workerPosts = 0;
    const orig = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (...args) {
      window.__workerPosts++;
      return orig.apply(this, args);
    };
  });
  await choose(p, "选择本机图片", {
    name: "hint-sample.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  const enter = btn(dialog, "进入创作台");
  await expect(enter).toBeEnabled({ timeout: 20000 });
  await expect(
    dialog.getByText(
      "限制整幅图纸最多用到的豆色种类；色越少越好备豆，人像建议 16–32 色、简笔卡通 8–16 色。",
    ),
  ).toBeVisible();
  await expect(dialog.getByLabel("去白底", { exact: true })).toBeVisible();
  await dialog.locator("summary", { hasText: "像素对齐与细节精控" }).click();
  await expect(dialog.getByText(/实拍白纸发灰/)).toBeVisible();
  await expect(dialog.getByText(/自动把全图仅出现几颗/)).toBeVisible();
  await dialog.locator("summary", { hasText: "取景与线条" }).click();
  await expect(dialog.getByText(/防止缩成小格数后/)).toBeVisible();

  const postsInitial = await p.evaluate(() => window.__workerPosts);
  await dialog.getByRole("button", { name: "48²", exact: true }).click();
  await expect(enter).toBeDisabled();
  const regenerate = btn(dialog, "重新生成图纸");
  await expect(regenerate).toBeEnabled();
  await expect(
    dialog.getByText("参数已改 · 待重新生成", { exact: true }),
  ).toBeVisible();
  await expect(dialog.locator(".sample5 canvas").first()).toBeVisible();
  expect(await p.evaluate(() => window.__workerPosts)).toBe(postsInitial);
  await click(dialog, "自动裁边满框");
  await expect
    .poll(async () =>
      Number(await dialog.getByLabel("放大", { exact: true }).inputValue()),
    )
    .toBeGreaterThan(100);
  await expect(dialog.getByLabel("实时取景预览")).toBeVisible();
  expect(await p.evaluate(() => window.__workerPosts)).toBe(postsInitial);
  await regenerate.click();
  await expect
    .poll(async () => p.evaluate(() => window.__workerPosts))
    .toBeGreaterThan(postsInitial);
  await expect(enter).toBeEnabled({ timeout: 20000 });
  await expect(regenerate).toBeDisabled();
  await enter.click();
  await saved(p);
  expect((await db(p)).works[0].grid).toHaveLength(48 * 48);

  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  await click(p, "图片转图");
  const narrow = p.getByRole("dialog", { name: "图片转图" });
  await choose(p, "选择本机图片", {
    name: "narrow-sample.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await expect(btn(narrow, "进入创作台")).toBeEnabled({ timeout: 20000 });
  await narrow.locator("summary", { hasText: "像素对齐与细节精控" }).click();
  await narrow.locator("summary", { hasText: "取景与线条" }).click();
  await expect(narrow.getByText(/限制整幅图纸最多用到的豆色种类/)).toBeVisible();
  await click(narrow, "自动裁边满框");
  await expect(narrow.locator(".uxDirtyBadge5")).toBeVisible();
  await expect(narrow.locator(".uxFrameToggle5")).toBeVisible();
  const sampleBox = await narrow.locator(".sample5").boundingBox();
  const badgeBox = await narrow.locator(".uxDirtyBadge5").boundingBox();
  const toggleBox = await narrow.locator(".uxFrameToggle5").boundingBox();
  const closeBox = await btn(narrow, "关闭").boundingBox();
  const within = (a, b) =>
    a.x >= b.x - 1 &&
    a.y >= b.y - 1 &&
    a.x + a.width <= b.x + b.width + 1 &&
    a.y + a.height <= b.y + b.height + 1;
  const disjoint = (a, b) =>
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y;
  expect(within(badgeBox, sampleBox)).toBe(true);
  expect(within(toggleBox, sampleBox)).toBe(true);
  expect(disjoint(badgeBox, closeBox)).toBe(true);
  expect(disjoint(toggleBox, closeBox)).toBe(true);
  expect(
    await narrow.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(
    await p.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
  await click(narrow, "关闭");

  await p.setViewportSize({ width: 1024, height: 768 });
  await p.goto("/");
  await click(p, "小挂件");
  const pendant = p.getByRole("dialog", { name: "小挂件" });
  const width = pendant.getByRole("spinbutton", { name: "宽", exact: true });
  await width.fill("40");
  await width.press("Enter");
  await expect(btn(pendant, "重新生成图纸")).toBeDisabled();
  await expect(btn(pendant, "进入创作台")).toBeDisabled();
  await expect(
    pendant.getByText("小挂件宽高需在 16–36 格之间，请调整尺寸后再生成图纸"),
  ).toBeVisible();
  await choose(p, "选择本机图片", {
    name: "pendant-sample.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await width.fill("24");
  await width.press("Enter");
  await expect(btn(pendant, "进入创作台")).toBeEnabled({ timeout: 20000 });
});

test("workbench ux: toggling pendant mode before regenerating keeps the previous preview and comparison list", async ({
  page: p,
}) => {
  const canvas = createCanvas(192, 192);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ff8260";
  ctx.fillRect(0, 0, 192, 192);
  await p.goto("/");
  await click(p, "图片转图");
  const dialog = p.getByRole("dialog", { name: "图片转图" });
  await choose(p, "选择本机图片", {
    name: "纯色转图.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await expect(btn(dialog, "进入创作台")).toBeEnabled({ timeout: 20000 });
  await dialog
    .getByLabel("小挂件 · 16–36 格", { exact: true })
    .check();
  await expect(
    dialog.getByText("参数已改 · 待重新生成", { exact: true }),
  ).toBeVisible();
  await expect(dialog.locator(".sample5 canvas").first()).toBeVisible();
  const compare = dialog.locator("details", { hasText: "比较其他方案" });
  await compare.locator("summary").click();
  const options = compare.locator(".flow5 button");
  await expect(options).toHaveCount(3);
  await expect(options.first().locator("canvas")).toBeVisible();
  await expect(btn(dialog, "进入创作台")).toBeDisabled();
});

test("workbench ux: canvas rulers track hover, zoom and can be hidden without shifting paint cells", async ({
  page: p,
}) => {
  await p.goto("/");
  await click(p, "自由绘制");
  const dialog = p.getByRole("dialog", { name: "自由绘制" });
  await dialog.getByRole("button", { name: "96²", exact: true }).click();
  await click(dialog, "进入创作台");
  await saved(p);
  await expect(p.getByLabel("列坐标标尺")).toBeVisible();
  await expect(p.getByLabel("行坐标标尺")).toBeVisible();
  await at(p, 0, 0);
  await saved(p);
  expect((await db(p)).works[0].grid[0]).toBeGreaterThanOrEqual(0);
  await expect(p.locator(".uxCoord5")).toContainText("行 1 · 列 1");
  for (let i = 0; i < 5; i++)
    await p.getByRole("button", { name: "放大", exact: true }).click();
  await expect(p.getByLabel("列坐标标尺")).toBeVisible();
  await click(p, "显示");
  const rulerToggle = p.getByLabel("显示坐标标尺", { exact: true });
  await expect(rulerToggle).toBeChecked();
  await rulerToggle.uncheck();
  await expect(p.getByLabel("列坐标标尺")).toHaveCount(0);
  await rulerToggle.check();
  await expect(p.getByLabel("列坐标标尺")).toBeVisible();
  await click(p, "原稿");
  const before = (await db(p)).works[0].grid.slice();
  await at(p, 0.5, 0.5);
  await p.waitForTimeout(100);
  expect((await db(p)).works[0].grid).toEqual(before);
});

test("workbench ux: perspective warp aligns a skewed reference and keeps raw pixels in memory only", async ({
  page: p,
}) => {
  const canvas = createCanvas(200, 200);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 200, 200);
  ctx.fillStyle = "#e04b3a";
  ctx.beginPath();
  ctx.moveTo(20, 20);
  ctx.lineTo(180, 20);
  ctx.lineTo(150, 180);
  ctx.lineTo(50, 180);
  ctx.closePath();
  ctx.fill();
  await p.goto("/");
  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const cur = await m.readDB();
    const work = m.createWork(
      "透视垫图",
      m.config(16, 24),
      new Array(16 * 24).fill(-1),
      "自由绘制",
    );
    work.keep = false;
    await m.commit(cur.rev, {
      ...cur,
      rev: cur.rev + 1,
      works: [work],
    });
  });
  await p.reload();
  await click(p, "继续上次作品：透视垫图");
  await saved(p);
  await click(p, "垫图");
  await choose(p, "关联垫图", {
    name: "skew.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await click(p, "四角透视拉正");
  const dialog = p.getByRole("dialog", { name: "四角透视拉正" });
  const warpCanvas = dialog.getByLabel("四角透视拉正画布");
  await expect(warpCanvas).toBeVisible();
  const box = await warpCanvas.boundingBox();
  await p.mouse.move(box.x + box.width * 0.96, box.y + box.height * 0.96);
  await p.mouse.down();
  await p.mouse.move(box.x + box.width * 0.86, box.y + box.height * 0.86, {
    steps: 4,
  });
  await expect(dialog.getByLabel("6 倍放大镜")).toBeVisible();
  await expect(dialog.locator(".uxWarpLoupeTL5")).toHaveCount(1);
  await p.mouse.up();
  await expect(dialog.getByLabel("6 倍放大镜")).toHaveCount(0);
  await click(dialog, "确认拉正");
  await expect(dialog).toHaveCount(0, { timeout: 20000 });
  await saved(p);
  await expect(btn(p, "还原未拉正原图")).toBeVisible();
  const warpedDims = await p.evaluate(async () => {
    const img = document.querySelector(".paint5 img");
    await img.decode().catch(() => {});
    return { w: img.naturalWidth, h: img.naturalHeight };
  });
  expect(warpedDims.w / warpedDims.h).toBeCloseTo(16 / 24, 2);
  expect((await db(p)).works[0].layer).toMatchObject({
    x: 0,
    y: 0,
    scale: 1,
    angle: 0,
    visible: true,
    locked: true,
  });

  await click(p, "四角透视拉正");
  const reopened = p.getByRole("dialog", { name: "四角透视拉正" });
  const rawCanvas = reopened.getByLabel("四角透视拉正画布");
  await expect(rawCanvas).toBeVisible();
  const rawDims = await rawCanvas.evaluate((el) => ({
    w: el.width,
    h: el.height,
  }));
  expect(rawDims.w).toBe(rawDims.h);
  await click(reopened, "关闭");
  await click(p, "还原未拉正原图");
  await expect(btn(p, "还原未拉正原图")).toHaveCount(0);
  const restoredDims = await p.evaluate(async () => {
    const img = document.querySelector(".paint5 img");
    await img.decode().catch(() => {});
    return { w: img.naturalWidth, h: img.naturalHeight };
  });
  expect(restoredDims.w).toBe(restoredDims.h);

  const stored = await p.evaluate(async () => ({
    db: await (await import("/src/studio/model.ts")).readDB(),
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(JSON.stringify(stored)).not.toContain("data:image/");
  await click(p, "导出");
  const output = p.getByRole("dialog", { name: "导出作品" });
  const exported = JSON.parse(
    (await data(p, "完整作品文件")).toString(),
  );
  expect(JSON.stringify(exported)).not.toContain("data:image/");
  await click(output, "关闭");

  await click(p, "四角透视拉正");
  const invalid = p.getByRole("dialog", { name: "四角透视拉正" });
  const invalidCanvas = invalid.getByLabel("四角透视拉正画布");
  await expect(invalidCanvas).toBeVisible();
  const ib = await invalidCanvas.boundingBox();
  await p.mouse.move(ib.x + ib.width * 0.04, ib.y + ib.height * 0.04);
  await p.mouse.down();
  await p.mouse.move(ib.x + ib.width * 0.9, ib.y + ib.height * 0.9, {
    steps: 4,
  });
  await p.mouse.up();
  await expect(
    invalid.getByText(
      "四个角点顺序有误或发生交叉，请按左上、右上、右下、左下展开为凸四边形",
    ),
  ).toBeVisible();
  await expect(btn(invalid, "确认拉正")).toBeDisabled();
  await click(invalid, "关闭");
});

test("workbench ux: export overview, pagination, plain-language actions and empty guard", async ({
  page: p,
}) => {
  await p.goto("/");
  await p.evaluate(async () => {
    const r = await import("/src/render/render.ts");
    const m = await import("/src/studio/model.ts");
    const grid = new Array(96 * 96).fill(-1);
    const id = r.codes.indexOf("H7");
    for (let y = 0; y < 96; y++)
      for (let x = 0; x < 96; x++) if ((x + y) % 7 === 0) grid[y * 96 + x] = id;
    const cur = await m.readDB();
    await m.commit(cur.rev, {
      ...cur,
      rev: cur.rev + 1,
      works: [m.createWork("导出总览", m.config(96), grid, "自由绘制")],
    });
  });
  await p.reload();
  await click(p, "继续上次作品：导出总览");
  await saved(p);
  await click(p, "导出");
  const dialog = p.getByRole("dialog", { name: "导出作品" });
  await expect(
    dialog.getByRole("group", { name: "导出预览模式" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "全图分板总览", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByLabel("全图分板总览预览")).toBeVisible();
  await click(dialog, "52×52");
  await expect(dialog.getByText(/共 4 页/)).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: "完整全图导出（不切分）" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: "分板施工图纸（共 4 页）" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: "材料与工程备份" }),
  ).toBeVisible();
  await expect(
    dialog.getByText("保存整幅完整施工图（含网格、色号与色卡统计）"),
  ).toBeVisible();
  const contrastOf = () =>
    btn(dialog, "色号图纸 PNG").evaluate((button) => {
      const small = button.querySelector("small");
      const parse = (s) => {
        const m = s.match(/rgba?\(([^)]+)\)/);
        if (!m) throw Error("无法解析颜色：" + s);
        const v = m[1]
          .split(/[,\s/]+/)
          .filter(Boolean)
          .map(Number);
        return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 };
      };
      const over = (fg, bg) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1,
      });
      const lum = ({ r, g, b }) => {
        const ch = (v) => {
          v /= 255;
          return v <= 0.03928
            ? v / 12.92
            : Math.pow((v + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const rawBg = parse(getComputedStyle(button).backgroundColor);
      const bg = over(rawBg, { r: 255, g: 255, b: 255, a: 1 });
      const fg = over(parse(getComputedStyle(small).color), bg);
      const l1 = lum(fg),
        l2 = lum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    });
  expect(await contrastOf()).toBeGreaterThanOrEqual(4.5);
  await btn(dialog, "色号图纸 PNG").hover();
  await expect.poll(contrastOf).toBeGreaterThanOrEqual(4.5);
  const overview = await dialog
    .getByLabel("全图分板总览预览")
    .boundingBox();
  await p.mouse.click(
    overview.x + overview.width * 0.8,
    overview.y + overview.height * 0.8,
  );
  await click(dialog, "单板分页预览");
  await expect(
    dialog.getByText(/正在预览：第 4 \/ 4 板/),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "P4", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await click(dialog, "P2");
  await expect(
    dialog.getByText(/正在预览：第 2 \/ 4 板/),
  ).toBeVisible();
  const single = p.waitForEvent("download");
  await click(dialog, "单板 PNG");
  expect((await single).suggestedFilename()).toContain("-板2.png");
  await p.setViewportSize({ width: 390, height: 844 });
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await click(dialog, "关闭");

  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const cur = await m.readDB();
    await m.commit(cur.rev, {
      ...cur,
      rev: cur.rev + 1,
      works: [
        m.createWork("空白导出", m.config(12), new Array(144).fill(-1), "自由绘制"),
      ],
    });
  });
  await p.goto("/");
  await click(p, "继续上次作品：空白导出");
  await saved(p);
  await click(p, "导出");
  const blank = p.getByRole("dialog", { name: "导出作品" });
  await expect(btn(blank, "成品 PNG")).toBeDisabled();
  await expect(btn(blank, "色号图纸 PNG")).toBeDisabled();
  await expect(btn(blank, "打印 / 存为 PDF")).toBeDisabled();
  await expect(btn(blank, "材料清单")).toBeDisabled();
  await expect(btn(blank, "完整作品文件")).toBeEnabled();
  await click(blank, "关闭");

  await p.evaluate(async () => {
    const r = await import("/src/render/render.ts");
    const m = await import("/src/studio/model.ts");
    const grid = new Array(96 * 96).fill(-1);
    grid[0] = r.codes.indexOf("H7");
    const cur = await m.readDB();
    const work = m.createWork("超多分板", m.config(96), grid, "自由绘制");
    work.bw = 8;
    work.bh = 8;
    await m.commit(cur.rev, {
      ...cur,
      rev: cur.rev + 1,
      works: [work],
    });
  });
  await p.goto("/");
  await click(p, "继续上次作品：超多分板");
  await saved(p);
  await click(p, "导出");
  const many = p.getByRole("dialog", { name: "导出作品" });
  await expect(many.getByText(/共 144 页/)).toBeVisible();
  await expect(many.getByLabel("全图分板总览预览")).toBeVisible();
  const alertText = new Promise((resolve) =>
    p.once("dialog", async (d) => {
      resolve(d.message());
      await d.accept();
    }),
  );
  await click(many, "打印 / 存为 PDF");
  expect(await alertText).toContain("超过 100 页");
});

for (const [action, change] of [
  ["自动裁边满框", "目标字段"],
  ["识别像素画格数", "目标字段"],
  ["自动裁边满框", "颜色上限"],
  ["识别像素画格数", "颜色上限"],
]) {
  test(action + "等待解码期间保留最新" + change, async ({ page: p }) => {
    const canvas = createCanvas(256, 256);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 256; i++) {
      const x = i % 16, y = Math.floor(i / 16);
      ctx.fillStyle = (x + y) % 2 ? "black" : "red";
      if (x >= 2 && x < 14 && y >= 2 && y < 14) ctx.fillRect(x * 16, y * 16, 16, 16);
    }
    await p.goto("/");
    await click(p, "图片转图");
    await choose(p, "选择本机图片", {
      name: "grid.png", mimeType: "image/png", buffer: canvas.toBuffer("image/png"),
    });
    const dialog = p.getByRole("dialog", { name: "图片转图" });
    await expect(btn(dialog, "进入创作台")).toBeEnabled({ timeout: 20000 });
    const crop = action === "自动裁边满框";
    await dialog.locator("summary", { hasText: crop ? "取景与线条" : "像素对齐与细节精控" }).click();
    await p.evaluate(() => {
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = async function () {
        HTMLImageElement.prototype.decode = decode;
        await decode.call(this);
        await new Promise(resolve => { window.finishDecode = resolve; });
      };
    });
    await click(dialog, action);
    await p.waitForFunction(() => !!window.finishDecode);
    await dialog.getByLabel("颜色上限", { exact: true }).fill("13");
    if (change === "目标字段") {
      if (crop) await dialog.getByLabel("放大", { exact: true }).fill("180");
      else await dialog.getByLabel("小挂件 · 16–36 格").check();
    }
    await p.evaluate(async () => {
      window.finishDecode();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(dialog.getByLabel("颜色上限", { exact: true })).toHaveValue("13");
    if (change === "颜色上限") {
      if (crop) await expect(dialog.getByLabel("放大", { exact: true })).not.toHaveValue("100");
      else await expect(dialog.getByLabel("宽", { exact: true })).not.toHaveValue("64");
    } else if (crop) await expect(dialog.getByLabel("放大", { exact: true })).toHaveValue("180");
    else {
      await expect(dialog.getByLabel("小挂件 · 16–36 格")).toBeChecked();
      await expect(btn(dialog, "24²")).toHaveAttribute("aria-pressed", "true");
    }
  });
}
