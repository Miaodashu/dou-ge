// Mode B: controlled Img2Img restyle + the Doubao/Jimeng prompt kit.
//
// These specs defend the chain the product promises: a photo is compressed
// locally (EXIF stripped, <=1024px), the chosen card's prompt + dialect is sent
// in the right shape for the connected vendor, the returned redraw is fed into
// the same local auto-trim / four-plan CraftScore pipeline as the free wash,
// and nothing private ever reaches persistent storage.
import { test, expect } from "@playwright/test";
import { createCanvas } from "@napi-rs/canvas";
import { readFileSync } from "node:fs";
import { browserOptions, origin } from "./e2e-support.mjs";

test.use(browserOptions);

const button = (p, name) => p.getByRole("button", { name, exact: true });

function drawSubject(g, w, h) {
  g.fillStyle = "#e8e4dc";
  g.fillRect(0, 0, w, h);
  const cx = w / 2,
    cy = h / 2;
  g.fillStyle = "#2f6f9f";
  g.beginPath();
  g.ellipse(cx, cy - 6, w * 0.2, h * 0.23, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#f0c14b";
  g.beginPath();
  g.ellipse(cx, cy + 40, w * 0.11, h * 0.08, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#241c33";
  for (const dx of [-26, 26]) {
    g.beginPath();
    g.ellipse(cx + dx, cy - 36, 8, 11, 0, 0, Math.PI * 2);
    g.fill();
  }
}

function subjectPhoto(w = 320, h = 320, name = "private-pet-photo.png") {
  const c = createCanvas(w, h);
  drawSubject(c.getContext("2d"), w, h);
  return { name, buffer: c.toBuffer("image/png") };
}

function exifJpegPhoto(w = 320, h = 320, name = "private-pet-photo.jpg") {
  const c = createCanvas(w, h);
  drawSubject(c.getContext("2d"), w, h);
  const jpeg = c.toBuffer("image/jpeg", 85);
  const payload = Buffer.from("Exif\0\0GPS-EXIF-SECRET-MARKER", "latin1");
  const app1 = Buffer.alloc(4);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  return {
    name,
    mimeType: "image/jpeg",
    buffer: Buffer.concat([
      jpeg.subarray(0, 2),
      app1,
      payload,
      jpeg.subarray(2),
    ]),
  };
}

function mockRedraw(mime = "image/png") {
  const c = createCanvas(256, 256);
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 256, 256);
  // Deliberately inset: the pipeline must auto-trim this white margin.
  g.fillStyle = "#23202b";
  g.beginPath();
  g.ellipse(128, 128, 60, 58, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#e88b4f";
  g.beginPath();
  g.ellipse(128, 130, 52, 50, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#ffe0a1";
  g.beginPath();
  g.ellipse(128, 150, 28, 18, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#23202b";
  g.beginPath();
  g.ellipse(108, 120, 7, 9, 0, 0, Math.PI * 2);
  g.fill();
  g.beginPath();
  g.ellipse(148, 120, 7, 9, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#d94b4b";
  g.fillRect(92, 182, 72, 12);
  const format =
    mime === "image/jpeg"
      ? "jpeg"
      : mime === "image/webp"
        ? "webp"
        : "png";
  const buf = c.toBuffer("image/" + format);
  return `data:${mime};base64,${buf.toString("base64")}`;
}

function blankRedraw() {
  const c = createCanvas(128, 128);
  return c.toDataURL("image/png");
}

// A 4200x3200 JPEG with a plaintext APP1 EXIF marker: larger than the gateway's
// 4096px pixel-bomb limit and carrying metadata that must never leave the
// browser after the local re-encode. Five well-separated solid dark blocks on a
// plain white background downsample to 5 disconnected components at 24x24, which
// deterministically scores below 86 so the low-score wash handoff triggers.
function bigExifNoiseJpeg() {
  const w = 4200,
    h = 3200;
  const c = createCanvas(w, h);
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#2a2030";
  const block = 360;
  for (const x of [200, 1000, 1800, 2600, 3400]) {
    g.fillRect(x, 1420, block, block);
  }
  const jpeg = c.toBuffer("image/jpeg", 80);
  const payload = Buffer.from("Exif\0\0GPS-EXIF-SECRET-MARKER", "latin1");
  const app1 = Buffer.alloc(4);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([
    jpeg.subarray(0, 2),
    app1,
    payload,
    jpeg.subarray(2),
  ]);
}

function noisePhoto() {
  const c = createCanvas(96, 96);
  const g = c.getContext("2d");
  const colors = [
    "#d94b4b",
    "#2f6f9f",
    "#f0c14b",
    "#2a2030",
    "#7adb9a",
    "#b06ad9",
    "#ef9a56",
    "#4c7bd9",
  ];
  let seed = 7;
  for (let y = 0; y < 96; y += 4) {
    for (let x = 0; x < 96; x += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      g.fillStyle = colors[seed % colors.length];
      g.fillRect(x, y, 4, 4);
    }
  }
  return { name: "noisy.png", buffer: c.toBuffer("image/png") };
}

async function mockStudio(p, state) {
  p.on("dialog", (d) => (state.onDialog ? state.onDialog(d) : d.accept()));
  state.calls = 0;
  state.generations = 0;
  state.bodies = [];
  await p.route("**/api/studio/*", async (r) => {
    state.calls++;
    const name = r.request().url().split("/").at(-1);
    if (name === "options")
      return r.fulfill({ json: { services: ["OpenAI"] } });
    if (name === "test")
      return r.fulfill({
        json: {
          token: "mock-restyle-token",
          capabilities: state.capabilities ?? {
            referenceImage: true,
            transparentBg: false,
            negativePrompt: false,
          },
        },
      });
    if (name === "generate") {
      state.generations++;
      const body = r.request().postDataJSON();
      state.bodies.push(body);
      if (state.generate) return state.generate(r, body);
      return r.fulfill({
        json: { image: state.image ?? mockRedraw("image/png") },
      });
    }
    return r.fulfill({ json: { services: [] } });
  });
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
}

async function connect(p, key = "mock-restyle-secret") {
  await button(p, "配置服务").click();
  await p.getByLabel("API Key").fill(key);
  await button(p, "测试连接").click();
  await expect(
    p.getByText("已连接，本次会话有效期 30 分钟"),
  ).toBeVisible();
  await p
    .getByRole("dialog", { name: "AI 服务设置" })
    .getByRole("button", { name: "关闭", exact: true })
    .click();
}

async function openRestyle(p) {
  await button(p, "照片萌化重构").click();
  await expect(p.getByRole("region", { name: "照片萌化重构" })).toBeVisible();
}

async function uploadPhoto(p, { name, buffer, mimeType }, { expectEnabled = true } = {}) {
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机照片开始重构").click();
  await (
    await upload
  ).setFiles({ name, mimeType: mimeType ?? "image/png", buffer });
  await expect(p.getByText(name)).toBeVisible();
  if (expectEnabled) await expect(button(p, "开始萌化重构")).toBeEnabled();
}

const resultGroup = (p) => p.getByRole("group", { name: "萌化落格方案" });

test("split_negative vendor receives native negativePrompt and card strength", async ({
  page: p,
}) => {
  const state = { capabilities: { referenceImage: true, transparentBg: false, negativePrompt: true } };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("10");
  await uploadPhoto(p, subjectPhoto());
  await p.getByLabel("保留特征备注", { exact: true }).fill("保留红项圈和左耳白斑");
  await button(p, "开始萌化重构").click();

  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  const [body] = state.bodies;
  expect(body.prompt).toContain("24 列 × 24 行");
  expect(body.prompt).toContain("正视角");
  expect(body.prompt).toContain("保留红项圈和左耳白斑");
  expect(body.prompt).not.toContain("避免出现：");
  expect(typeof body.negativePrompt).toBe("string");
  expect(body.negativePrompt.length).toBeLessThanOrEqual(600);
  expect(body.negativePrompt.length).toBeGreaterThan(0);
  expect(body.strength).toBe(0.68);
  expect(body.confirm).toBe(true);
  expect(body.image).toMatch(/^data:image\/png;base64,/);

  // Picking another card seeds the recommended colour cap.
  await p.getByRole("button", { name: /Q 版半身头像/ }).click();
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("12");
  await p.getByRole("button", { name: /糊图修线去杂/ }).click();
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("14");
  expect(state.generations).toBe(1);
});

test("affirmative vendor gets folded negatives, 2200-char budget and no blank keep clause", async ({
  page: p,
}) => {
  const state = { capabilities: { referenceImage: true, transparentBg: false, negativePrompt: false } };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await p.getByRole("button", { name: /Q 版半身头像/ }).click();
  await button(p, "开始萌化重构").click();

  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  const [body] = state.bodies;
  expect(body.negativePrompt).toBeUndefined();
  expect(body.prompt).toContain("避免出现：");
  expect(body.prompt.length).toBeLessThanOrEqual(2200);
  expect(body.strength).toBe(0.6);
  expect(body.prompt).not.toContain("必须保留这些特征：。");
});

test("text-only model is blocked before sending a doomed request", async ({
  page: p,
}) => {
  const state = { capabilities: { referenceImage: false, transparentBg: false, negativePrompt: false } };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto(), { expectEnabled: false });
  await expect(p.getByRole("alert")).toContainText(
    "当前模型不支持参考图改绘",
  );
  await expect(button(p, "开始萌化重构")).toBeDisabled();
  expect(state.generations).toBe(0);
});

test("oversized photo is bounded locally and a JPEG model response still lands", async ({
  page: p,
}) => {
  const state = { image: mockRedraw("image/jpeg") };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  const big = subjectPhoto(4200, 3200, "huge-camera-photo.png");
  await uploadPhoto(p, big);
  await button(p, "开始萌化重构").click();

  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  const sent = state.bodies[0].image;
  expect(sent).toMatch(/^data:image\/png;base64,/);
  const [w, h] = await p.evaluate(async (src) => {
    const im = new Image();
    im.src = src;
    await im.decode();
    return [im.naturalWidth, im.naturalHeight];
  }, sent);
  expect(Math.max(w, h)).toBeLessThanOrEqual(1024);
  expect(Math.max(w, h)).toBeGreaterThan(64);
  await expect(p.getByRole("img", { name: "重构后豆稿" })).toBeVisible();
});

test("before/after views, CraftScore, plan switch and resize stay local", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();

  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  await expect(resultGroup(p).getByRole("button")).toHaveCount(4);

  const health = p.getByRole("region", { name: "可拼性体检" });
  await expect(health).toBeVisible();
  await expect(health).toContainText("CraftScore");
  await expect(health).toContainText("普通直转");
  await expect(health).toContainText("重构后");
  await expect(health).toContainText("有效豆数");
  await expect(health).toContainText("连通块");
  await expect(health).toContainText("细连接");
  await expect(health).toContainText("杂豆");
  await expect(health).toContainText("已自动满框");
  await expect(p.locator(".restyleViewer5 figcaption")).toContainText(
    "萌宠大头章",
  );

  const planButtons = await resultGroup(p)
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => ({
        pressed: button.getAttribute("aria-pressed") === "true",
        score: Number((button.textContent ?? "").match(/(\d+)\s*$/)?.[1]),
      })),
    );
  expect(planButtons.find((item) => item.pressed)?.score).toBe(
    Math.max(...planButtons.map((item) => item.score)),
  );

  const viewer = p.getByRole("group", { name: "萌化前后对比" });
  await viewer.getByRole("button", { name: "普通直转" }).click();
  await expect(p.getByRole("img", { name: "普通直转" })).toBeVisible();
  await viewer.getByRole("button", { name: "AI 重构原图" }).click();
  await expect(p.getByRole("img", { name: "AI 重构原图" })).toBeVisible();
  await viewer.getByRole("button", { name: "重构后豆稿" }).click();
  await expect(p.getByRole("img", { name: "重构后豆稿" })).toBeVisible();

  await resultGroup(p).getByRole("button").nth(1).click();
  await expect(resultGroup(p).getByRole("button").nth(1)).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  const size = p.getByLabel("图纸格数", { exact: true });
  await size.fill("32");
  await size.press("Tab");
  await expect(size).toHaveValue("32");
  await p.waitForTimeout(400);
  await expect(
    p.getByText("正在按新参数本机重算，不会再次调用 AI。"),
  ).toHaveCount(0, { timeout: 30_000 });
  const cap = p.getByLabel("颜色上限", { exact: true });
  await cap.fill("12");
  await cap.press("Tab");
  await p.waitForTimeout(400);
  await expect(
    p.getByText("正在按新参数本机重算，不会再次调用 AI。"),
  ).toHaveCount(0, { timeout: 30_000 });
  expect(state.generations).toBe(1);

  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//);
  const refDims = await p.evaluate(async () => {
    const img = document.querySelector(".viewport5 img");
    if (!img) return null;
    const im = new Image();
    im.src = img.getAttribute("src") || "";
    await im.decode();
    return [im.naturalWidth, im.naturalHeight];
  });
  expect(refDims).toEqual([512, 512]);
  const works = await p.evaluate(
    async () => (await (await import("/src/studio/model.ts")).readDB()).works,
  );
  expect(works).toHaveLength(1);
  expect(works[0].grid.some((id) => id >= 0)).toBe(true);
  expect(works[0].cfg.w).toBe(32);
  expect(works[0].source).toBeUndefined();
  expect(works[0].ref).toBeUndefined();
});

test("low-score wash hands the photo to restyle re-encoded without EXIF and no network", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
  const sourceJpeg = bigExifNoiseJpeg();
  const rawB64 = sourceJpeg.toString("base64");
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (await upload).setFiles({
    name: "huge-noisy.jpg",
    mimeType: "image/jpeg",
    buffer: sourceJpeg,
  });
  await expect(p.getByText("huge-noisy.jpg")).toBeVisible();
  await button(p, "开始洗图").click();
  await expect(p.getByRole("group", { name: "洗图方案" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(p.getByRole("button", { name: "换照片萌化重构" })).toBeVisible();
  await button(p, "换照片萌化重构").click();

  await expect(p.getByRole("region", { name: "照片萌化重构" })).toBeVisible();
  await expect(p.getByText("huge-noisy.jpg")).toBeVisible();
  expect(state.calls).toBe(0);

  await connect(p);
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  const sent = state.bodies[0].image;
  expect(sent).toMatch(/^data:image\/png;base64,/);
  const dims = await p.evaluate(async (src) => {
    const im = new Image();
    im.src = src;
    await im.decode();
    return { w: im.naturalWidth, h: im.naturalHeight };
  }, sent);
  expect(Math.max(dims.w, dims.h)).toBeLessThanOrEqual(1024);
  const sentBytes = Buffer.from(sent.split(",")[1], "base64");
  expect(sentBytes.includes(Buffer.from("GPS-EXIF-SECRET-MARKER"))).toBe(false);
  const stored = await p.evaluate(async () =>
    JSON.stringify({
      db: await (await import("/src/studio/model.ts")).readDB(),
      ai: await (await import("/src/studio/ai-projects.ts")).readAIProjects(),
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
    }),
  );
  expect(stored).not.toContain(rawB64.slice(0, 200));

  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//);
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
  await button(p, "垫图").click();
  await expect(button(p, "更换垫图")).toBeVisible();
  await expect(button(p, "底图已锁定")).toBeVisible();

  await button(p, "导出").click();
  const download = p.waitForEvent("download");
  await button(p, "完整作品文件").click();
  const exported = readFileSync(await (await download).path(), "utf8");

  // Read both native IndexedDB stores directly so nothing can hide behind a
  // sanitising reader on the way to persistent storage.
  const rawIndexed = await p.evaluate(async () => {
    const readAll = (dbName, storeName) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            db.close();
            resolve([]);
            return;
          }
          const tx = db.transaction(storeName, "readonly");
          const all = tx.objectStore(storeName).getAll();
          tx.oncomplete = () => {
            db.close();
            resolve(all.result);
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    return JSON.stringify({
      studio: await readAll("douge-studio", "workspace"),
      ai: await readAll("douge-ai-projects", "projects"),
    });
  });
  const combined = stored + exported + rawIndexed;
  expect(combined).not.toMatch(
    /mock-restyle-secret|huge-noisy\.jpg|GPS-EXIF-SECRET-MARKER/,
  );
  expect(combined).not.toContain(sent);
  expect(combined).not.toContain(rawB64.slice(0, 200));
});

test("local demo restyle runs with zero studio requests", async ({ page: p }) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await expect(p.getByLabel("本机演示")).toBeChecked();
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole("region", { name: "可拼性体检" })).toBeVisible();
  expect(state.calls).toBe(0);
});

test("cancel aborts the wait and a 429 recovers on retry", async ({ page: p }) => {
  const state = {};
  let mode = "cancel";
  const failed = [];
  p.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/studio/generate")) failed.push(request);
  });
  state.generate = async (r) => {
    if (mode === "cancel") {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    if (mode === "rate")
      return r.fulfill({ status: 429, json: { error: "测试限流" } });
    return r.fulfill({ json: { image: mockRedraw("image/png") } });
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(button(p, "取消请求")).toBeVisible();
  await button(p, "取消请求").click();
  await expect(p.getByText("已停止等待。", { exact: false })).toBeVisible();
  await expect(button(p, "取消请求")).toHaveCount(0);
  await expect
    .poll(() => failed.length, { timeout: 2000 })
    .toBeGreaterThanOrEqual(1);

  mode = "rate";
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("测试限流");
  await expect(resultGroup(p)).toHaveCount(0);

  mode = "ok";
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(3);
});

test("prompt kit follows the target grid size, copies and closes with Escape", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await expect(p.getByRole("dialog")).toHaveCount(0);
  await button(p, "咒语锦囊").click();
  const dialog = p.getByRole("dialog", {
    name: "豆包 / 即梦拼豆生图咒语锦囊",
  });
  await expect(dialog).toBeVisible();
  const spell = dialog.getByLabel("拼豆生图咒语", { exact: true });
  await expect(spell).toHaveValue(/24 列 × 24 行/);
  await expect(spell).toHaveValue(/正视角/);
  await expect(spell).toHaveValue(/不要文字/);

  await dialog
    .getByRole("group", { name: "咒语场景" })
    .getByRole("button", { name: "糊图修线去杂", exact: true })
    .click();
  await expect(spell).toHaveValue(/清理成适合做拼豆图纸的干净扁平图/);
  await dialog
    .getByRole("group", { name: "目标格数" })
    .getByRole("button", { name: "52 × 52", exact: true })
    .click();
  await expect(spell).toHaveValue(/52 列 × 52 行/);
  await dialog.getByRole("button", { name: "复制咒语", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "已复制", exact: true }),
  ).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(state.calls).toBe(0);
});

test("restyle secrets, reference name and photo never persist or export", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p, "mock-restyle-secret");
  await openRestyle(p);
  const photo = exifJpegPhoto(320, 320, "private-pet-photo.jpg");
  const rawDataUrl = "data:image/jpeg;base64," + photo.buffer.toString("base64");
  await uploadPhoto(p, photo);
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  const sentPhoto = state.bodies[0].image;
  expect(sentPhoto).toMatch(/^data:image\/png;base64,/);
  expect(
    Buffer.from(sentPhoto.split(",")[1], "base64").includes(
      Buffer.from("GPS-EXIF-SECRET-MARKER"),
    ),
  ).toBe(false);
  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//);
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
  // The redraw is wired in as an in-memory underlay ("垫图") for this session…
  await button(p, "垫图").click();
  await expect(button(p, "更换垫图")).toBeVisible();
  await expect(button(p, "底图已锁定")).toBeVisible();

  await button(p, "导出").click();
  const download = p.waitForEvent("download");
  await button(p, "完整作品文件").click();
  const exported = readFileSync(await (await download).path(), "utf8");

  const stored = await p.evaluate(async () => ({
    db: await (await import("/src/studio/model.ts")).readDB(),
    ai: await (await import("/src/studio/ai-projects.ts")).readAIProjects(),
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  // Read the raw IndexedDB object stores directly, bypassing any sanitising
  // reader, so nothing can hide behind the `clean()` filter.
  const rawIndexed =
    await p.evaluate(async () => {
      const readAll = (dbName, storeName) =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open(dbName);
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(storeName)) {
              db.close();
              resolve([]);
              return;
            }
            const tx = db.transaction(storeName, "readonly");
            const all = tx.objectStore(storeName).getAll();
            tx.oncomplete = () => {
              db.close();
              resolve(all.result);
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
        });
      return JSON.stringify({
        studio: await readAll("douge-studio", "workspace"),
        ai: await readAll("douge-ai-projects", "projects"),
      });
    });
  const works = stored.db.works;
  expect(works).toHaveLength(1);
  expect(works[0].source).toBeUndefined();
  expect(works[0].ref).toBeUndefined();
  const combined = JSON.stringify(stored) + exported + rawIndexed;
  expect(combined).not.toMatch(
    /mock-restyle-secret|private-pet-photo|GPS-EXIF-SECRET-MARKER/,
  );
  expect(combined).not.toContain(sentPhoto);
  expect(combined).not.toContain(rawDataUrl);
  expect(rawIndexed).not.toMatch(
    /mock-restyle-secret|private-pet-photo|GPS-EXIF-SECRET-MARKER/,
  );
  expect(rawIndexed).not.toContain(sentPhoto);
  expect(rawIndexed).not.toContain(rawDataUrl);
});

test("dismissing the billing confirm sends nothing and line-clean uses strength 0.35", async ({
  page: p,
}) => {
  const state = {
    capabilities: {
      referenceImage: true,
      transparentBg: false,
      negativePrompt: true,
    },
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("10");
  await uploadPhoto(p, subjectPhoto());
  await p.getByRole("button", { name: /糊图修线去杂/ }).click();
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("14");

  let dialogs = 0;
  state.onDialog = (d) => {
    dialogs++;
    d.dismiss();
  };
  await button(p, "开始萌化重构").click();
  await expect.poll(() => dialogs).toBe(1);
  await p.waitForTimeout(200);
  expect(state.generations).toBe(0);
  await expect(resultGroup(p)).toHaveCount(0);

  state.onDialog = (d) => d.accept();
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  expect(state.generations).toBe(1);
  expect(state.bodies[0].strength).toBe(0.35);
  expect(state.bodies[0].negativePrompt).toBeTruthy();
});

test("a WebP model response lands and corrupt uploads fail locally", async ({
  page: p,
}) => {
  const state = { image: mockRedraw("image/webp") };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole("img", { name: "重构后豆稿" })).toBeVisible();
  expect(state.generations).toBe(1);

  const upload = p.waitForEvent("filechooser");
  await button(p, "更换照片").click();
  await (await upload).setFiles({
    name: "corrupt.png",
    mimeType: "image/png",
    buffer: Buffer.from("not-an-image"),
  });
  await expect(p.getByRole("alert")).toContainText(/无法打开图片|读取图片失败/);
  expect(state.generations).toBe(1);
});

test("rapid size rollback does not stick in recalculation or disable entering", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });

  const size = () => p.getByLabel("图纸格数", { exact: true });
  await size().fill("32");
  await size().press("Tab");
  await p.waitForTimeout(30);
  await size().fill("24");
  await size().press("Tab");
  await expect(
    p.getByText("正在按新参数本机重算，不会再次调用 AI。"),
  ).toHaveCount(0, { timeout: 30_000 });
  await expect(size()).toHaveValue("24");
  await expect(button(p, "进入像素编辑")).toBeEnabled();
  expect(state.generations).toBe(1);
});

test("changing grid mid-wash and removing the restyle photo never lock the buttons", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (await upload).setFiles({
    name: "big-wash.png",
    mimeType: "image/png",
    buffer: subjectPhoto(1400, 1400, "big-wash.png").buffer,
  });
  await expect(p.getByText("big-wash.png")).toBeVisible();
  await button(p, "开始洗图").click();
  const size = p.getByLabel("图纸格数", { exact: true });
  await size.fill("32");
  await size.press("Tab");
  await expect(button(p, "开始洗图")).toBeEnabled();
  await expect(
    p.getByText("正在比较四组方案…", { exact: true }),
  ).toHaveCount(0, { timeout: 30_000 });

  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  const replace = p.waitForEvent("filechooser");
  await button(p, "更换照片").click();
  await (await replace).setFiles({
    name: "large-replacement.png",
    mimeType: "image/png",
    buffer: subjectPhoto(2000, 1600, "large-replacement.png").buffer,
  });
  await button(p, "移除参考照片").click();
  await expect(button(p, "选择本机照片开始重构")).toBeEnabled();
  await expect(
    p.getByText("正在本机压缩照片并剥离拍摄信息…"),
  ).toHaveCount(0, { timeout: 30_000 });
});

test("choosing 52x52 in the prompt kit still yields all four restyle plans", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "咒语锦囊").click();
  const dialog = p.getByRole("dialog", {
    name: "豆包 / 即梦拼豆生图咒语锦囊",
  });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("group", { name: "目标格数" })
    .getByRole("button", { name: "52 × 52", exact: true })
    .click();
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog")).toHaveCount(0);
  await expect(p.getByLabel("图纸格数", { exact: true })).toHaveValue("52");
  await expect(
    p
      .getByRole("group", { name: "作品用途" })
      .getByRole("button", { name: "普通图纸", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(resultGroup(p).getByRole("button")).toHaveCount(4);
  expect(state.calls).toBe(0);
});

test("clipboard denial reports selection instead of a false copied", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await button(p, "咒语锦囊").click();
  const dialog = p.getByRole("dialog", {
    name: "豆包 / 即梦拼豆生图咒语锦囊",
  });
  await expect(dialog).toBeVisible();
  await p.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    document.execCommand = () => false;
  });
  await dialog.getByRole("button", { name: "复制咒语", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "已全选，请手动复制", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "已复制", exact: true }),
  ).toHaveCount(0);
  await p.keyboard.press("Escape");
});

test("an unsent idea draft restores the create tab after reload", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
  await button(p, "从想法生成").click();
  await p.getByLabel("描述你的拼豆构想", { exact: true }).fill("未发送的草稿点子");
  await expect
    .poll(async () =>
      p.evaluate(async () =>
        (
          await (await import("/src/studio/ai-projects.ts")).readAIProjects()
        ).some((item) => item.prompt === "未发送的草稿点子"),
      ),
    )
    .toBe(true);
  await p.reload();
  await expect(
    p.getByRole("heading", { name: "AI 工作室", exact: true }),
  ).toBeVisible();
  await expect(button(p, "从想法生成")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(p.getByLabel("描述你的拼豆构想", { exact: true })).toHaveValue(
    "未发送的草稿点子",
  );
  expect(state.generations).toBe(0);
});

test("a failed retry keeps the previous outcome and local retry never re-calls the model", async ({
  page: p,
}) => {
  const state = {};
  let mode = "ok";
  state.generate = async (r) => {
    if (mode === "rate")
      return r.fulfill({ status: 429, json: { error: "测试限流" } });
    if (mode === "cancel") {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    if (mode === "blank")
      return r.fulfill({ json: { image: blankRedraw() } });
    return r.fulfill({ json: { image: mockRedraw("image/png") } });
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole("region", { name: "可拼性体检" })).toBeVisible();

  mode = "rate";
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("测试限流");
  await expect(resultGroup(p)).toBeVisible();
  await expect(p.getByRole("img", { name: "重构后豆稿" })).toBeVisible();
  await expect(button(p, "进入像素编辑")).toBeEnabled();

  mode = "cancel";
  await button(p, "开始萌化重构").click();
  await expect(button(p, "取消请求")).toBeVisible();
  await button(p, "取消请求").click();
  await expect(p.getByText("已停止等待。", { exact: false })).toBeVisible();
  await expect(resultGroup(p)).toBeVisible();

  mode = "blank";
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText(
    "未识别出有效豆块",
    { timeout: 30_000 },
  );
  expect(state.generations).toBe(4);
  await expect(resultGroup(p)).toBeVisible();
  await expect(p.getByRole("img", { name: "重构后豆稿" })).toBeVisible();
  await expect(button(p, "进入像素编辑")).toBeEnabled();
  await p
    .getByRole("group", { name: "萌化前后对比" })
    .getByRole("button", { name: "AI 重构原图", exact: true })
    .click();
  await expect(p.getByRole("img", { name: "AI 重构原图" })).toBeVisible();

  const retry = button(p, "仅重试本机落格（不重调模型）");
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(p.getByRole("alert")).toContainText(
    "未识别出有效豆块",
    { timeout: 30_000 },
  );
  expect(state.generations).toBe(4);
  await expect(resultGroup(p)).toBeVisible();
  await expect(button(p, "进入像素编辑")).toBeEnabled();
});

test("restyle locks session controls and refuses a stale session epoch", async ({
  page: p,
}) => {
  const state = {};
  let hold = false;
  state.generate = async (r) => {
    if (hold) {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    return r.fulfill({ json: { image: mockRedraw("image/png") } });
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  hold = true;
  await button(p, "开始萌化重构").click();
  await expect(button(p, "取消请求")).toBeVisible();
  await expect(button(p, "配置服务")).toBeDisabled();
  await expect(button(p, "新建会话")).toBeDisabled();
  await button(p, "取消请求").click();
  await expect(p.getByText("已停止等待。", { exact: false })).toBeVisible();
  await expect(button(p, "配置服务")).toBeEnabled();
  hold = false;

  const before = await p.evaluate(async () => {
    const ai = await import("/src/studio/AI.tsx");
    return ai.currentAIService().epoch;
  });
  await button(p, "配置服务").click();
  await button(p, "清除配置").click();
  await expect(p.getByText("连接已清除")).toBeVisible();
  await p
    .getByRole("dialog", { name: "AI 服务设置" })
    .getByRole("button", { name: "关闭", exact: true })
    .click();
  const after = await p.evaluate(async () => {
    const ai = await import("/src/studio/AI.tsx");
    return ai.currentAIService().epoch;
  });
  expect(after).toBeGreaterThan(before);

  const callsBefore = state.calls;
  const stale = await p.evaluate(async (epoch) => {
    const ai = await import("/src/studio/AI.tsx");
    try {
      await ai.callAI(
        "generate",
        {
          prompt: "stale",
          image: "data:image/png;base64,AA==",
          confirm: true,
        },
        undefined,
        epoch,
      );
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }, before);
  expect(stale).toBe("服务连接已变更，请重新确认后再生成");
  expect(state.calls).toBe(callsBefore);
});

test("wash file name and restyle card/note survive tab switches and clear on new session", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (await upload).setFiles({
    name: "wash-tab.png",
    mimeType: "image/png",
    buffer: subjectPhoto(200, 200, "wash-tab.png").buffer,
  });
  await expect(p.getByText("wash-tab.png")).toBeVisible();
  await button(p, "从想法生成").click();
  await button(p, "洗图（免费）").click();
  await expect(p.getByText("wash-tab.png")).toBeVisible();
  await expect(
    p.getByRole("button", { name: "移除待洗图片" }),
  ).toBeVisible();

  await openRestyle(p);
  await p.getByRole("button", { name: /糊图修线去杂/ }).click();
  await p.getByLabel("保留特征备注", { exact: true }).fill("保留眼镜");
  await button(p, "洗图（免费）").click();
  await expect(p.getByText("wash-tab.png")).toBeVisible();
  await button(p, "照片萌化重构").click();
  await expect(
    p.getByRole("button", { name: /糊图修线去杂/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(p.getByLabel("保留特征备注", { exact: true })).toHaveValue(
    "保留眼镜",
  );
  await expect(p.getByLabel("颜色上限", { exact: true })).toHaveValue("14");

  await button(p, "新建会话").click();
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
  await expect(p.getByText("wash-tab.png")).toHaveCount(0);
  await expect(button(p, "选择本机图片开始洗图")).toBeVisible();
});

test("prompt kit opens from the wash panel and copies the exact third-scene text", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await p.evaluate(() => {
    window.__copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text) => {
          window.__copied = text;
          return Promise.resolve();
        },
      },
    });
  });
  await button(p, "还没有图？打开豆包 / 即梦拼豆生图咒语锦囊").click();
  const dialog = p.getByRole("dialog", {
    name: "豆包 / 即梦拼豆生图咒语锦囊",
  });
  await expect(dialog).toBeVisible();
  const spell = dialog.getByLabel("拼豆生图咒语", { exact: true });
  await dialog
    .getByRole("group", { name: "咒语场景" })
    .getByRole("button", { name: "实拍照片转拼豆图纸", exact: true })
    .click();
  await expect(spell).toHaveValue(/拼豆实物照片/);
  await expect(spell).toHaveValue(/24 列 × 24 行/);
  const value = await spell.inputValue();
  await dialog.getByRole("button", { name: "复制咒语", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "已复制", exact: true }),
  ).toBeVisible();
  expect(await p.evaluate(() => window.__copied)).toBe(value);
  await p.keyboard.press("Escape");
  await expect(p.getByRole("dialog")).toHaveCount(0);
  expect(state.calls).toBe(0);
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 710, height: 820 },
  { width: 1440, height: 900 },
]) {
  const { width } = viewport;
  test(`restyle workspace never overflows horizontally at ${width}px`, async ({
    page: p,
  }) => {
    const state = {};
    await mockStudio(p, state);
    await p.setViewportSize(viewport);
    await openStudio(p);
    const fits = async () =>
      expect(
        await p.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width + 1);

    await fits();
    await openRestyle(p);
    await uploadPhoto(p, subjectPhoto());
    await p.getByRole("button", { name: /Q 版半身头像/ }).click();
    await fits();

    await button(p, "没有 API Key？打开豆包 / 即梦拼豆生图咒语锦囊").click();
    await expect(
      p.getByRole("dialog", { name: "豆包 / 即梦拼豆生图咒语锦囊" }),
    ).toBeVisible();
    await fits();
    await p.keyboard.press("Escape");

    await button(p, "开始萌化重构").click();
    if (width <= 710) {
      await expect(
        p
          .getByRole("region", { name: "照片萌化重构" })
          .getByText(/重构完成/),
      ).toBeVisible({ timeout: 30_000 });
      await fits();
      await button(p, "预览").click();
      await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
      await expect(
        p.getByRole("region", { name: "可拼性体检" }),
      ).toBeVisible();
      if (width === 390) {
        await expect(
          p.locator(".restyleViewer5 .aiViewport5"),
        ).toBeInViewport({ ratio: 0.35 });
      }
      await fits();
    } else {
      await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
      await fits();
    }

    const viewer = p.getByRole("group", { name: "萌化前后对比" });
    for (const viewName of ["普通直转", "AI 重构原图", "重构后豆稿"]) {
      await viewer
        .getByRole("button", { name: viewName, exact: true })
        .click();
      await expect(
        p.getByRole("img", { name: viewName, exact: true }),
      ).toBeVisible();
      await fits();
    }

    await button(p, "放大预览").click();
    await expect(
      p.getByRole("dialog", { name: "放大预览", exact: true }),
    ).toBeVisible();
    await fits();
    await p.keyboard.press("Escape");
    await expect(p.getByRole("dialog")).toHaveCount(0);
    if (width <= 710) await button(p, "对话").click();

    await button(p, "洗图（免费）").click();
    await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
    await fits();
    await button(p, "从想法生成").click();
    await expect(p.getByLabel("描述你的拼豆构想")).toBeVisible();
    await fits();
    expect(state.calls).toBe(0);
  });
}

test("a slow wash read cannot leak into a new session", async ({ page: p }) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await expect(button(p, "新建会话")).toBeEnabled();
  await p.evaluate(() => {
    const original = FileReader.prototype.readAsDataURL;
    window.__restoreReader = () => {
      FileReader.prototype.readAsDataURL = original;
    };
    FileReader.prototype.readAsDataURL = function (blob) {
      const reader = this;
      window.setTimeout(() => original.call(reader, blob), 1500);
    };
  });
  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (await upload).setFiles({
    name: "stale-wash.png",
    mimeType: "image/png",
    buffer: subjectPhoto(200, 200, "stale-wash.png").buffer,
  });
  // While the read is pending the session switch is locked.
  await expect(button(p, "新建会话")).toBeDisabled();
  await expect(p.getByText("stale-wash.png")).toBeVisible({
    timeout: 5_000,
  });
  await expect(button(p, "新建会话")).toBeEnabled();
  await p.evaluate(() => window.__restoreReader?.());
  await button(p, "新建会话").click();
  await expect(p.getByText("stale-wash.png")).toHaveCount(0);

  // A file picker opened in session A can resolve after the panel unmounts
  // into a blank session B. Both panels must drop that stale callback at the
  // entry rather than writing the photo into B.
  for (const entry of ["wash", "restyle"]) {
    if (entry === "restyle") await openRestyle(p);
    else
      await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
    const chooserPromise = p.waitForEvent("filechooser");
    await button(
      p,
      entry === "restyle"
        ? "选择本机照片开始重构"
        : "选择本机图片开始洗图",
    ).click();
    const staleChooser = await chooserPromise;
    await button(p, "新建会话").click();
    await expect(
      p.getByRole("region", { name: "本机洗图" }),
    ).toBeVisible();
    await staleChooser.setFiles({
      name: `stale-${entry}.png`,
      mimeType: "image/png",
      buffer: subjectPhoto(200, 200, `stale-${entry}.png`).buffer,
    });
    await p.waitForTimeout(200);
    await expect(p.getByText(`stale-${entry}.png`)).toHaveCount(0);
    await expect(
      p.getByRole("button", { name: "移除待洗图片" }),
    ).toHaveCount(0);
  }
  expect(state.calls).toBe(0);
});

test("cached redraw survives a tab switch and local retry uses the latest grid size", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await p.evaluate(() => {
    window.__failLocalOnce = true;
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.getImageData;
    proto.getImageData = function (...args) {
      if (window.__failLocalOnce) {
        window.__failLocalOnce = false;
        throw new Error("模拟本机落格异常");
      }
      return original.apply(this, args);
    };
  });
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("模拟本机落格异常", {
    timeout: 30_000,
  });
  expect(state.generations).toBe(1);
  const retry = button(p, "仅重试本机落格（不重调模型）");
  await expect(retry).toBeVisible();

  // Switching tabs unmounts the panel; the paid redraw cache must live on in
  // AIStudio so the free local retry is still offered when we come back.
  await button(p, "洗图（免费）").click();
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
  await button(p, "照片萌化重构").click();
  await expect(
    p.getByRole("region", { name: "照片萌化重构" }),
  ).toBeVisible();
  await expect(retry).toBeVisible();

  const size = p.getByLabel("图纸格数", { exact: true });
  await size.fill("32");
  await size.press("Tab");
  await expect(size).toHaveValue("32");
  await retry.click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(p.locator(".restyleViewer5 figcaption")).toContainText(
    "32 × 32 格",
  );
  expect(state.generations).toBe(1);
  expect(state.bodies).toHaveLength(1);
  await expect(retry).toHaveCount(0);
});

test("a failed or cancelled second request keeps the paid redraw retry available", async ({
  page: p,
}) => {
  const state = {};
  let mode = "ok";
  state.generate = async (r) => {
    if (mode === "hold") {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    if (mode === "rate")
      return r.fulfill({ status: 429, json: { error: "测试限流" } });
    return r.fulfill({ json: { image: mockRedraw("image/png") } });
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await p.evaluate(() => {
    window.__failLocalOnce = true;
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.getImageData;
    proto.getImageData = function (...args) {
      if (window.__failLocalOnce) {
        window.__failLocalOnce = false;
        throw new Error("模拟本机落格异常");
      }
      return original.apply(this, args);
    };
  });
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("模拟本机落格异常", {
    timeout: 30_000,
  });
  expect(state.generations).toBe(1);
  const retry = button(p, "仅重试本机落格（不重调模型）");
  await expect(retry).toBeVisible();

  mode = "hold";
  await button(p, "开始萌化重构").click();
  await expect(button(p, "取消请求")).toBeVisible();
  await button(p, "取消请求").click();
  await expect(p.getByText("已停止等待。", { exact: false })).toBeVisible();
  await expect(retry).toBeVisible();

  mode = "rate";
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("测试限流");
  await expect(retry).toBeVisible();
  expect(state.generations).toBe(3);

  await retry.click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await expect(retry).toHaveCount(0);
  expect(state.generations).toBe(3);
});

test("a second in-flight restyle disables entering the editor until it settles", async ({
  page: p,
}) => {
  const state = {};
  let mode = "ok";
  state.generate = async (r) => {
    if (mode === "hold") {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    if (mode === "rate")
      return r.fulfill({ status: 429, json: { error: "测试限流" } });
    return r.fulfill({ json: { image: mockRedraw("image/png") } });
  };
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  const enter = button(p, "进入像素编辑");
  await expect(enter).toBeEnabled();

  mode = "hold";
  await button(p, "开始萌化重构").click();
  await expect(button(p, "取消请求")).toBeVisible();
  await expect(enter).toBeDisabled();
  await button(p, "取消请求").click();
  await expect(p.getByText("已停止等待。", { exact: false })).toBeVisible();
  await expect(enter).toBeEnabled();

  mode = "rate";
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("测试限流");
  await expect(enter).toBeEnabled();
  await expect(resultGroup(p)).toBeVisible();
  expect(state.generations).toBe(3);
});

test("double-clicking enter editor while the aligned underlay is pending creates one work", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });

  await p.evaluate(() => {
    window.__slowRefDecode = true;
    const proto = HTMLImageElement.prototype;
    const original = proto.decode;
    proto.decode = function (...args) {
      const base = original.apply(this, args);
      if (!window.__slowRefDecode) return base;
      return base.then(
        () => new Promise((resolve) => window.setTimeout(resolve, 600)),
      );
    };
  });
  await button(p, "进入像素编辑").evaluate((el) => {
    el.click();
    el.click();
  });
  await expect(button(p, "进入像素编辑")).toBeDisabled();
  await expect(button(p, "新建会话")).toBeDisabled();
  await expect(button(p, "洗图（免费）")).toBeDisabled();
  await expect(p).toHaveURL(/#work\//, { timeout: 30_000 });
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
  const works = () =>
    p.evaluate(
      async () => (await (await import("/src/studio/model.ts")).readDB()).works,
    );
  expect(await works()).toHaveLength(1);
  await p.waitForTimeout(400);
  expect(await works()).toHaveLength(1);
  expect(state.generations).toBe(1);
});

test("a local demo run never clears the paid redraw cache behind the retry button", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await p.evaluate(() => {
    window.__failLocalOnce = true;
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.getImageData;
    proto.getImageData = function (...args) {
      if (window.__failLocalOnce) {
        window.__failLocalOnce = false;
        throw new Error("模拟本机落格异常");
      }
      return original.apply(this, args);
    };
  });
  await button(p, "开始萌化重构").click();
  await expect(p.getByRole("alert")).toContainText("模拟本机落格异常", {
    timeout: 30_000,
  });
  expect(state.generations).toBe(1);
  const retry = button(p, "仅重试本机落格（不重调模型）");
  await expect(retry).toBeVisible();

  // A free local demo must not overwrite the paid redraw cache or clear the
  // retry affordance behind it.
  await p.getByLabel("本机演示").check();
  await button(p, "开始萌化重构").click();
  await expect(p.getByText(/本机演示重构完成/)).toBeVisible({
    timeout: 30_000,
  });
  expect(state.generations).toBe(1);

  await p.getByLabel("本机演示").uncheck();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(p.getByText("本机落格完成", { exact: false })).toBeVisible({
    timeout: 30_000,
  });
  await expect(retry).toHaveCount(0);
  await expect(resultGroup(p)).toBeVisible();
  expect(state.generations).toBe(1);
  expect(state.bodies).toHaveLength(1);
});

test("underlay generation locks controls and a first failure can be retried in place", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });

  await p.evaluate(() => {
    window.__failRefOnce = true;
    window.__slowRefDecode = false;
    const canvasProto = HTMLCanvasElement.prototype;
    const originalToDataURL = canvasProto.toDataURL;
    canvasProto.toDataURL = function (...args) {
      if (window.__failRefOnce && this.width === 512 && this.height === 512) {
        window.__failRefOnce = false;
        throw new Error("模拟垫图生成失败");
      }
      return originalToDataURL.apply(this, args);
    };
    const imgProto = HTMLImageElement.prototype;
    const originalDecode = imgProto.decode;
    imgProto.decode = function (...args) {
      const base = originalDecode.apply(this, args);
      if (!window.__slowRefDecode) return base;
      return base.then(
        () => new Promise((resolve) => window.setTimeout(resolve, 1200)),
      );
    };
  });

  await p.evaluate(() => {
    window.__slowRefDecode = true;
  });
  await button(p, "进入像素编辑").click();
  await expect(button(p, "进入像素编辑")).toBeDisabled();
  await expect(
    p
      .getByRole("group", { name: "作品用途" })
      .getByRole("button", { name: "普通图纸", exact: true }),
  ).toBeDisabled();
  await expect(p.getByRole("button", { name: /Q 版半身头像/ })).toBeDisabled();
  await expect(button(p, "咒语锦囊")).toBeDisabled();

  await expect(p.getByRole("alert")).toContainText(
    "生成对齐垫图失败，请重试",
    { timeout: 30_000 },
  );
  await expect(button(p, "进入像素编辑")).toBeEnabled();
  await p.evaluate(() => {
    window.__slowRefDecode = false;
  });
  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//, { timeout: 30_000 });
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
  expect(state.generations).toBe(1);
});

test("free wash respects the colour cap from the inspector", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await expect(p.getByRole("region", { name: "本机洗图" })).toBeVisible();
  const cap = p.getByLabel("颜色上限", { exact: true });
  await cap.fill("2");
  await cap.press("Tab");
  await expect(cap).toHaveValue("2");

  const upload = p.waitForEvent("filechooser");
  await button(p, "选择本机图片开始洗图").click();
  await (await upload).setFiles({
    name: "many-colours.png",
    mimeType: "image/png",
    buffer: subjectPhoto(240, 240, "many-colours.png").buffer,
  });
  await expect(p.getByText("many-colours.png")).toBeVisible();
  await button(p, "开始洗图").click();
  const plans = p.getByRole("group", { name: "洗图方案" });
  await expect(plans).toBeVisible({ timeout: 30_000 });
  const figcaption = p
    .getByRole("figure", { name: "洗图结果预览" })
    .locator("figcaption");
  const readColours = async () => {
    const text = await figcaption.textContent();
    return Number((text ?? "").match(/(\d+)\s*色/)?.[1]);
  };
  await expect.poll(readColours).toBeGreaterThan(0);
  expect(await readColours()).toBeLessThanOrEqual(2);
  const planCount = await plans.getByRole("button").count();
  expect(planCount).toBeGreaterThan(0);
  for (let i = 0; i < planCount; i++) {
    const planButton = plans.getByRole("button").nth(i);
    const label = ((await planButton.locator("span").textContent()) ?? "")
      .split("·")[0]
      .trim();
    await planButton.click();
    await expect(figcaption).toContainText(label);
    await p.waitForTimeout(50);
    const colours = await readColours();
    expect(colours).toBeGreaterThan(0);
    expect(colours).toBeLessThanOrEqual(2);
  }
  expect(state.calls).toBe(0);
});

test("stocked-palette filter restricts every restyle candidate to on-hand colours", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto("/");
  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const r = await import("/src/render/render.ts");
    const db = await m.readDB();
    const spec = "MARD · 2.6 mm";
    const idx = (code) => r.codes.indexOf(code);
    await m.commit(db.rev, {
      ...db,
      rev: db.rev + 1,
      stock: {
        ...db.stock,
        [m.stockKey(spec, idx("H7"))]: 100,
        [m.stockKey(spec, idx("F15"))]: 100,
      },
    });
  });
  await p.reload();
  await openStudio(p);
  const stockToggle = p.getByLabel(/仅用豆仓有货色号/);
  await expect(stockToggle).toBeVisible();
  await expect(stockToggle).not.toBeChecked();
  await stockToggle.check();
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//, { timeout: 30_000 });
  const used = await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const r = await import("/src/render/render.ts");
    const works = (await m.readDB()).works;
    const allowed = ["H7", "F15"].map((c) => r.codes.indexOf(c));
    return {
      allowed,
      used: [...new Set(works[0].grid.filter((id) => id >= 0))],
    };
  });
  expect(used.used.length).toBeGreaterThan(0);
  for (const id of used.used) expect(used.allowed).toContain(id);
  expect(state.generations).toBe(0);
});

test("toggling the stocked-palette filter invalidates cached restyle and create results", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto("/");
  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const r = await import("/src/render/render.ts");
    const db = await m.readDB();
    const spec = "MARD · 2.6 mm";
    const idx = (code) => r.codes.indexOf(code);
    await m.commit(db.rev, {
      ...db,
      rev: db.rev + 1,
      stock: {
        ...db.stock,
        [m.stockKey(spec, idx("H7"))]: 100,
        [m.stockKey(spec, idx("F15"))]: 100,
      },
    });
  });
  await p.reload();
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  const enter = button(p, "进入像素编辑");
  await expect(enter).toBeEnabled();

  const toggle = p.getByLabel(/仅用豆仓有货色号/);
  await toggle.check();
  // The unrestricted cached outcome is immediately stale: entering is blocked
  // until the stocked-only recompute lands.
  await expect(enter).toBeDisabled();
  await expect(enter).toBeEnabled({ timeout: 30_000 });

  // Same invalidation contract for the create-mode preview cache.
  await button(p, "从想法生成").click();
  await p.getByLabel("本机演示").check();
  await p.getByLabel("描述你的拼豆构想", { exact: true }).fill("测试缓存失效");
  await button(p, "生成候选").click();
  await expect(
    p.getByRole("img", { name: "拼豆图纸预览" }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(enter).toBeEnabled();
  await toggle.uncheck();
  await expect(enter).toBeDisabled();
  await expect(enter).toBeEnabled({ timeout: 30_000 });
  expect(state.generations).toBe(1);
});

test("changing size mid-recompute keeps only the latest reading", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await connect(p);
  await openRestyle(p);
  await uploadPhoto(p, subjectPhoto());
  await button(p, "开始萌化重构").click();
  await expect(resultGroup(p)).toBeVisible({ timeout: 30_000 });
  await p
    .getByRole("region", { name: "照片萌化重构" })
    .getByRole("group", { name: "作品用途" })
    .getByRole("button", { name: "普通图纸", exact: true })
    .click();
  const size = () => p.getByLabel("图纸格数", { exact: true });
  await size().fill("32");
  await size().press("Tab");
  await p.waitForTimeout(25);
  await size().fill("40");
  await size().press("Tab");
  await expect(
    p.getByText("正在按新参数本机重算，不会再次调用 AI。"),
  ).toHaveCount(0, { timeout: 30_000 });
  await expect(size()).toHaveValue("40");
  await expect(p.locator(".restyleViewer5 figcaption")).toContainText(
    "40 × 40 格",
  );
  await button(p, "进入像素编辑").click();
  await expect(p).toHaveURL(/#work\//, { timeout: 30_000 });
  const works = await p.evaluate(
    async () => (await (await import("/src/studio/model.ts")).readDB()).works,
  );
  expect(works).toHaveLength(1);
  expect(works[0].cfg.w).toBe(40);
  expect(state.generations).toBe(1);
});

test("a slow clipboard write does not label a newly switched spell as copied", async ({
  page: p,
}) => {
  const state = {};
  await mockStudio(p, state);
  await p.setViewportSize({ width: 1440, height: 900 });
  await openStudio(p);
  await p.evaluate(() => {
    window.__resolveCopy = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          new Promise((resolve) => {
            window.__resolveCopy = resolve;
          }),
      },
    });
  });
  await button(p, "咒语锦囊").click();
  const dialog = p.getByRole("dialog", {
    name: "豆包 / 即梦拼豆生图咒语锦囊",
  });
  await expect(dialog).toBeVisible();
  const spell = dialog.getByLabel("拼豆生图咒语", { exact: true });
  await dialog.getByRole("button", { name: "复制咒语", exact: true }).click();
  await dialog
    .getByRole("group", { name: "咒语场景" })
    .getByRole("button", { name: "糊图修线去杂", exact: true })
    .click();
  await expect(spell).toHaveValue(/清理成适合做拼豆图纸的干净扁平图/);
  await p.evaluate(() => window.__resolveCopy?.());
  await p.waitForTimeout(120);
  await expect(
    dialog.getByRole("button", { name: "已复制", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "复制咒语", exact: true }),
  ).toBeVisible();
  await p.keyboard.press("Escape");
  expect(state.calls).toBe(0);
});
