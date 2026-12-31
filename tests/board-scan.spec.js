import { browserOptions, origin } from "./e2e-support.mjs";
import { test, expect } from "@playwright/test";
import { createCanvas } from "@napi-rs/canvas";
import { readFileSync } from "node:fs";

const palette = JSON.parse(readFileSync("src/assets/palette.json"));

// Board geometry used by the synthetic photo below. The board is inset by 4% of
// the frame, which is exactly where BoardScan's default corner handles start, so
// the fixture exercises the real "upload -> confirm corners -> scan -> edit"
// path without needing any pointer dragging to be pixel-accurate.
const W = 8;
const H = 8;
const FRAME = 500;
const INSET = Math.round(FRAME * 0.04);
const CELL = (FRAME - INSET * 2) / W;

// A fixed pattern with both colours and holes. Colours are deliberately mid to
// dark: a near-white bead is physically indistinguishable from a bare peg at
// this scale, so including one here would be testing the fixture's own limit
// rather than the pipeline. (The board-size check is what produces 24 holes.)
const PATTERN = [
  -1,
  "H7",
  "A4",
  -1,
  "A5",
  "C3",
  "D2",
  -1,
  "G5",
  "B6",
  -1,
  "H1",
  "H7",
  -1,
  "A4",
  "A5",
  -1,
  "E4",
  "E6",
  "E8",
  "F2",
  "F5",
  -1,
  "F7",
  "H7",
  -1,
  "G2",
  "G4",
  "G6",
  -1,
  "C5",
  "C7",
];

// The grid repeats the 4-row pattern twice so the board is 8x8.
const TRUTH = [];
for (let y = 0; y < H; y++)
  for (let x = 0; x < W; x++) TRUTH.push(PATTERN[(y % 4) * W + x]);

const TRUTH_IDS = TRUTH.map((c) =>
  c === -1 ? -1 : Object.keys(palette).indexOf(c),
);
const BEADS = TRUTH_IDS.filter((v) => v >= 0).length;
const HOLES = TRUTH_IDS.filter((v) => v < 0).length;

// Render a flat-lay photo of a pegboard: light backdrop, slightly off-white
// board, per-bead rim darkening and a dark centre hole. This mirrors what the
// real fixtures look like and is what the scanner was tuned against.
function photo() {
  const canvas = createCanvas(FRAME, FRAME);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#faf8f4";
  ctx.fillRect(0, 0, FRAME, FRAME);
  for (let cy = 0; cy < H; cy++) {
    for (let cx = 0; cx < W; cx++) {
      const id = TRUTH_IDS[cy * W + cx];
      const px = INSET + cx * CELL;
      const py = INSET + cy * CELL;
      const mid = CELL / 2;
      if (id < 0) {
        // Bare peg: a small light post, no dark hole.
        ctx.fillStyle = "#e6e2d8";
        ctx.fillRect(px, py, CELL, CELL);
        ctx.beginPath();
        ctx.arc(px + mid, py + mid, CELL * 0.15, 0, Math.PI * 2);
        ctx.fillStyle = "#efebe2";
        ctx.fill();
        continue;
      }
      ctx.fillStyle = palette[TRUTH[cy * W + cx]];
      ctx.beginPath();
      ctx.arc(px + mid, py + mid, CELL * 0.47, 0, Math.PI * 2);
      ctx.fill();
      // Hole shadow, and a thin darker rim so the bead reads as closed.
      ctx.beginPath();
      ctx.arc(px + mid, py + mid, CELL * 0.14, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fill();
    }
  }
  return canvas.toBuffer("image/png");
}

const btn = (p, name) => p.getByRole("button", { name, exact: true });
const db = (p) =>
  p.evaluate(async () => await (await import("/src/studio/model.ts")).readDB());
async function saved(p) {
  await expect(p.locator(".workName5 small")).toHaveText("已保存");
}

// --- AI repair fixtures ----------------------------------------------------
//
// The repair flow samples the *model's* returned image back onto the board, so
// the mock has to return a flat chart rather than an arbitrary picture. Drawing
// one disc per cell at the size gridFromRepairedImage expects (12px per cell)
// keeps the sampler on its lattice.

// A flat, front-on chart of `colors` (palette codes, -1 for an empty cell).
function flatChart(colors, cell = 12) {
  const canvas = createCanvas(W * cell, H * cell);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W * cell, H * cell);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const code = colors[y * W + x];
      if (code === -1) continue;
      ctx.fillStyle = palette[code];
      ctx.beginPath();
      ctx.arc(
        x * cell + cell / 2,
        y * cell + cell / 2,
        cell * 0.4,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  }
  return canvas.toBuffer("image/png");
}

// A flat chart with a random-width white margin, as an image model returns.
function paddedFlatChart(colors, cell = 12, margin = 24) {
  const w = W * cell + margin * 2;
  const h = H * cell + margin * 2;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const code = colors[y * W + x];
      if (code === -1) continue;
      ctx.fillStyle = palette[code];
      ctx.beginPath();
      ctx.arc(
        margin + x * cell + cell / 2,
        margin + y * cell + cell / 2,
        cell * 0.4,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  }
  return canvas.toBuffer("image/png");
}

// Connect the mock AI bridge from inside the photo-recovery wizard itself. The
// old AI 创作 page that used to host the connect dialog is retired.
async function connectAI(p) {
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await config.getByLabel("API Key").fill("mock-credential");
  await btn(config, "测试连接").click();
  await expect(config.getByText("已连接，本次会话有效期 30 分钟")).toBeVisible();
  await btn(config, "关闭").click();
  await expect(dialog.getByText(/已连接：/)).toBeVisible();
  await btn(dialog, "关闭").click();
}

// AI repair now asks for billing confirmation before sending. Existing repair
// tests accept it; the cancel path has its own test below.
function acceptDialogs(p) {
  p.on("dialog", (d) => d.accept());
}

// Mock the studio endpoints.
//
// `images` is either one PNG body or a list: the repair flow samples the model
// twice and keeps the better craft score, so a test about "the model returned a
// good chart" has to decide what each of those two draws returns.
// `bodies` collects every generate payload so the test can assert on the prompt,
// the negatives and the reference image that were actually sent.
//
// `negativePrompt` in `caps` controls whether the client sends negatives
// separately or folds them into the prompt text. It defaults to true because
// most vendors accept the field; the folding path is tested explicitly.
function mockAI(p, images, bodies = [], options = {}) {
  const queue = (Array.isArray(images) ? images : [images]).slice();
  const baseCaps = {
    referenceImage: true,
    transparentBg: false,
    negativePrompt: true,
  };
  const analysis = Object.assign(
    {
      subjectBox: [0.05, 0.05, 0.95, 0.95],
      estimatedCols: W,
      estimatedRows: H,
      backgroundType: "pegboard",
      lightingCast: { kind: "neutral", aOffset: 0, bOffset: 0 },
      dominantColors: [
        { name: "黑", hex: "#111111", mardCode: "H7", weight: 0.5 },
      ],
      watermarkRegions: [],
      confidence: 0.9,
    },
    options.analysis ?? {},
  );
  return p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    const payload =
      name === "generate" ||
      name === "analyze" ||
      name === "patch" ||
      name === "test"
        ? r.request().postDataJSON()
        : null;
    if (payload && name === "generate") bodies.push(payload);
    if (payload && name === "analyze" && options.analyzeBodies)
      options.analyzeBodies.push(payload);
    if (payload && name === "patch" && options.patchBodies)
      options.patchBodies.push(payload);
    const caps = Object.assign(
      {},
      baseCaps,
      typeof options.caps === "function"
        ? options.caps(payload)
        : (options.caps ?? {}),
    );
    // Reuse the last image once the queue drains, so a test that only cares
    // about one draw does not have to supply two.
    const png = queue.length > 1 ? queue.shift() : queue[0];
    // `options.error` applies to generate only. Failing the connect step too
    // would stop the session from ever being established, and the test would
    // then be measuring the setup path instead of the repair path.
    if (name === "generate" && options.error)
      return r.fulfill({
        status: options.status ?? 200,
        json: { error: options.error },
      });
    if (name === "patch" && options.patchError)
      return r.fulfill({
        status: options.patchStatus ?? 502,
        json: { error: options.patchError },
      });
    await r.fulfill({
      status: 200,
      json:
        name === "options"
          ? {
              services: ["OpenAI"],
              providers: options.providers ?? undefined,
            }
          : name === "test"
            ? {
                token: "mock-token",
                capabilities: caps,
                visionModel:
                  typeof options.visionModel === "function"
                    ? options.visionModel(payload)
                    : (options.visionModel ?? "gpt-4o-mini"),
                model:
                  payload && typeof payload.model === "string"
                    ? payload.model
                    : "gpt-image-1",
              }
            : name === "analyze"
              ? { analysis }
              : name === "patch"
                ? {
                    patches:
                      typeof options.patches === "function"
                        ? options.patches(payload)
                        : (options.patches ?? []),
                    note: "",
                  }
                : name === "generate"
                  ? {
                      image: "data:image/png;base64," + png.toString("base64"),
                    }
                  : { ok: true },
    });
  });
}

// Drive 首页 -> 实拍还原 -> 8x8 -> confirm -> scan, leaving the dialog on its
// third step with a local draft to repair.
async function scanBoard(p) {
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  // Choosing a file jumps straight to the corner step, where the defaults do not
  // yet sit on the board. Without waiting for that step the scan would run off
  // the stale handles and recover a wrong-size draft (46 beads instead of 75).
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  return dialog;
}

async function scanWithVision(dialog) {
  await dialog.getByLabel("AI 辅助分析光照、水印和色盘").check();
  await btn(dialog, "开始还原").click();
}

async function openAdvancedTools(dialog) {
  const details = dialog.locator(".scan-advanced-tools");
  if (!(await details.evaluate((el) => el.open))) {
    await details.locator("summary").click();
  }
}

async function openCleanseFold(config) {
  const details = config.locator(".ai-optional-cleanse5");
  if (!(await details.evaluate((el) => el.open))) {
    await details.locator("summary").click();
  }
}

test.use({
  ...browserOptions,
  viewport: { width: 1024, height: 768 },
});

test.beforeEach(async ({ context, page }) => {
  await context.route("**/*", (r) => {
    const url = new URL(r.request().url());
    return url.origin !== origin ||
      url.pathname.startsWith("/api/archive") ||
      url.pathname.includes("cat.svg") ||
      url.pathname.endsWith("/generate") ||
      url.pathname.endsWith("/analyze") ||
      url.pathname.endsWith("/patch") ||
      url.pathname.endsWith("/pipeline")
      ? r.abort()
      : r.continue();
  });
  page.on("pageerror", (e) => {
    throw e;
  });
});

test("only-use-stocked-colours really restricts the recovered palette", async ({
  page: p,
}) => {
  // Seed a deliberately tiny stock: only H7 and A4. With the switch on, every
  // recovered bead must fold into one of those two, even though the photo has
  // eight distinct colours.
  await p.goto("/");
  await btn(p, "豆仓").click();
  await btn(p, "批量入库").click();
  await p.locator("textarea").fill("H7,86\nA4,86");
  await btn(p, "预览入库").click();
  await btn(p, "确认入库").click();
  await btn(p, "首页").click();

  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  await dialog.getByLabel("仅用豆仓有货色号").check();
  // The re-scan is debounced and the stats line also carries the bead count and
  // a low-confidence count, so target the whole line instead of a loose /2 色/
  // regex -- that regex happily matches "42 格" and would pass without proving
  // anything. The colour count is the 3rd field.
  await expect(dialog.locator(".scan-stats")).toContainText(
    `${BEADS} 颗　2 色`,
  );

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  const allowed = ["H7", "A4"].map((c) => Object.keys(palette).indexOf(c));
  const used = [...new Set(work.grid.filter((v) => v >= 0))].sort();
  expect(used).toEqual([...allowed].sort());
  expect(work.grid.filter((v) => v >= 0)).toHaveLength(BEADS);
});

test("photo recovery turns a board photo into an editable work with its rectified reference", async ({
  page: p,
}) => {
  await p.goto("/");
  await btn(p, "实拍还原").click();

  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await expect(dialog).toBeVisible();

  // Step 1: declare the board size first, because choosing a file jumps straight
  // to the corner step and unmounts this form. 8x8 is outside the presets,
  // which is the point -- the size is user-confirmed, not inferred.
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });

  // Step 2: the four handles already sit on the board because the fixture is
  // inset by the same 4% the handles default to. Confirm and scan.
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();

  // Step 3: the recovered chart must show every bead and every hole.
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  // Scoped to the stats line: the copy-paste spell block also names the grid
  // size, so an unscoped text query is ambiguous.
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);

  await btn(dialog, "进入像素编辑").click();

  // The work lands in the editor with the contract from the handoff doc.
  await expect(p).toHaveURL(/#work\//);
  await saved(p);
  await expect(p.locator(".paint5")).toBeVisible();

  const [work] = (await db(p)).works;
  expect(work.origin).toBe("实拍还原");
  expect(work.cfg.w).toBe(8);
  expect(work.cfg.h).toBe(8);
  expect(work.bw).toBe(8);
  expect(work.bh).toBe(8);
  expect(work.layer.scale).toBe(1);
  expect(work.layer.locked).toBe(true);
  expect(work.layer.beads).toBe(75);
  // The rectified photo becomes the reference layer, so the user can keep
  // comparing the chart against the real board while painting. In the live
  // session it is present -- the panel offers "更换垫图" rather than "关联垫图".
  // It is deliberately NOT written to IndexedDB: model.ts strips source/ref for
  // any work that has not opted into `keep`, which is the same privacy rule the
  // regular image path follows. Asserting that here keeps the rule honest.
  await expect(btn(p, "更换垫图")).toBeVisible();
  expect(work.ref).toBeUndefined();
  // Every cell matches the photo. This is the whole promise of the feature.
  expect(work.grid).toEqual(TRUTH_IDS);

  // The library filter picks the work up under its own origin.
  await p.getByRole("button", { name: "返回作品库" }).click();
  await expect(p.getByRole("heading", { name: "作品库" })).toBeVisible();
  await btn(p, "实拍还原").last().click();
  await expect(p.locator(".card5")).toHaveCount(1);
});

test("photo recovery fits a 390px viewport without horizontal scrolling", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  await btn(p, "实拍还原").click();

  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  // 390px is the hard constraint: no panel may push the dialog wider.
  const overflow = await dialog.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      inner: el.scrollWidth - Math.ceil(box.width),
    };
  });
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);

  // The "创作方式" group keeps its five buttons; photo recovery lives outside it.
  await btn(dialog, "关闭").click();
  await expect(
    p.getByRole("group", { name: "创作方式" }).getByRole("button"),
  ).toHaveCount(5);
});

// --- AI repair -------------------------------------------------------------------
//
// The repair flow is the answer to "the recovered draft does not look good": the
// local classifier stays conservative, the image model closes the gaps it could
// not prove, and the deterministic sampler re-reads the model's flat chart onto
// the board lattice. What these tests pin down is the *contract* around that,
// because that is where the real risk sits: the model must receive the rectified
// photo and the grid size, its result must actually replace the draft, and the
// user must be able to get the local reading back.

const BLACK_ID = Object.keys(palette).indexOf("H7");
const F5_ID = Object.keys(palette).indexOf("F5");

// A chart deliberately unlike the local reading: an 8x8 convex octagon (each
// corner bevelled by x+y<2 etc.) alternating H7 and F5 — 52 beads in 2 colours.
// Convex so `repairScannedGrid(fillNeighbours: 5)` leaves it exact, two-colour
// so the plausibility gate accepts it (a full-frame single-colour block is
// rejected as degenerate), and touching all four edges so trimming cannot crop
// it. Seeing 52 beads in 2 colours proves the AI grid *replaced* the 75-bead
// 8-colour local draft rather than being merged into it.
const REPAIR_CHART = [];
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const bevelled =
      x + y < 2 ||
      W - 1 - x + y < 2 ||
      x + (H - 1 - y) < 2 ||
      W - 1 - x + (H - 1 - y) < 2;
    REPAIR_CHART.push(bevelled ? -1 : (x + y) % 2 === 0 ? "H7" : "F5");
  }
}
const REPAIR_BEADS = REPAIR_CHART.filter((c) => c !== -1).length;
const REPAIR_STATS = `${REPAIR_BEADS} 颗　2 色`;

// An empty board. A model that returns this has lost the figure entirely, and
// the plausibility gate must refuse it rather than overwrite a good draft.
const BLANK = new Array(W * H).fill(-1);


async function chooseOccupancy(p) {
  const review = p.getByRole("dialog", {name:"核对增删格"});
  await expect(review).toBeVisible();
  await expect(review.getByRole("checkbox",{checked:true})).toHaveCount(0);
  const choices = await review.getByRole("checkbox").all();
  expect(choices.length).toBeGreaterThan(0);
  await review.getByRole("button", { name: /^全选增删/ }).click();
  await expect(review.getByRole("checkbox",{checked:true})).toHaveCount(choices.length);
  await btn(review,"应用所选改动").click();
}

test("AI repair replaces the draft with the model's chart and can be undone", async ({
  page: p,
}) => {
  const bodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), bodies);
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  // Before any repair: the local reading of the fixture, and no undo affordance.
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 修图")).toBeVisible();
  await expect(btn(dialog, "撤销修图")).toHaveCount(0);

  // Switch to full redraw to exercise the whole-board replacement branch.
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);

  // The model's chart is what the panel now shows. Asking for the grid size in
  // the prompt is load-bearing: without it the model returns a plausible chart at
  // the wrong resolution, which cannot be sampled back onto the lattice.
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  // Two draws are requested per repair so the better craft score can win.
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    expect(body.prompt).toContain(`${W} 列 × ${H} 行`);
    // The rectified photo travels with the prompt, so the model repairs *this*
    // board instead of being asked to draw a new subject.
    expect(body.image).toMatch(/^data:image\//);
    expect(body.confirm).toBe(true);
    // Negatives go as a separate field for vendors that accept one. A negative
    // prompt that is silently dropped is invisible in the output.
    expect(body.negativePrompt).toBeTruthy();
    expect(body.negativePrompt).toContain("文字");
    // Guidance must sit inside the band the gateway accepts, or the request is
    // rejected outright.
    expect(body.strength).toBeGreaterThanOrEqual(0.2);
    expect(body.strength).toBeLessThanOrEqual(0.9);
  }

  // The score line is what tells the user whether the repair helped at all.
  await expect(dialog.locator(".scan-stats")).toContainText("AI 修图后");
  await expect(btn(dialog, "再修一次")).toBeVisible();

  // Undo hands the local reading back before anything is committed.
  await btn(dialog, "撤销修图").click();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await expect(dialog.locator(".scan-stats")).not.toContainText("AI 修图后");
  await expect(btn(dialog, "撤销修图")).toHaveCount(0);

  // Re-apply, then commit: the saved work must carry the repaired grid.
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid.filter((v) => v >= 0)).toHaveLength(REPAIR_BEADS);
  expect([...new Set(work.grid.filter((v) => v >= 0))].sort()).toEqual(
    [BLACK_ID, F5_ID].sort(),
  );
});

test("the better of two model draws wins", async ({ page: p }) => {
  // A single draw fails unpredictably: the same prompt yields a clean chart on
  // one attempt and a redrawn character on the next. Sampling twice and keeping
  // the higher craft score is what makes the feature reliable without asking the
  // user to retry by hand.
  const bodies = [];
  // First draw is a blank board (unusable), second is the real chart.
  await mockAI(p, [flatChart(BLANK), flatChart(REPAIR_CHART)], bodies);
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);

  // The blank first draw must not win: the panel shows the solid chart.
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  expect(bodies).toHaveLength(2);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid.filter((v) => v >= 0)).toHaveLength(REPAIR_BEADS);
});

test("an unusable model result falls back instead of destroying the draft", async ({
  page: p,
}) => {
  // The plausibility gate exists because a redrawn or blanked chart can still
  // look like a chart. Shipping it would lose beads the local pass had right.
  const bodies = [];
  await mockAI(p, flatChart(BLANK), bodies);
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();

  // The local reading survives, and the UI explains why rather than pretending
  // the repair worked.
  await expect(dialog.getByRole("alert")).toContainText("保留本地识别结果");
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid).toEqual(TRUTH_IDS);
});

test("retuning retains accepted changes and can return to the previous revision", async ({
  page: p,
}) => {
  // Accepted changes survive local tuning until explicitly undone.
  const bodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), bodies);
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  const callsAfterRepair = bodies.length;

  await dialog.locator("#scan-sens").fill("80");

  await expect(dialog.locator(".scan-stats")).toContainText("AI 修图后");
  await expect(btn(dialog, "撤销修图")).toBeVisible();
  await btn(dialog, "撤销本次调整").click();
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await btn(dialog, "撤销修图").click();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  // The model is not called again by a slider move.
  expect(bodies).toHaveLength(callsAfterRepair);
});

test("a failing AI call reports the error and keeps the local draft usable", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    status: 429,
    error: "测试限流",
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();

  // The failure is surfaced, not swallowed, and it does not damage the draft that
  // was already recovered locally.
  await expect(dialog.getByRole("alert")).toContainText("测试限流");
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await expect(dialog.locator(".scan-stats")).not.toContainText("AI 修图后");

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid).toEqual(TRUTH_IDS);
});

test("vendors without a negative-prompt field get the negatives folded in", async ({
  page: p,
}) => {
  // Gemini has no negative_prompt field. Sending one is not an error -- it is
  // simply ignored -- so the negatives have to travel inside the prompt text or
  // the model never sees them and keeps drawing watermarks.
  const bodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), bodies, {
    caps: { negativePrompt: false },
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);

  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) {
    expect(body.negativePrompt).toBeUndefined();
    expect(body.prompt).toContain("避免出现");
    expect(body.prompt).toContain("文字");
  }
});

test("the no-key fallback hands over a prompt sized for this board", async ({
  page: p,
}) => {
  // The feature is not useful to someone without an API key unless the same
  // instructions can be run by hand, so the spell block is part of the product
  // rather than a convenience. It must also survive the 390px layout.
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  const dialog = await scanBoard(p);

  await dialog.locator(".scan-spell summary").click();
  const spell = dialog.getByLabel("外部生图咒语");
  await expect(spell).toBeVisible();

  const text = await spell.inputValue();
  // Grid size and the anti-beautify constraint are the two things a pasted
  // prompt cannot recover if it gets them wrong.
  expect(text).toContain("8 列 × 8 行");
  expect(text).toContain("不要美化");
  expect(text).toContain("正视角");

  // 390px is the hard constraint: the block must not push the dialog wider.
  const overflow = await dialog.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      inner: el.scrollWidth - Math.ceil(box.width),
    };
  });
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);
});

test("grid calibration decouples single-cell erase/paint from previewed global background calibration", async ({
  page: p,
}) => {
  await p.goto("/");
  const dialog = await scanBoard(p);
  const grid = dialog.locator(".scan-grid");
  const cells = grid.locator("span");

  // No pick mode: the grid must not intercept taps.
  await expect(grid).toHaveAttribute("data-picking", "false");

  // Single-cell erase (`点格擦空`) only clears the tapped cell with zero spillover.
  await dialog.getByRole("button", { name: /^点格擦空/ }).click();
  await expect(grid).toHaveAttribute("data-picking", "true");
  await cells.nth(1).click();
  await expect(
    dialog.getByRole("button", { name: "点格擦空（1）", exact: true }),
  ).toBeVisible();
  await expect(cells.nth(1)).toHaveAttribute("data-seed", "true");
  await expect(dialog.locator(".scan-stats")).toContainText(
    `${BEADS - 1} 颗`,
  );

  // Global background calibration previews impact before mutating the board.
  await dialog.getByRole("button", { name: /^吸取背景校准全盘/ }).click();
  await cells.nth(0).click();
  const preview = dialog.getByRole("region", { name: "背景校准预览确认" });
  await expect(preview).toContainText("以此格校准全盘背景将改变");
  await btn(preview, "应用全盘校准").click();
  await expect(
    dialog.getByRole("button", { name: "吸取背景校准全盘（1）", exact: true }),
  ).toBeVisible();

  await btn(dialog, "清除标定").click();
  await expect(
    dialog.getByRole("button", { name: "点格擦空（1）", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "吸取背景校准全盘（1）", exact: true }),
  ).toHaveCount(0);

  // Any MARD code can be used as a colour anchor, not only H1/H7.
  await dialog.getByLabel("校色锚点色号").selectOption("F5");
  await expect(
    dialog.getByRole("button", { name: /指认所选色 F5/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await cells.nth(1).click();
  await expect(cells.nth(1)).toHaveAttribute("data-anchor", "true");
});

test("local structural repair works without an API key and can be undone", async ({
  page: p,
}) => {
  await p.goto("/");
  const dialog = await scanBoard(p);
  await expect(btn(dialog, "本机结构修补")).toBeVisible();
  await btn(dialog, "本机结构修补").click();
  await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");
  await expect(btn(dialog, "撤销修补")).toBeVisible();
  await btn(dialog, "撤销修补").click();
  await expect(dialog.locator(".scan-stats")).not.toContainText("本机修补后");
});

test("AI repair asks for confirmation and sends nothing when cancelled", async ({
  page: p,
}) => {
  const bodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), bodies);
  await p.goto("/");
  await connectAI(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  p.once("dialog", (d) => d.dismiss());
  await btn(dialog, "AI 修图").click();
  await p.waitForTimeout(100);
  expect(bodies).toHaveLength(0);
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
});

test("board preset links bead spec and rotation updates dimensions", async ({
  page: p,
}) => {
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  const spec = dialog.getByRole("group", { name: "豆径规格" });

  await dialog.getByRole("button", { name: "52×52", exact: true }).click();
  await expect(
    spec.getByRole("button", { name: "2.6 mm", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "29×29", exact: true }).click();
  await expect(
    spec.getByRole("button", { name: "5 mm", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  const canvas = createCanvas(600, 400);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 600, 400);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "wide.png",
    mimeType: "image/png",
    buffer: canvas.toBuffer("image/png"),
  });
  await expect(dialog.getByText(/左上 \(24, 16\)/)).toBeVisible();
  await btn(dialog, "顺时针旋转 90°").click();
  await expect(dialog.getByText(/左上 \(16, 24\)/)).toBeVisible();
});

test("non-square board preview keeps the cols/rows aspect ratio", async ({
  page: p,
}) => {
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("12");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  const box = await dialog.locator(".scan-grid").boundingBox();
  expect(box.width / box.height).toBeCloseTo(8 / 12, 1);
});

test("re-scanning a multi-board work resets to the first board without crashing", async ({
  page: p,
}) => {
  await p.goto("/");
  let dialog = await scanBoard(p);
  await btn(dialog, "进入像素编辑").click();
  await saved(p);

  const flow = p.getByRole("group", { name: "作品流程" });
  await flow.getByRole("button", { name: "跟拼", exact: true }).click();
  await saved(p);
  await p.getByLabel("板宽").fill("4");
  await p.getByLabel("板宽").press("Enter");
  await p.getByLabel("板高").fill("4");
  await p.getByLabel("板高").press("Enter");
  await p.getByLabel("切换板").selectOption("3");
  await saved(p);

  await flow.getByRole("button", { name: "创作", exact: true }).click();
  await saved(p);
  await btn(p, "显示").click();
  await btn(p, "重新框选实拍照片").click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await btn(dialog, "进入像素编辑").click();
  await btn(dialog, "覆盖原作品").click();
  await saved(p);

  await flow.getByRole("button", { name: "跟拼", exact: true }).click();
  await expect(p.locator(".follow5")).toBeVisible();
  await expect(p.getByLabel("切换板")).toHaveValue("0");
});

test("default photo scan links 29×29 to 5 mm stock and saves the 5 mm spec", async ({
  page: p,
}) => {
  await p.goto("/");
  await p.evaluate(async () => {
    const m = await import("/src/studio/model.ts");
    const r = await import("/src/render/render.ts");
    const current = await m.readDB();
    const spec = "MARD · 5 mm";
    await m.commit(current.rev, {
      ...current,
      rev: current.rev + 1,
      stock: {
        ...current.stock,
        [m.stockKey(spec, r.codes.indexOf("H7"))]: 100,
        [m.stockKey(spec, r.codes.indexOf("A4"))]: 100,
      },
    });
  });
  await p.reload();
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  const presets = dialog.getByRole("group", { name: "板规" });
  await expect(
    presets.getByRole("button", { name: "29×29", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const spec = dialog.getByRole("group", { name: "豆径规格" });
  await expect(
    spec.getByRole("button", { name: "5 mm", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  await dialog.getByLabel("仅用豆仓有货色号").check();
  const stats = dialog.locator(".scan-stats");
  await expect
    .poll(async () => {
      const text = (await stats.textContent()) ?? "";
      const n = Number(text.match(/(\d+) 色/)?.[1] ?? 0);
      return n >= 1 && n <= 2;
    })
    .toBe(true);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.spec).toBe("MARD · 5 mm");
  const allowed = ["H7", "A4"].map((c) => Object.keys(palette).indexOf(c));
  const used = [...new Set(work.grid.filter((v) => v >= 0))];
  expect(used.length).toBeGreaterThan(0);
  for (const id of used) expect(allowed).toContain(id);
});

test("a failed AI repair keeps an existing local structural repair", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    status: 429,
    error: "测试限流",
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await btn(dialog, "本机结构修补").click();
  await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();
  await expect(dialog.getByRole("alert")).toContainText("测试限流");
  await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");
  await expect(btn(dialog, "撤销修补")).toBeVisible();
});

test("rotating after starting AI repair aborts the request without stale writes", async ({
  page: p,
}) => {
  const failed = [];
  p.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/studio/generate")) failed.push(request);
  });
  await p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    if (name === "options")
      return r.fulfill({ json: { services: ["OpenAI"] } });
    if (name === "test")
      return r.fulfill({
        json: {
          token: "mock-token",
          capabilities: {
            referenceImage: true,
            transparentBg: false,
            negativePrompt: true,
          },
        },
      });
    if (name === "generate") {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    return r.fulfill({ json: { ok: true } });
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();
  await expect(btn(dialog, "取消请求")).toBeVisible();
  await btn(dialog, "重放四角").click();
  await expect(
    dialog.getByRole("heading", { name: /对齐四个角/ }),
  ).toBeVisible();
  await btn(dialog, "顺时针旋转 90°").click();
  await expect
    .poll(() => failed.length, { timeout: 3000 })
    .toBeGreaterThanOrEqual(1);
  await p.waitForTimeout(200);
  await expect(
    dialog.getByRole("heading", { name: /对齐四个角/ }),
  ).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toHaveCount(0);
});

// --- new acceptance: dual modes, VLM analysis, overlay, offline loop ------

test("AC-07: dual photo modes and connecting AI inside the wizard keep the photo", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART));
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });

  const kinds = dialog.getByRole("group", { name: "实拍类型" });
  const wip = kinds.getByRole("button", {
    name: "还在钉板上（半成品）",
    exact: true,
  });
  const ironed = kinds.getByRole("button", {
    name: "已经熨烫好（成品）",
    exact: true,
  });
  await expect(wip).toHaveAttribute("aria-pressed", "true");
  await ironed.click();
  await expect(ironed).toHaveAttribute("aria-pressed", "true");
  await expect(wip).toHaveAttribute("aria-pressed", "false");
  await wip.click();
  await expect(wip).toHaveAttribute("aria-pressed", "true");

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  // Connecting from inside the wizard must not unmount it or lose alignment.
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await config.getByLabel("API Key").fill("mock-credential");
  await btn(config, "测试连接").click();
  await expect(config.getByText("已连接，本次会话有效期 30 分钟")).toBeVisible();
  await btn(config, "关闭").click();

  await expect(dialog.getByText(/已连接：/)).toBeVisible();
  await expect(dialog.getByRole("heading", { name: /对齐四个角/ })).toBeVisible();
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
});

test("AC-08: AI analysis confirms first and +/-1 relocks locally without another AI call", async ({
  page: p,
}) => {
  const analyzeBodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    analyzeBodies,
    analysis: {
      estimatedCols: 10,
      estimatedRows: 10,
      backgroundType: "grid_mat",
      dominantColors: [
        { name: "黑", hex: "#111111", mardCode: "H7", weight: 1 },
      ],
    },
  });
  await p.goto("/");
  await connectAI(p);

  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  p.once("dialog", (d) => d.dismiss());
  await scanWithVision(dialog);
  await p.waitForTimeout(100);
  expect(analyzeBodies).toHaveLength(0);
  await expect(
    dialog.getByRole("heading", { name: /对齐四个角/ }),
  ).toBeVisible();

  acceptDialogs(p);
  await scanWithVision(dialog);
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  expect(analyzeBodies).toHaveLength(1);
  expect(analyzeBodies[0].scanKind).toBe("pegboard_wip");
  expect(analyzeBodies[0].confirm).toBe(true);

  // Nudging rows/columns re-locks locally, no second paid call.
  await btn(dialog, "列 -1").click();
  await btn(dialog, "行 -1").click();
  await expect(dialog.locator(".scan-stats")).toContainText("7 × 7 格");
  expect(analyzeBodies).toHaveLength(1);
});

test("AC-09: overlay perspective slider, hold-to-see-original and zero leaked secrets", async ({
  page: p,
}) => {
  await p.goto("/");
  const dialog = await scanBoard(p);

  await btn(dialog, "叠图透视").click();
  const layer = dialog.locator(".scan-overlay-layer");
  await expect(layer).toBeVisible();

  const slider = dialog.getByLabel("叠图透明度");
  await slider.evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(el, "40");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect
    .poll(() => layer.evaluate((el) => getComputedStyle(el).opacity))
    .toBe("0.4");

  const hold = btn(dialog, "按住看原图");
  await hold.dispatchEvent("pointerdown");
  await expect
    .poll(() => layer.evaluate((el) => getComputedStyle(el).opacity))
    .toBe("0");
  await hold.dispatchEvent("pointerup");
  await expect
    .poll(() => layer.evaluate((el) => getComputedStyle(el).opacity))
    .toBe("0.4");

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const dump = JSON.stringify([
    await db(p),
    await p.evaluate(() => [
      Object.entries(localStorage),
      Object.entries(sessionStorage),
    ]),
  ]);
  expect(dump).not.toMatch(/mock-|data:image\//);
});

test("AC-10: no-key external flat chart import relocks on 390px without overflow", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  const dialog = await scanBoard(p);

  await dialog.locator(".scan-spell summary").click();
  await dialog
    .getByLabel("导入外部白底平涂图")
    .setInputFiles({
      name: "flat.png",
      mimeType: "image/png",
      buffer: paddedFlatChart(REPAIR_CHART, 12, 24),
    });
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);

  const overflow = await dialog.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      inner: el.scrollWidth - Math.ceil(box.width),
    };
  });
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);

  await btn(dialog, "撤销修图").click();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
});

// --- P1-02: request cancellation, sessionEpoch guard and import safety -------

// Slow studio mock: options/test/clear answer immediately, the named action
// stalls for 4s before aborting. Mirrors the real gateway being slow.
async function slowStudio(p, stalledName) {
  await p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    if (name === "options")
      return r.fulfill({ json: { services: ["OpenAI"] } });
    if (name === "test")
      return r.fulfill({
        json: {
          token: "mock-token",
          capabilities: {
            referenceImage: true,
            transparentBg: false,
            negativePrompt: true,
          },
          visionModel: "gpt-4o-mini",
        },
      });
    if (name === stalledName) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await r.abort("aborted").catch(() => {});
      return;
    }
    return r.fulfill({ json: { ok: true } });
  });
}

test("cancelling an in-flight AI analysis aborts it and keeps the corner step", async ({
  page: p,
}) => {
  const failed = [];
  p.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/studio/analyze")) failed.push(request);
  });
  await slowStudio(p, "analyze");
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);

  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  await scanWithVision(dialog);
  await expect(btn(dialog, "取消分析")).toBeVisible();
  await btn(dialog, "取消分析").click();

  await expect
    .poll(() => failed.length, { timeout: 3000 })
    .toBeGreaterThanOrEqual(1);
  await expect(
    dialog.getByRole("heading", { name: /对齐四个角/ }),
  ).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toHaveCount(0);
});

test("cancelling an in-flight AI repair aborts it and keeps the local draft", async ({
  page: p,
}) => {
  const failed = [];
  p.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/studio/generate")) failed.push(request);
  });
  await slowStudio(p, "generate");
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();
  await expect(btn(dialog, "取消请求")).toBeVisible();
  await btn(dialog, "取消请求").click();

  await expect
    .poll(() => failed.length, { timeout: 3000 })
    .toBeGreaterThanOrEqual(1);
  await expect(btn(dialog, "取消请求")).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toContainText("已取消等待");
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await expect(dialog.locator(".scan-stats")).not.toContainText("AI 修图后");
});

test("changing the AI session mid-repair discards the stale result", async ({
  page: p,
}) => {
  const failed = [];
  p.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/studio/generate")) failed.push(request);
  });
  await slowStudio(p, "generate");
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  await openAdvancedTools(dialog);
  await btn(dialog, "AI 修图").click();
  await expect(btn(dialog, "取消请求")).toBeVisible();

  // Open the config dialog and clear the connection: sessionEpoch advances, so
  // the in-flight repair belongs to a dead session and must not land.
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await btn(config, "清除配置").click();
  await expect(config.getByText("连接已清除")).toBeVisible();
  await btn(config, "关闭").click();

  await expect
    .poll(() => failed.length, { timeout: 3000 })
    .toBeGreaterThanOrEqual(1);
  await expect(btn(dialog, "取消请求")).toHaveCount(0);
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await expect(dialog.locator(".scan-stats")).not.toContainText("AI 修图后");
  await p.waitForTimeout(200);
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
});

test("importing an SVG as an external flat chart is rejected", async ({
  page: p,
}) => {
  await p.goto("/");
  const dialog = await scanBoard(p);

  await dialog.locator(".scan-spell summary").click();
  await dialog
    .getByLabel("导入外部白底平涂图")
    .setInputFiles({
      name: "evil.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#000"/></svg>',
      ),
    });
  await expect(dialog.getByRole("alert")).toContainText("不接受 SVG");
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
});

// --- Pure-vision (DeepSeek / Volcengine deepseek preset) -------------------

const VISION_ONLY_CAPS = {
  visionAnalyze: true,
  imageGenerate: false,
  referenceImage: false,
  transparentBg: false,
  negativePrompt: false,
  mode: "vision_only",
};

const EDIT_CAPS = {
  visionAnalyze: true,
  imageGenerate: true,
  referenceImage: true,
  transparentBg: false,
  negativePrompt: true,
  mode: "sync",
};

const DEEPSEEK_PROVIDER = {
  id: "DeepSeek",
  label: "DeepSeek 官方（V4.1-Flash 视觉分析）",
  visionOnly: true,
  defaultModel: "",
  defaultVisionModel: "deepseek-flash",
  allowCustomModel: true,
  models: [],
  visionModels: [
    { id: "deepseek-flash", label: "DeepSeek V4.1 Flash（官方多模态视觉）" },
    { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash（兼容别名）" },
  ],
};

const VOLCENGINE_PROVIDER = {
  id: "Volcengine",
  label: "火山方舟（豆包 Seedream / SeedEdit）",
  visionOnly: false,
  defaultModel: "doubao-seededit-3-0-i2i-250628",
  defaultVisionModel: "deepseek-v4-1-flash-261214",
  allowCustomModel: true,
  models: [
    {
      id: "doubao-seededit-3-0-i2i-250628",
      label: "豆包 SeedEdit 3.0（图生图修图）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "doubao-seedream-3-0-t2i-250415",
      label: "豆包 Seedream 3.0（可填 ep- 接入点）",
      referenceImage: false,
      transparentBg: false,
    },
  ],
  visionModels: [
    { id: "deepseek-v4-1-flash-261214", label: "DeepSeek V4.1 Flash（视觉分析，首推预设）" },
    { id: "doubao-seed-1-6-vision-250815", label: "豆包 Seed 1.6 视觉（视觉分析）" },
    { id: "doubao-1-5-vision-pro-32k-250115", label: "豆包视觉 Pro（视觉分析）" },
  ],
};

const OPENAI_PROVIDER = {
  id: "OpenAI",
  label: "OpenAI",
  visionOnly: false,
  defaultModel: "gpt-image-1",
  defaultVisionModel: "gpt-4o-mini",
  allowCustomModel: true,
  models: [
    {
      id: "gpt-image-1",
      label: "GPT Image 1（支持参考图 · 原生透明底）",
      referenceImage: true,
      transparentBg: true,
    },
  ],
  visionModels: [{ id: "gpt-4o-mini", label: "GPT-4o mini（视觉分析）" }],
};

async function connectInConfig(config, key) {
  await config.getByLabel("API Key").fill(key);
  await btn(config, "测试连接").click();
  await expect(config.getByText("已连接，本次会话有效期 30 分钟")).toBeVisible();
}

function overflowOf(dialog) {
  return dialog.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      doc: document.documentElement.scrollWidth - window.innerWidth,
      inner: el.scrollWidth - Math.ceil(box.width),
    };
  });
}

test("AC-07: AIConfigDialog puts vision first, hides image model for DeepSeek and offers one-click pure vision for Volcengine", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    providers: [DEEPSEEK_PROVIDER, VOLCENGINE_PROVIDER],
    caps: (payload) =>
      payload?.service === "DeepSeek" || !payload?.model
        ? VISION_ONLY_CAPS
        : EDIT_CAPS,
    visionModel: (payload) =>
      payload?.visionModel ||
      (payload?.service === "DeepSeek"
        ? "deepseek-flash"
        : "deepseek-v4-1-flash-261214"),
  });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });

  // DeepSeek is first in the provider list, so the default session switches to it.
  await expect(config.getByLabel("服务商")).toHaveValue("DeepSeek");
  await expect(config.getByLabel("视觉模型", { exact: true })).toHaveValue(
    "deepseek-flash",
  );
  await expect(config.locator(".ai-optional-cleanse5")).toHaveCount(0);
  await expect(config.getByLabel("模型", { exact: true })).toHaveCount(0);
  await expect(config.getByRole("group", { name: "预设模型" })).toHaveCount(0);
  await expect(config.getByText(/纯视觉分析服务/)).toBeVisible();
  await expect(config.getByText(/纯视觉分析模式/)).toBeVisible();

  // Switch to Volcengine: optional image cleanse fold is collapsed by default,
  // and when expanded, vision analysis group sits above the image model group.
  await config.getByLabel("服务商").selectOption("Volcengine");
  await expect(config.getByLabel("视觉模型", { exact: true })).toHaveValue(
    "deepseek-v4-1-flash-261214",
  );
  await expect(config.locator(".ai-optional-cleanse5")).not.toHaveAttribute(
    "open",
    "",
  );
  await openCleanseFold(config);
  await expect(config.getByLabel("模型", { exact: true })).toHaveValue(
    "doubao-seededit-3-0-i2i-250628",
  );
  const visionBox = await config
    .getByRole("group", { name: "预设视觉模型" })
    .boundingBox();
  const imageBox = await config
    .getByRole("group", { name: "预设模型" })
    .boundingBox();
  expect(visionBox.y).toBeLessThan(imageBox.y);

  // One-click pure vision is the first preset in the image model group.
  const imageGroup = config.getByRole("group", { name: "预设模型" });
  await expect(imageGroup.getByRole("button").first()).toHaveText(
    "仅视觉分析（不启用重绘）",
  );
  await btn(config, "仅视觉分析（不启用重绘）").click();
  await expect(config.getByLabel("模型", { exact: true })).toHaveValue("");
  await expect(config.getByText(/纯视觉分析模式/)).toBeVisible();

  await connectInConfig(config, "ark-mock-secret-123456");
  await btn(config, "关闭").click();
  await expect(
    dialog.getByText(
      /已连接：火山方舟.*视觉 deepseek-v4-1-flash-261214（纯视觉分析）/,
    ),
  ).toBeVisible();
});

test("AC-08: pure vision runs Stage A, disables AI repair and keeps local repair working", async ({
  page: p,
}) => {
  const generateBodies = [];
  const analyzeBodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), generateBodies, {
    providers: [DEEPSEEK_PROVIDER],
    analyzeBodies,
    analysis: {
      estimatedCols: 10,
      estimatedRows: 10,
      backgroundType: "grid_mat",
      dominantColors: [
        { name: "黑", hex: "#111111", mardCode: "H7", weight: 1 },
      ],
    },
    caps: VISION_ONLY_CAPS,
    visionModel: "deepseek-flash",
  });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await connectInConfig(config, "sk-mock-deepseek-123456");
  await btn(config, "关闭").click();
  await expect(
    dialog.getByText(/已连接：DeepSeek 官方.*视觉 deepseek-flash（纯视觉分析）/),
  ).toBeVisible();

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  acceptDialogs(p);
  await scanWithVision(dialog);
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  expect(analyzeBodies).toHaveLength(1);

  await expect(btn(dialog, "AI 深度还原")).toBeEnabled();
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 修图")).toBeDisabled();
  await expect(
    dialog.getByText(
      "当前连接为纯视觉模型，已完成光照、水印和配色分析；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini",
    ),
  ).toBeVisible();

  await btn(dialog, "本机结构修补").click();
  await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");
  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  expect(generateBodies).toHaveLength(0);
});

test("AC-09: switching from pure vision to an image-capable session unlocks AI repair without losing the draft", async ({
  page: p,
}) => {
  const bodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), bodies, {
    providers: [DEEPSEEK_PROVIDER, OPENAI_PROVIDER],
    caps: (payload) =>
      payload?.service === "DeepSeek" ? VISION_ONLY_CAPS : EDIT_CAPS,
    visionModel: (payload) =>
      payload?.service === "DeepSeek"
        ? "deepseek-flash"
        : payload?.visionModel || "gpt-4o-mini",
  });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  let config = p.getByRole("dialog", { name: "AI 服务设置" });
  await config.getByLabel("服务商").selectOption("DeepSeek");
  await connectInConfig(config, "sk-mock-deepseek-123456");
  await btn(config, "关闭").click();

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 修图")).toBeDisabled();
  await expect(
    dialog.getByText(
      "当前连接为纯视觉模型，可点击「AI 视觉精校」完成光照、水印和配色分析；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini",
    ),
  ).toBeVisible();

  await btn(dialog, "配置 AI 服务").click();
  config = p.getByRole("dialog", { name: "AI 服务设置" });
  await config.getByLabel("服务商").selectOption("OpenAI");
  await openCleanseFold(config);
  await expect(config.getByLabel("模型", { exact: true })).toHaveValue(
    "gpt-image-1",
  );
  await connectInConfig(config, "sk-mock-openai-123456");
  await btn(config, "关闭").click();

  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  await expect(btn(dialog, "AI 修图")).toBeEnabled();
  acceptDialogs(p);
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  expect(bodies).toHaveLength(2);
});

test("AC-10: pure-vision config and board dialogs fit 390px with no persisted secrets or images", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    providers: [DEEPSEEK_PROVIDER, VOLCENGINE_PROVIDER],
    caps: VISION_ONLY_CAPS,
    visionModel: (payload) =>
      payload?.visionModel || "deepseek-v4-1-flash-261214",
  });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });

  let overflow = await overflowOf(config);
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);

  await config.getByLabel("服务商").selectOption("Volcengine");
  await openCleanseFold(config);
  await btn(config, "仅视觉分析（不启用重绘）").click();
  overflow = await overflowOf(config);
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);

  await connectInConfig(config, "mock-secret-123456");
  await btn(config, "关闭").click();

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  overflow = await overflowOf(dialog);
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.inner).toBeLessThanOrEqual(1);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const dump = JSON.stringify([
    await db(p),
    await p.evaluate(() => [
      Object.entries(localStorage),
      Object.entries(sessionStorage),
    ]),
  ]);
  expect(dump).not.toMatch(/mock-secret|data:image\//);
});

const boardFile = { name: "board.png", mimeType: "image/png", buffer: photo() };

for (const change of ["改尺寸", "扣库后改规格", "未扣库改规格"]) {
  test("重扫继承尺寸并保护旧稿 · " + change, async ({ page: p }) => {
    await p.goto("/");
    const first = await scanBoard(p);
    await btn(first, "进入像素编辑").click();
    await saved(p);
    await p.evaluate(async (spent) => {
      const m = await import("/src/studio/model.ts");
      const d = await m.readDB();
      const w = d.works[0];
      const i = w.grid.findIndex(v => v >= 0);
      const id = w.grid[i];
      w.done = [i];
      w.ready = [id];
      w.history = [{ time: 1, grid: Array(64).fill(-1) }];
      if (spent) {
        const key = m.stockKey(w.spec, id);
        d.stock[key] = 2;
        await m.commit(d.rev, { ...m.ledger(d, "扣库", { [key]: -1 }, w.batch), rev: d.rev + 1 });
      } else await m.commit(d.rev, { ...d, rev: d.rev + 1 });
    }, change !== "未扣库改规格");
    await p.reload();
    const before = await db(p);
    const old = before.works[0];
    await btn(p, "显示").click();
    await btn(p, "重新框选实拍照片").click();
    const dialog = p.getByRole("dialog", { name: "实拍还原" });
    await expect(dialog.getByLabel("宽（格）")).toHaveValue("8");
    await expect(dialog.getByLabel("高（格）")).toHaveValue("8");
    await expect(btn(dialog, "2.6 mm")).toHaveAttribute("aria-pressed", "true");
    if (change === "改尺寸") await dialog.getByLabel("宽（格）").fill("9");
    else await btn(dialog, "5 mm").click();
    await dialog.locator('input[type=file]').setInputFiles(boardFile);
    await btn(dialog, "开始还原").click();
    await btn(dialog, "进入像素编辑").click();
    if (change === "未扣库改规格") {
      await btn(dialog, "覆盖原作品").click();
    }
    await saved(p);
    await p.reload();
    const after = await db(p);
    expect(after.logs).toEqual(before.logs);
    if (change === "未扣库改规格") {
      expect(after.works).toHaveLength(1);
      expect(after.works[0]).toMatchObject({ id: old.id, spec: "MARD · 5 mm", ready: [] });
    } else {
      expect(after.works).toHaveLength(2);
      expect(after.works.find(w => w.id === old.id)).toEqual(old);
      expect(after.works[0].batch).not.toBe(old.batch);
      expect(after.works[0].id).not.toBe(old.id);
      expect(after.works[0].cfg.w).toBe(change === "改尺寸" ? 9 : 8);
      if (change !== "改尺寸") expect(after.works[0].spec).toBe("MARD · 5 mm");
    }
  });
}

test("对齐重绘、拒绝小数格数和退化四角", async ({ page: p }) => {
  await p.goto("/");
  const dialog = await scanBoard(p);
  const canvas = dialog.locator(".scan-photo");
  const painted = () => canvas.evaluate(c => c.getContext("2d").getImageData(10, 10, 1, 1).data[3]);
  await btn(dialog, "重放四角").click();
  await expect.poll(painted).toBe(255);
  await btn(dialog, "上一步").click();
  await dialog.getByLabel("高（格）").fill("4.5");
  await expect(dialog.getByRole("alert")).toContainText("整数");
  await expect(btn(dialog, "继续对齐已上传照片")).toBeDisabled();
  await dialog.getByLabel("高（格）").fill("8");
  await btn(dialog, "继续对齐已上传照片").click();
  await expect.poll(painted).toBe(255);
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  await p.mouse.move(box.x + box.width * .04, box.y + box.height * .04);
  await p.mouse.down();
  await p.mouse.move(box.x + box.width * .97, box.y + box.height * .05, { steps: 5 });
  await p.mouse.up();
  await expect(dialog.getByRole("alert")).toContainText("四角");
  await expect(btn(dialog, "开始还原")).toBeDisabled();
  await expect.poll(painted).toBe(255);
});

for (const [status, message] of [[0, ""], [401, "会话已失效"], [429, "限流"], [422, "模型拒绝"], [200, "有效的分析结果"]]) {
  test("未配置或 AI 异常仍保留本机底稿 " + status, async ({ page: p }) => {
    await mockAI(p, flatChart(REPAIR_CHART));
    await p.goto("/");
    if (status) await connectAI(p);
    acceptDialogs(p);
    let calls = 0;
    await p.route("**/api/studio/analyze", r => {
      calls++;
      return r.fulfill({status: status || 500, json: status === 200 ? {analysis:{}} : {error:message}});
    });
    const dialog = await scanBoard(p);
    const stats = await dialog.locator(".scan-stats").textContent();
    expect(calls).toBe(0);
    await btn(dialog, "重放四角").click();
    if (status) {
      await scanWithVision(dialog);
      await expect(dialog.getByRole("alert").filter({hasText:"保留本机"})).toContainText(message);
    } else {
      await expect(dialog.getByLabel(/AI 辅助分析/)).toHaveCount(0);
      await btn(dialog, "开始还原").click();
    }
    await expect(dialog.locator(".scan-stats")).toHaveText(stats);
    expect(calls).toBe(status ? 1 : 0);
  });
}

test("迟到的 401 不能清除重连后的会话，即使模拟 token 相同", async ({ page: p }) => {
  await mockAI(p, flatChart(REPAIR_CHART));
  await p.goto("/");
  await connectAI(p);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await p.route("**/api/studio/analyze", async r => {
    await wait;
    await r.fulfill({ status: 401, json: { error: "旧请求" } });
  });
  const sent = p.waitForRequest("**/api/studio/analyze");
  const pending = p.evaluate(async () => {
    const { callAI } = await import("/src/studio/AI.tsx");
    return callAI("analyze", {}).then(() => false, () => true);
  });
  await sent;
  await connectAI(p);
  release();
  expect(await pending).toBe(true);
  await btn(p, "实拍还原").click();
  await expect(p.locator(".scan-ai-bar")).toContainText("已连接");
});

test("纯文生图模型不能进行参考图改绘", async ({ page: p }) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], { caps: { imageGenerate: true, referenceImage: false } });
  await p.goto("/");
  await connectAI(p);
  const dialog = await scanBoard(p);
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 修图")).toBeDisabled();
  await expect(btn(dialog, "AI 修图")).toHaveAttribute("title", /不支持参考图/);
  await expect(dialog.getByText(/不支持参考图/)).toBeVisible();
});

for (const change of ["角点", "格数", "灵敏度", "限色", "本机修补"]) {
  test("修改" + change + "后慢速 AI 响应不落地", async ({ page: p }) => {
    await mockAI(p, flatChart(REPAIR_CHART));
    await p.goto("/");
    await connectAI(p);
    acceptDialogs(p);
    const dialog = await scanBoard(p);
    const analyze = change === "角点" || change === "格数";
    if (analyze) await btn(dialog, "重放四角").click();
    else await openAdvancedTools(dialog);
    await p.evaluate(({ action, image }) => {
      const send = window.fetch;
      window.fetch = async (url, opts) => {
        if (!String(url).endsWith("/" + action)) return send(url, opts);
        window.signal = opts.signal;
        await new Promise(resolve => { window.deliver = resolve; });
        return Response.json({ analysis: { estimatedCols: 20, estimatedRows: 21 }, image });
      };
    }, { action: analyze ? "analyze" : "generate", image: "data:image/png;base64," + flatChart(REPAIR_CHART).toString("base64") });
    if (analyze) await scanWithVision(dialog);
    else await btn(dialog, "AI 修图").click();
    await p.waitForFunction(() => !!window.deliver);
    if (change === "格数") await btn(dialog, "列 +1").click();
    if (change === "角点") {
      const canvas = dialog.locator(".scan-photo");
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      await p.mouse.move(box.x + .04 * box.width, box.y + .04 * box.height);
      await p.mouse.down();
      await p.mouse.move(box.x + .1 * box.width, box.y + .1 * box.height, { steps: 4 });
      await p.mouse.up();
    }
    if (change === "灵敏度") await dialog.locator("#scan-sens").fill("78");
    if (change === "限色") await dialog.getByLabel("限色归并到 12 色").check();
    if (change === "本机修补") await btn(dialog, "本机结构修补").click();
    expect(await p.evaluate(() => {
      window.deliver();
      return window.signal.aborted;
    })).toBe(true);
    if (analyze) {
      await dialog.getByLabel(/AI 辅助分析/).uncheck();
      await btn(dialog, "开始还原").click();
    }
    await expect(dialog.locator(".scan-stats")).toContainText(change === "格数" ? "9 × 8" : "8 × 8");
    await expect(dialog.locator(".scan-stats")).not.toContainText("AI 修图后");
    if (change === "本机修补") await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");
  });
}

test("选图乱序仅采用最后的图片并关闭两个位图", async ({ page: p }) => {
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await p.evaluate(() => {
    window.closedImages = [];
    window.decodes = {};
    window.createImageBitmap = file => new Promise(resolve => {
      window.decodes[file.name] = () => {
        const image = document.createElement("canvas");
        image.width = image.height = file.name === "old.png" ? 300 : 500;
        image.close = () => window.closedImages.push(file.name);
        resolve(image);
      };
    });
  });
  for (const name of ["old.png", "new.png"])
    await dialog.locator("input[type=file]").setInputFiles({ ...boardFile, name });
  await p.evaluate(() => window.decodes["new.png"]());
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await p.evaluate(() => window.decodes["old.png"]());
  await expect.poll(() => p.evaluate(() => window.closedImages)).toEqual(["new.png", "old.png"]);
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
});

test("外部导图等待期间调参不会覆盖新的本机修补", async ({ page: p }) => {
  await p.goto("/");
  const dialog = await scanBoard(p);
  await dialog.locator(".scan-spell summary").click();
  await p.evaluate(() => {
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      window.finishImport = () => new Promise(resolve => {
        this.addEventListener("loadend", resolve, { once: true });
        read.call(this, file);
      });
    };
  });
  await dialog.getByLabel("导入外部白底平涂图").setInputFiles({
    ...boardFile, buffer: flatChart(REPAIR_CHART),
  });
  await expect(dialog.getByText("正在落格…")).toBeVisible();
  await dialog.getByLabel("限色归并到 12 色").check();
  await btn(dialog, "本机结构修补").click();
  await p.evaluate(async () => {
    await window.finishImport();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(dialog.locator(".scan-stats")).toContainText("本机修补后");
  await expect(dialog.getByText("正在落格…")).toHaveCount(0);
});

// --- grid-quick-edit v4 acceptance suite (AC-01 .. AC-07) ------------------

test("AC-01 & AC-02: shared GridSizeBar, safe mid-typing draft, OrthoGridCalibrator drag/pan/loupes, and 390px zero overflow", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.locator("input[type=file]").setInputFiles(boardFile);
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  // Step 2 mounts shared GridSizeBar: switch to 78×78 and verify dense canvas + zero overflow
  await btn(dialog, "78×78").click();
  await expect(dialog.getByLabel("列数")).toHaveValue("78");
  await expect(dialog.getByLabel("行数")).toHaveValue("78");
  let over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  // Switch Step 2 into flat orthographic calibration view with corner-pair 5×5 split loupes
  await btn(dialog, "正视角调网格").click();
  const stage = dialog.getByRole("group", { name: "正视角网格校准预览" });
  await expect(stage).toBeVisible();
  await expect(dialog.getByLabel("左上角校格放大镜")).toBeVisible();
  await expect(dialog.getByLabel("右下角校格放大镜")).toBeVisible();
  over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  // Drag left boundary line directly on the ortho stage and verify two-way slider sync
  await stage.scrollIntoViewIfNeeded();
  const sbox = await stage.boundingBox();
  await p.mouse.move(sbox.x + 2, sbox.y + sbox.height * 0.65);
  await p.mouse.down();
  await p.mouse.move(sbox.x + sbox.width * 0.1, sbox.y + sbox.height * 0.65, {
    steps: 5,
  });
  await p.mouse.up();
  const leftAfterEdge = Number(
    await dialog.getByLabel("左边界").inputValue(),
  );
  expect(leftAfterEdge).toBeGreaterThan(5);

  // Drag inside the grid to pan phase while keeping span constant
  await p.mouse.move(sbox.x + sbox.width * 0.5, sbox.y + sbox.height * 0.5);
  await p.mouse.down();
  await p.mouse.move(sbox.x + sbox.width * 0.55, sbox.y + sbox.height * 0.55, {
    steps: 4,
  });
  await p.mouse.up();
  const leftAfterPan = Number(await dialog.getByLabel("左边界").inputValue());
  expect(leftAfterPan).toBeGreaterThan(leftAfterEdge);

  await btn(dialog, "重置边界").click();
  await expect(dialog.getByLabel("左边界")).toHaveValue("0");

  // Type 8×8 via GridSizeBar and enter Step 3
  await dialog.getByLabel("列数").fill("8");
  await dialog.getByLabel("列数").press("Enter");
  await dialog.getByLabel("行数").fill("8");
  await dialog.getByLabel("行数").press("Enter");
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");

  // Negative typing guard: clearing to "" or typing single digit "7" mid-way must not jump to 4 or crash
  const colInput = dialog.getByLabel("列数");
  await colInput.focus();
  await colInput.fill("");
  await expect(colInput).toHaveValue("");
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  await colInput.fill("7");
  await expect(colInput).toHaveValue("7");
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  await colInput.fill("");
  await colInput.blur();
  await expect(colInput).toHaveValue("8");

  // Out-of-range clamping, ×2 / ÷2 harmonic buttons, and 宽高同步
  await colInput.fill("999");
  await colInput.press("Enter");
  await expect(dialog.locator(".scan-stats")).toContainText("128 × 8 格");
  await colInput.fill("1");
  await colInput.press("Enter");
  await expect(dialog.locator(".scan-stats")).toContainText("4 × 8 格");
  await btn(dialog, "×2 细分").click();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 16 格");
  await btn(dialog, "÷2").click();
  await expect(dialog.locator(".scan-stats")).toContainText("4 × 8 格");

  await btn(dialog, "宽高同步").click();
  await colInput.fill("8");
  await colInput.press("Enter");
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");

  // Overlay gridlines visible by default and toggleable without blocking 390px layout
  await expect(dialog.locator(".scan-overlay-gridlines")).toBeVisible();
  await btn(dialog, "网格线").click();
  await expect(dialog.locator(".scan-overlay-gridlines")).toHaveCount(0);
  await btn(dialog, "网格线").click();
  await expect(dialog.locator(".scan-overlay-gridlines")).toBeVisible();

  over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);
});

test("AC-04, AC-05, AC-06 & AC-07: opt-in vision, untouched hint omission, harmonic coarse-grid reconcile, palette spotlight/remove/legendCodes, and manual inpaint box", async ({
  page: p,
}) => {
  const analyzeBodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    analyzeBodies,
    analysis: {
      // Simulate VLM fooled by a 2x2 coarse grid on the 8x8 board -> returns 4x4
      estimatedCols: 4,
      estimatedRows: 4,
      estimatedColorCount: 6,
      backgroundType: "grid_mat",
      dominantColors: [
        { name: "黑", hex: "#111111", mardCode: "H7", weight: 0.4 },
        { name: "红", hex: "#e10328", mardCode: "F5", weight: 0.4 },
      ],
      watermarkRegions: [],
    },
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);

  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  // Upload directly WITHOUT touching Step 1 default 29×29
  await dialog.locator("input[type=file]").setInputFiles(boardFile);
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  // Connected users still start locally unless they opt in.
  await expect(dialog.getByLabel(/AI 辅助分析/)).not.toBeChecked();
  await expect(btn(dialog, "开始还原")).toHaveClass(/solid5/);
  await scanWithVision(dialog);
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  // Untouched default 29×29 must NOT be sent as anchoring hintCols/hintRows
  expect(analyzeBodies).toHaveLength(1);
  expect(analyzeBodies[0].hintCols).toBeUndefined();
  expect(analyzeBodies[0].hintRows).toBeUndefined();

  // Harmonic 2x2 coarse estimate (4x4) is auto-reconciled to 8x8 with one-click revert
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  await expect(dialog.locator(".scan-reconcile-bar")).toContainText(
    "已自动细分为 8×8 单豆格",
  );
  await btn(dialog, "切回 AI 原始估值 4×4").click();
  await expect(dialog.locator(".scan-stats")).toContainText("4 × 4 格");
  await btn(dialog, "细分为高频单豆 8×8").click();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格");
  expect(analyzeBodies).toHaveLength(1);

  // Lock confirmed MARD code pool via pindou-style legendCodes input (with unknown code ZZ99)
  await dialog.getByLabel("限定色号池").fill("H7 F5 A4 ZZ99");
  await btn(dialog, "锁定色号串").click();
  await expect(dialog.getByText(/已忽略未识别色号：ZZ99/)).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText("3 色");

  // Spotlight pin highlights target colour cells and dims others; removing clears spotlight & remaps
  await btn(dialog, "定位色号 A4").click();
  await expect(dialog.locator(".scan-grid")).toHaveAttribute(
    "data-spotlight",
    "true",
  );
  expect(
    await dialog.locator(".scan-grid > span.spot-hit").count(),
  ).toBeGreaterThan(0);
  expect(
    await dialog.locator(".scan-grid > span.spot-dim").count(),
  ).toBeGreaterThan(0);

  await btn(dialog, "剔除色号 A4").click();
  await expect(dialog.locator(".scan-grid")).not.toHaveAttribute(
    "data-spotlight",
    "true",
  );
  await expect(dialog.locator(".scan-stats")).toContainText("2 色");

  // Manual offline inpaint box selection, undo and clear
  await dialog.getByRole("button", { name: /框选去水印\/反光/ }).click();
  const inpaintSvg = dialog.locator(".scan-inpaint-layer");
  await inpaintSvg.scrollIntoViewIfNeeded();
  const ibox = await inpaintSvg.boundingBox();
  await p.mouse.move(ibox.x + ibox.width * 0.2, ibox.y + ibox.height * 0.2);
  await p.mouse.down();
  await p.mouse.move(ibox.x + ibox.width * 0.55, ibox.y + ibox.height * 0.5, {
    steps: 4,
  });
  await p.mouse.up();
  await expect(
    dialog.getByRole("button", { name: "框选去水印/反光（1）" }),
  ).toBeVisible();
  await expect(btn(dialog, "撤销选框")).toBeVisible();
  await btn(dialog, "清空去污框").click();
  await expect(btn(dialog, "撤销选框")).toHaveCount(0);
  expect(analyzeBodies).toHaveLength(1);
});

// --- scan-ux-and-repair v2 acceptance suite (AC-01 .. AC-07) ---------------

test("AC-01 & AC-02: dual-column constant stage on desktop, unscoped wide5 isolation, and 390px segmented group switching with zero overflow", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 1200, height: 800 });
  await p.goto("/");

  // Negative check: non-BoardScan wide dialog (`图片转图`) keeps `<= 960px` width
  await btn(p, "图片转图").click();
  const newWorkDialog = p.getByRole("dialog", { name: "图片转图" });
  const newWorkBox = await newWorkDialog.boundingBox();
  expect(newWorkBox.width).toBeLessThanOrEqual(961);
  await btn(newWorkDialog, "关闭").click();

  // BoardScan widens on >= 860px and renders left constant stage + right scrollable drawer
  const dialog = await scanBoard(p);
  const scanBox = await dialog.boundingBox();
  expect(scanBox.width).toBeGreaterThan(980);
  await expect(dialog.locator(".scan-stats")).toHaveCount(1);

  const stageCol = dialog.locator(".scan-col-stage");
  const controlsCol = dialog.locator(".scan-col-controls");
  const scrollPane = dialog.locator(".scan-controls-scroll");
  const beforeStageBox = await stageCol.boundingBox();
  const controlsBox = await controlsCol.boundingBox();
  expect(beforeStageBox.x).toBeLessThan(controlsBox.x);

  // Scroll right drawer all the way down: left stage stays 100% motionless in viewport
  await scrollPane.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const afterStageBox = await stageCol.boundingBox();
  expect(Math.abs(afterStageBox.y - beforeStageBox.y)).toBeLessThanOrEqual(1);
  expect(afterStageBox.y).toBeGreaterThanOrEqual(0);
  expect(afterStageBox.y + afterStageBox.height).toBeLessThanOrEqual(800);

  // Non-square 8x12 check across `并排对照` (compare) and `只看豆稿` (grid) on desktop:
  // `.scan-compare .scan-grid` must never collapse to 0x0 and must keep exact 8/12 aspect ratio
  await dialog.getByLabel("行数").fill("12");
  await dialog.getByLabel("行数").press("Enter");
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 12 格");

  for (const modeLabel of ["并排对照", "只看豆稿"]) {
    await btn(dialog, modeLabel).click();
    const gBox = await dialog.locator(".scan-compare .scan-grid").boundingBox();
    expect(gBox).not.toBeNull();
    expect(gBox.width).toBeGreaterThan(80);
    expect(gBox.height).toBeGreaterThan(80);
    expect(Math.abs(gBox.width / gBox.height - 8 / 12)).toBeLessThan(0.05);
  }
  await btn(dialog, "叠图透视").click();

  // Narrow 390x844 segmented quick-switch tabs (`全部展开` default -> `①` / `②` / `③`)
  // plus `并排对照` / `只看豆稿` non-collapse & aspect verification at 390x844
  await p.setViewportSize({ width: 390, height: 844 });
  for (const modeLabel of ["并排对照", "只看豆稿"]) {
    await btn(dialog, modeLabel).click();
    const gBox = await dialog.locator(".scan-compare .scan-grid").boundingBox();
    expect(gBox).not.toBeNull();
    expect(gBox.width).toBeGreaterThan(80);
    expect(gBox.height).toBeGreaterThan(80);
    expect(Math.abs(gBox.width / gBox.height - 8 / 12)).toBeLessThan(0.05);
    const overMode = await overflowOf(dialog);
    expect(overMode.doc).toBeLessThanOrEqual(1);
    expect(overMode.inner).toBeLessThanOrEqual(1);
  }
  await btn(dialog, "叠图透视").click();

  const tabs = dialog.getByRole("group", { name: "精修工具分组" });
  await expect(tabs).toBeVisible();
  await expect(
    tabs.getByRole("button", { name: "全部展开", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  await tabs.getByRole("button", { name: "③ 智能精修", exact: true }).click();
  await expect(btn(dialog, "AI 深度还原")).toBeVisible();
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 补丁精修")).toBeVisible();
  await expect(dialog.getByLabel("列数")).toBeHidden();
  await expect(dialog.getByLabel("限定色号池")).toBeHidden();
  let over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  await tabs.getByRole("button", { name: "① 网格尺寸", exact: true }).click();
  await expect(dialog.getByLabel("列数")).toBeVisible();
  await expect(btn(dialog, "AI 深度还原")).toBeHidden();
  await expect(btn(dialog, "AI 补丁精修")).toBeHidden();
  over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  await tabs.getByRole("button", { name: "全部展开", exact: true }).click();
  await expect(dialog.getByLabel("列数")).toBeVisible();
  await expect(btn(dialog, "AI 深度还原")).toBeVisible();
  await expect(btn(dialog, "AI 补丁精修")).toBeVisible();
});

test("AC-01, AC-03, AC-04 & AC-05: pure-vision VLM Grid Patch locks high-confidence & manual anchors, enforces confirmed palette, and supports before/after diff highlight", async ({
  page: p,
}) => {
  const patchBodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    providers: [DEEPSEEK_PROVIDER],
    caps: VISION_ONLY_CAPS,
    visionModel: "deepseek-flash",
    patchBodies,
    patches: [
      { col: 3, row: 2, mardCode: "F5" }, // index 10: interior hole -> suspect, should apply!
      { col: 1, row: 1, mardCode: "F5" }, // index 0: manual emptySeed -> locked, must skip!
      { col: 2, row: 1, mardCode: "A4" }, // index 1: manual H7 anchor -> locked, must skip!
    ],
  });

  await p.goto("/");
  await btn(p, "实拍还原").click();
  let dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await connectInConfig(config, "sk-deepseek-patch-test-123456");
  await btn(config, "关闭").click();
  await btn(dialog, "关闭").click();

  dialog = await scanBoard(p);

  // Pure-vision session enables primary `AI 深度还原` AND `AI 补丁精修`, while disabling image redraw `AI 修图`!
  await expect(btn(dialog, "AI 深度还原")).toBeEnabled();
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "AI 修图")).toBeDisabled();
  await expect(btn(dialog, "AI 补丁精修")).toBeEnabled();
  await expect(
    dialog.getByRole("button", { name: "局部受控精修", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  // Lock confirmed palette to `H7 F5 A4`
  await dialog.getByLabel("限定色号池").fill("H7 F5 A4");
  await btn(dialog, "锁定色号串").click();

  // Calibrate cell 0 as manual empty and cell 1 as H7 anchor -> must never be overwritten!
  const cells = dialog.locator(".scan-grid > span");
  await dialog.getByRole("button", { name: /^点格擦空/ }).click();
  await cells.nth(0).click();
  await dialog.getByRole("button", { name: "指认黑豆 H7", exact: true }).click();
  await cells.nth(1).click();
  await dialog.getByRole("button", { name: "指认黑豆 H7", exact: true }).click();

  // Dismiss confirmation -> sends zero patch requests
  p.once("dialog", (d) => d.dismiss());
  await btn(dialog, "AI 补丁精修").click();
  await p.waitForTimeout(80);
  expect(patchBodies).toHaveLength(0);

  // Accept confirmation -> applies suspect cell (3,2) while protecting manual anchors (1,1) & (2,1)
  acceptDialogs(p);
  await btn(dialog, "AI 补丁精修").click();
  await chooseOccupancy(p);

  await expect(dialog.locator(".scan-stats")).toContainText("AI 补丁精修后");
  expect(patchBodies).toHaveLength(1);
  expect(patchBodies[0].cols).toBe(8);
  expect(patchBodies[0].rows).toBe(8);
  expect(patchBodies[0].warpedImage).toMatch(/^data:image\//);
  expect(patchBodies[0].draftImage).toMatch(/^data:image\//);
  expect(patchBodies[0].allowedPalette.map((x) => x.code).sort()).toEqual([
    "A4",
    "F5",
    "H7",
  ]);

  // Stage diff bar shows exact 1 changed cell with `.diff-hit` highlight
  const diffToggle = dialog.getByRole("button", {
    name: "高亮改动格（1 格）",
    exact: true,
  });
  await expect(diffToggle).toBeVisible();
  await expect(dialog.locator(".scan-grid > span.diff-hit")).toHaveCount(1);

  // Toggle `对比修前`: stage previews before state, yet `进入像素编辑` still commits the patched draft!
  await btn(dialog, "对比修前").click();
  await expect(dialog.locator(".scan-grid > span.diff-hit")).toHaveCount(0);

  await btn(dialog, "进入像素编辑").click();
  await btn(p.getByRole("dialog",{name:"核对将保存的修后稿"}), "确认保存修后稿").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid[10]).toBe(F5_ID);
  expect(work.grid[0]).toBe(-1);
  expect(work.grid[1]).toBe(BLACK_ID);
  const allowedIds = ["H7", "F5", "A4"].map((c) =>
    Object.keys(palette).indexOf(c),
  );
  for (const v of work.grid) {
    if (v >= 0) expect(allowedIds).toContain(v);
  }
});

test("AC-07: libraries.dev PixelMosaicStageLoader, ThinkingOrb & BorderBeam mount during work, never double-glow, respect reducedMotion, and degrade without WebGL", async ({
  page: p,
}) => {
  // Disable WebGL on the page to verify graceful fallback + zero pageerror
  await p.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      if (type === "webgl" || type === "webgl2" || type === "experimental-webgl") {
        return null;
      }
      return orig.call(this, type, ...rest);
    };
  });

  let releasePatch;
  const waitForPatch = new Promise((r) => {
    releasePatch = r;
  });

  await p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    if (name === "options") {
      return r.fulfill({ json: { services: ["OpenAI"], providers: [DEEPSEEK_PROVIDER] } });
    }
    if (name === "test") {
      return r.fulfill({
        json: {
          token: "mock-token",
          capabilities: VISION_ONLY_CAPS,
          visionModel: "deepseek-flash",
          model: "",
        },
      });
    }
    if (name === "patch" || name === "pipeline") {
      await waitForPatch;
      if (name === "pipeline") {
        const nextGrid = TRUTH_IDS.slice();
        nextGrid[10] = F5_ID;
        return r.fulfill({
          json: {
            type: "result",
            ok: true,
            degraded: false,
            partialWarning: "",
            cols: 8,
            rows: 8,
            grid: nextGrid,
            confirmedPaletteIds: [BLACK_ID, F5_ID],
            clusters: [],
            stats: {
              ignoredCellsCleared: 0,
              mergedClusterGroups: 0,
              recoloredClusters: 0,
              microPatchedCells: 1,
              scoreBefore: 80,
              scoreAfter: 86,
            },
            steps: [],
            summary: "微距精修 1 格",
          },
        });
      }
      return r.fulfill({
        json: { patches: [{ col: 3, row: 2, mardCode: "F5" }], note: "" },
      });
    }
    return r.fulfill({ json: { ok: true } });
  });

  await p.goto("/");
  await btn(p, "实拍还原").click();
  let dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await connectInConfig(config, "sk-fx-test-123456");
  await btn(config, "关闭").click();
  await btn(dialog, "关闭").click();

  dialog = await scanBoard(p);

  // Idle state: primary CTA (`AI 深度还原`) has active pulse-inner beam, outer panel is idle
  const panelBeam = dialog.locator(".scan-repair-panel-wrap");
  const actionBeam = panelBeam.locator('[data-fx-beam-action]');
  await expect(panelBeam).toHaveAttribute("data-fx-beam-panel", "idle");
  await expect(actionBeam).toHaveAttribute("data-fx-beam-action", "active");
  await expect(dialog.locator('[data-fx-loader="active"]')).toHaveCount(0);

  // Start slow pipeline: stage loader mounts with fallback, panel beam activates, button beam turns idle!
  acceptDialogs(p);
  await btn(dialog, "AI 深度还原").click();
  const loader = dialog.locator('[data-fx-loader="active"]');
  await expect(loader).toBeVisible();
  await expect(loader.locator('[data-fx-fallback="true"]')).toBeVisible();
  const loaderBox = await loader.boundingBox();
  expect(loaderBox.width).toBeGreaterThan(50);
  expect(loaderBox.height).toBeGreaterThan(50);
  await expect(panelBeam).toHaveAttribute("data-fx-beam-panel", "active");
  await expect(actionBeam).toHaveAttribute("data-fx-beam-action", "idle");

  // Finish patch: loader unmounts immediately and panel returns to idle
  releasePatch();
  await expect(dialog.locator('[data-fx-loader="active"]')).toHaveCount(0);
  await expect(panelBeam).toHaveAttribute("data-fx-beam-panel", "idle");

  // Reduced motion & high contrast silences decorative beams
  await p.emulateMedia({ reducedMotion: "reduce", contrast: "more" });
  await expect(actionBeam).toHaveAttribute("data-fx-beam-action", "idle");
});

// --- scan-guard-and-onboarding v1 acceptance suite (AC-01 .. AC-06) ---------

function customBoardPhoto(cols, rows, cellCodes, frame = 520) {
  const canvas = createCanvas(frame, frame);
  const ctx = canvas.getContext("2d");
  const inset = Math.round(frame * 0.04);
  const cellW = (frame - inset * 2) / cols;
  const cellH = (frame - inset * 2) / rows;
  ctx.fillStyle = "#faf8f4";
  ctx.fillRect(0, 0, frame, frame);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const code = cellCodes[cy * cols + cx];
      const px = inset + cx * cellW;
      const py = inset + cy * cellH;
      const r = Math.min(cellW, cellH);
      if (code === -1 || !code) {
        ctx.fillStyle = "#e6e2d8";
        ctx.fillRect(px, py, cellW, cellH);
        ctx.beginPath();
        ctx.arc(px + cellW / 2, py + cellH / 2, r * 0.15, 0, Math.PI * 2);
        ctx.fillStyle = "#efebe2";
        ctx.fill();
        continue;
      }
      ctx.fillStyle = palette[code];
      ctx.beginPath();
      ctx.arc(px + cellW / 2, py + cellH / 2, r * 0.47, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(px + cellW / 2, py + cellH / 2, r * 0.14, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fill();
    }
  }
  return canvas.toBuffer("image/png");
}

function customFlatChart(cols, rows, cellCodes, cell = 12, margin = 20) {
  const cw = cols * cell + margin * 2;
  const ch = rows * cell + margin * 2;
  const canvas = createCanvas(cw, ch);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cw, ch);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const code = cellCodes[y * cols + x];
      if (code === -1 || !code) continue;
      ctx.fillStyle = palette[code];
      ctx.beginPath();
      ctx.arc(
        margin + x * cell + cell / 2,
        margin + y * cell + cell / 2,
        cell * 0.4,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  }
  return canvas.toBuffer("image/png");
}

test("scan-guard AC-01, AC-04 & AC-06: accepted external import survives 0-suspect shortcut, 429, 502 HTML, blank fallback & cancel, and stacks sequential repairs with step-by-step undo", async ({
  page: p,
}) => {
  let mode = "ok";
  let generateCount = 0;
  let patchCount = 0;
  let releaseSlow;

  await p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    if (name === "options") {
      return r.fulfill({ json: { services: ["OpenAI"], providers: [OPENAI_PROVIDER] } });
    }
    if (name === "test") {
      return r.fulfill({
        json: {
          token: "mock-token",
          capabilities: EDIT_CAPS,
          visionModel: "gpt-4o-mini",
          model: "gpt-image-1",
        },
      });
    }
    if (name === "generate") {
      generateCount++;
      if (mode === "429") {
        return r.fulfill({ status: 429, json: { error: "测试限流" } });
      }
      if (mode === "502_html") {
        return r.fulfill({
          status: 502,
          contentType: "text/html; charset=utf-8",
          body: "<html><body>502 Bad Gateway</body></html>",
        });
      }
      if (mode === "blank") {
        return r.fulfill({
          json: { image: "data:image/png;base64," + flatChart(BLANK).toString("base64") },
        });
      }
      if (mode === "slow") {
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
        await r.abort("aborted").catch(() => {});
        return;
      }
    }
    if (name === "patch") {
      patchCount++;
      return r.fulfill({
        json: { patches: [{ col: 1, row: 1, mardCode: "F5" }], note: "" },
      });
    }
    return r.fulfill({ json: { ok: true } });
  });

  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog = await scanBoard(p);

  // Import external flat chart (`repairKind === "ai"`, 52 beads, 2 colours)
  await dialog.locator(".scan-spell summary").click();
  await dialog.getByLabel("导入外部白底平涂图").setInputFiles({
    name: "flat.png",
    mimeType: "image/png",
    buffer: paddedFlatChart(REPAIR_CHART, 12, 24),
  });
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await expect(dialog.locator(".scan-stats")).toContainText("结构整齐度");
  await openAdvancedTools(dialog);
  await expect(btn(dialog, "再修一次")).toBeVisible();
  await expect(btn(dialog, "撤销修图")).toBeVisible();

  // AC-04: REPAIR_CHART has 0 suspect cells in `local_guarded` -> zero network calls!
  await btn(dialog, "再修一次").click();
  await expect(dialog.getByRole("alert")).toContainText("没有待检查的可疑格");
  expect(generateCount).toBe(0);
  await btn(dialog, "AI 补丁精修").click();
  expect(patchCount).toBe(0);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);

  // Switch to `全图重绘` so retry requests hit the network and exercise failure paths
  await btn(dialog, "全图重绘").click();

  // 1) HTTP 429 rate limit preserves the 52-bead imported chart & undo button
  mode = "429";
  await btn(dialog, "再修一次").click();
  await expect(dialog.getByRole("alert")).toContainText("测试限流");
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await expect(btn(dialog, "撤销修图")).toBeVisible();

  // 2) AC-06: HTTP 502 HTML gateway response reports gateway error (not "本机 AI 服务不可用") and preserves draft
  mode = "502_html";
  await btn(dialog, "再修一次").click();
  await expect(dialog.getByRole("alert")).toContainText("服务网关或上游响应异常（HTTP 502）");
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await expect(btn(dialog, "撤销修图")).toBeVisible();

  // 3) Unusable blank model output (`fellBack: true`) preserves the 52-bead imported chart
  mode = "blank";
  await btn(dialog, "再修一次").click();
  await expect(dialog.getByRole("alert")).toContainText("保留本地识别结果");
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await expect(btn(dialog, "撤销修图")).toBeVisible();

  // 4) User cancellation mid-flight preserves the 52-bead imported chart
  mode = "slow";
  await btn(dialog, "再修一次").click();
  await expect(btn(dialog, "取消请求")).toBeVisible();
  await btn(dialog, "取消请求").click();
  releaseSlow?.();
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await expect(btn(dialog, "撤销修图")).toBeVisible();

  // Imported occupancy already exceeds the cumulative patch budget.
  mode="ok";
  await btn(dialog,"AI 补丁精修").click();
  await expect(dialog.getByText(/增删占格过多/)).toBeVisible();
  expect(patchCount).toBe(1);
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);
  await btn(dialog, "撤销修图").click();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
  // The same one-cell patch fits the budget again on the original board.
  await btn(dialog,"AI 补丁精修").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS+1} 颗`);
  await btn(dialog,"撤销修图").click();
  await expect(dialog.locator(".scan-stats")).toContainText(`${BEADS} 颗`);
});

test("scan-guard AC-02: retake overwrite guard, save-as-new copy, unsaved close prompt, photo swap reset with prev-size restore, and 24x24 centered import", async ({
  page: p,
}) => {
  await p.goto("/");

  // 1. Save an initial 8x8 work (40 beads), then reopen retake
  let dialog = await scanBoard(p);
  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const originalWork = (await db(p)).works[0];
  expect(originalWork.grid).toEqual(TRUTH_IDS);

  await btn(p, "显示").click();
  await btn(p, "重新框选实拍照片").click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.locator('input[type="file"]').setInputFiles(boardFile);
  await btn(dialog, "开始还原").click();
  await dialog.locator(".scan-spell summary").click();
  await dialog.getByLabel("导入外部白底平涂图").setInputFiles({
    name: "flat.png",
    mimeType: "image/png",
    buffer: paddedFlatChart(REPAIR_CHART, 12, 24),
  });
  await expect(dialog.locator(".scan-stats")).toContainText(REPAIR_STATS);

  // Unsaved edits trigger inline close guard rather than discarding silently
  await btn(dialog, "关闭").click();
  const closeGuard = dialog.getByRole("region", { name: "未保存修改提醒" });
  await expect(closeGuard).toBeVisible();
  await btn(closeGuard, "继续核对").click();
  await expect(closeGuard).toHaveCount(0);

  // Clicking `进入像素编辑` on same-size retake opens inline overwrite confirmation; choose save-as-new
  await btn(dialog, "进入像素编辑").click();
  const overwriteGuard = dialog.getByRole("region", { name: "覆盖原作品确认" });
  await expect(overwriteGuard).toBeVisible();
  await btn(overwriteGuard, "另存为新作品（保留原稿）").click();
  await saved(p);

  const afterWorks = (await db(p)).works;
  expect(afterWorks).toHaveLength(2);
  expect(afterWorks.find((w) => w.id === originalWork.id).grid).toEqual(
    TRUTH_IDS,
  );
  expect(
    afterWorks[0].grid.filter((v) => v >= 0),
  ).toHaveLength(REPAIR_BEADS);

  // 2. Photo replacement clears stale state and offers `沿用上张尺寸`, plus 24x24 centered subject import
  await p.getByRole("button", { name: "返回作品库" }).click();
  await btn(p, "首页").click();
  await btn(p, "实拍还原").click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("10");
  await dialog.getByLabel("高（格）").fill("12");
  await dialog.locator('input[type="file"]').setInputFiles(boardFile);
  await btn(dialog, "开始还原").click();
  await dialog.getByRole("button", { name: /^点格擦空/ }).click();
  await dialog.locator(".scan-grid > span").nth(0).click();
  await expect(
    dialog.getByRole("button", { name: "点格擦空（1）", exact: true }),
  ).toBeVisible();

  // Switch to a new 24x24 photo with a centered [6..17, 6..17] subject + (0,0) stray noise
  const centered24 = new Array(24 * 24).fill(-1);
  for (let y = 6; y <= 17; y++) {
    for (let x = 6; x <= 17; x++) {
      centered24[y * 24 + x] = "H7";
    }
  }
  centered24[0] = "F5"; // isolated corner glare speck

  p.once("dialog", async d => {
    expect(d.message()).toContain("手修");
    await d.dismiss();
  });
  await btn(dialog, "换照片").click();
  await expect(dialog.getByRole("button", { name: "点格擦空（1）", exact: true })).toBeVisible();
  await expect(dialog.locator(".scan-stats")).toContainText("10 × 12");
  p.once("dialog", d=>d.accept());
  await btn(dialog, "换照片").click();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "centered24.png",
    mimeType: "image/png",
    buffer: customBoardPhoto(24, 24, centered24, 600),
  });
  await expect(dialog.getByLabel("列数")).toHaveValue("29");
  const restoreSizeBtn = dialog.getByRole("button", {
    name: "沿用上张尺寸 10×12",
    exact: true,
  });
  await expect(restoreSizeBtn).toBeVisible();
  await restoreSizeBtn.click();
  await expect(dialog.getByLabel("列数")).toHaveValue("10");
  await expect(dialog.getByLabel("行数")).toHaveValue("12");

  await dialog.getByLabel("列数").fill("24");
  await dialog.getByLabel("列数").press("Enter");
  await dialog.getByLabel("行数").fill("24");
  await dialog.getByLabel("行数").press("Enter");
  await btn(dialog, "开始还原").click();
  await expect(
    dialog.getByRole("button", { name: "点格擦空（1）", exact: true }),
  ).toHaveCount(0);

  // Import a 12x12 flat chart in default `对齐当前主体框（修补同构图）` mode
  const subject12 = new Array(12 * 12).fill(-1);
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) {
      subject12[y * 12 + x] = (x + y) % 2 === 0 ? "H7" : "F5";
    }
  }
  await dialog.locator(".scan-spell summary").click();
  await expect(
    btn(dialog, "对齐当前主体框（修补同构图）"),
  ).toHaveAttribute("aria-pressed", "true");
  await dialog.getByLabel("导入外部白底平涂图").setInputFiles({
    name: "sub12.png",
    mimeType: "image/png",
    buffer: customFlatChart(12, 12, subject12, 16, 28),
  });
  await expect(dialog.locator(".scan-stats")).toContainText("144 颗　2 色");

  // Switch to `全幅独立导入（全新构图）` and import a full-board 24x24 bevelled chart
  const full24 = new Array(24 * 24).fill(-1);
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++) {
      if (
        x + y < 3 ||
        23 - x + y < 3 ||
        x + (23 - y) < 3 ||
        23 - x + (23 - y) < 3
      ) {
        continue;
      }
      full24[y * 24 + x] = (x + y) % 2 === 0 ? "H7" : "F5";
    }
  }
  const full24Beads = full24.filter((c) => c !== -1).length;
  await btn(dialog, "全幅独立导入（全新构图）").click();
  await dialog.getByLabel("导入外部白底平涂图").setInputFiles({
    name: "full24.png",
    mimeType: "image/png",
    buffer: customFlatChart(24, 24, full24, 12, 20),
  });
  await expect(dialog.locator(".scan-stats")).toContainText(
    `${full24Beads} 颗　2 色`,
  );
});

test("scan-guard AC-03 & AC-04: watermark inspect decoupled from local inpaint, and locked cell/palette conflict banner protects manual H7", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], {
    providers: [DEEPSEEK_PROVIDER],
    caps: VISION_ONLY_CAPS,
    visionModel: "deepseek-flash",
    analysis: {
      estimatedCols: 8,
      estimatedRows: 8,
      backgroundType: "pegboard",
      watermarkRegions: [[0, 0, 0.5, 0.5]],
      dominantColors: [
        { name: "黑", hex: "#111111", mardCode: "H7", weight: 0.5 },
        { name: "红", hex: "#e10328", mardCode: "F5", weight: 0.5 },
      ],
    },
    // (1,1) is an empty high-confidence corner cell inside watermarkRegions [0..0.5, 0..0.5]
    patches: [{ col: 1, row: 1, mardCode: "F5" }],
  });

  await p.goto("/");
  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });
  await connectInConfig(config, "sk-wm-decouple-123456");
  await btn(config, "关闭").click();

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles(boardFile);
  acceptDialogs(p);
  await scanWithVision(dialog);
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  // Turn OFF local watermark inpaint while keeping `允许局部检查水印区` ON
  await dialog.getByRole("button", { name: /^本机自动填补水印/ }).click();
  await expect(
    dialog.getByRole("button", { name: /^本机自动填补水印/ }),
  ).toHaveAttribute("aria-pressed", "false");
  await expect(btn(dialog, "允许局部检查水印区")).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Patch inside watermark region applies cleanly in `local_guarded` (not locked out!)
  await openAdvancedTools(dialog);
  await btn(dialog, "AI 补丁精修").click();
  await chooseOccupancy(p);
  await expect(dialog.locator(".scan-stats")).toContainText("AI 补丁精修后");

  // Lock cell 2 as H7 via `点格改色`, then restrict palette pool to `F5 A4` (excludes H7)
  await dialog.getByLabel("校色锚点色号").selectOption("H7");
  await dialog.getByRole("button", { name: /^点格改色 H7/ }).click();
  await dialog.locator(".scan-grid > span").nth(2).click();
  await dialog.getByLabel("限定色号池").fill("F5 A4");
  await btn(dialog, "锁定色号串").click();

  const conflictBar = dialog.getByRole("region", { name: "锁定色号冲突提示" });
  await expect(conflictBar).toContainText("1 处人工锁定色号（H7）");

  await btn(dialog, "本机结构修补").click();
  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid[2]).toBe(BLACK_ID);
});

test("scan-guard AC-05 & AC-06: 390x844 step scroll-to-top + focus, 12-colour 13th-colour graceful fallback, 3-tier AI badges & 1440x900 status above buttons", async ({
  page: p,
}) => {
  const generateBodies = [];
  await mockAI(p, flatChart(REPAIR_CHART), generateBodies, {
    providers: [DEEPSEEK_PROVIDER, VOLCENGINE_PROVIDER],
    caps: (payload) =>
      payload?.service === "DeepSeek" || !payload?.model
        ? VISION_ONLY_CAPS
        : EDIT_CAPS,
    visionModel: (payload) =>
      payload?.visionModel || "deepseek-v4-1-flash-261214",
    // (3,2) is an interior pinhole suspect cell; M15 is outside the folded 12-colour board
    patches: [{ col: 3, row: 2, mardCode: "M15" }],
  });

  // 1. 1440x900: verify 3-tier capability badges & connection status row fully visible ABOVE buttons
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto("/");
  await btn(p, "实拍还原").click();
  let dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });

  await config.getByLabel("服务商").selectOption("Volcengine");
  const badgeGroup = config.getByRole("group", { name: "模型能力状态" });
  await expect(badgeGroup).toContainText("看图识别");
  await expect(badgeGroup).toContainText("局部补丁修正");
  await expect(badgeGroup).toContainText("整图重绘");
  await expect(badgeGroup).toContainText("未验证（需开通图像模型权限）");

  await connectInConfig(config, "ark-test-1440-secret");
  expect(generateBodies).toHaveLength(0);

  const statusRow = config.getByRole("status");
  const testBtn = btn(config, "测试连接");
  const configBox = await config.boundingBox();
  const statusBox = await statusRow.boundingBox();
  const testBtnBox = await testBtn.boundingBox();
  expect(statusBox.height).toBeGreaterThanOrEqual(20);
  expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(testBtnBox.y + 4);
  expect(statusBox.y).toBeGreaterThanOrEqual(configBox.y);
  expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(
    configBox.y + configBox.height,
  );
  await btn(config, "关闭").click();
  await btn(dialog, "关闭").click();

  // 2. 390x844: Step 1 dual cards fit cleanly, and Step 2 -> Step 3 scrolls `.sheet5` back to top & focuses heading
  await p.setViewportSize({ width: 390, height: 844 });
  await btn(p, "实拍还原").click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  let over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles(boardFile);
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();

  await dialog.evaluate((el) => {
    el.scrollTop = 220;
  });
  await btn(dialog, "开始还原").click();
  const heading3 = dialog.getByRole("heading", { name: /核对豆稿/ });
  await expect(heading3).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(heading3).toBeFocused();
  await expect(dialog.locator(".scan-stats")).toBeInViewport();

  // 3. 12-colour cap + 13th colour patch offers inline projection & relax-cap options instead of dead-end error
  await dialog.getByLabel("限色归并到 12 色").check();
  await expect(dialog.locator(".scan-stats")).toContainText("12 色");

  acceptDialogs(p);
  await openAdvancedTools(dialog);
  await btn(dialog, "AI 补丁精修").click();
  await chooseOccupancy(p);
  const limitRegion = dialog.getByRole("region", { name: "限色超限处理" });
  await expect(limitRegion).toContainText("新增颜色超出 12 色上限");
  await btn(limitRegion, "映射到当前 12 色并应用").click();
  await expect(limitRegion).toHaveCount(0);
  await expect(dialog.locator(".scan-stats")).toContainText("AI 补丁精修后");
  await expect(dialog.locator(".scan-stats")).toContainText("12 色");

  // Also verify `放开 12 色上限并应用`
  await btn(dialog, "撤销修图").click();
  await btn(dialog, "AI 补丁精修").click();
  await chooseOccupancy(p);
  await expect(limitRegion).toBeVisible();
  await btn(limitRegion, "放开 12 色上限并应用").click();
  await expect(dialog.getByLabel("限色归并到 12 色")).not.toBeChecked();
  await expect(dialog.locator(".scan-stats")).toContainText("AI 补丁精修后");

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid[10]).toBe(Object.keys(palette).indexOf("M15"));
});

test("scan-accuracy-v2 AC-02 & AC-05 (P3-01): auto-count residual gate preserves aligned 8x8 recall, and colour anchor on empty cell occupies immediately without repair", async ({
  page: p,
}) => {
  await p.goto("/");
  const dialog = await scanBoard(p);
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格　46 颗");

  // AC-02: clicking `自动数行列` on the already-aligned 8x8 board keeps exact 8x8 & 46 beads without recall collapse
  await btn(dialog, "自动数行列").click();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格　46 颗");

  // AC-05 (P3-01): cell 0 is a bare empty peg; clicking `指认白豆 H1` on cell 0 occupies it immediately as H1 (46 -> 47 beads) without running any repair!
  await btn(dialog, "指认白豆 H1").click();
  await dialog.locator(".scan-grid > span").nth(0).click();
  await expect(dialog.locator(".scan-stats")).toContainText("8 × 8 格　47 颗");

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid[0]).toBe(Object.keys(palette).indexOf("H1"));
});

// --- ai-step-pipeline v1 acceptance suite (AC-04, AC-05 & AC-06) ------------

test("ai-step-pipeline AC-04, AC-05 & AC-06: minimal config fold, NDJSON live step streaming, 0ms cluster 1-click recolor, manual lock guard, degraded preservation & 390px zero overflow", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 390, height: 844 });
  let pipelineCalls = 0;

  await p.route("**/api/studio/*", async (r) => {
    const name = r.request().url().split("/").at(-1);
    if (name === "options") {
      return r.fulfill({
        json: {
          services: ["DeepSeek", "Volcengine"],
          providers: [DEEPSEEK_PROVIDER, VOLCENGINE_PROVIDER],
        },
      });
    }
    if (name === "test") {
      const payload = r.request().postDataJSON();
      const isPure = payload?.service === "DeepSeek" || !payload?.model;
      return r.fulfill({
        json: {
          token: "mock-pipe-token",
          capabilities: isPure ? VISION_ONLY_CAPS : EDIT_CAPS,
          visionModel:
            payload?.service === "DeepSeek"
              ? "deepseek-flash"
              : "deepseek-v4-1-flash-261214",
          model: isPure ? "" : payload?.model || "doubao-seededit-3-0-i2i-250628",
        },
      });
    }
    return r.fulfill({ json: { ok: true } });
  });

  await p.goto("/");
  await btn(p, "实拍还原").click();
  let dialog = p.getByRole("dialog", { name: "实拍还原" });
  await btn(dialog, "配置 AI 服务").click();
  const config = p.getByRole("dialog", { name: "AI 服务设置" });

  // AC-05: DeepSeek hides optional image model fold completely; Volcengine collapses it by default
  await expect(config.locator(".ai-optional-cleanse5")).toHaveCount(0);
  await config.getByLabel("服务商").selectOption("Volcengine");
  await expect(config.locator(".ai-optional-cleanse5")).toHaveCount(1);
  await expect(config.locator(".ai-optional-cleanse5")).not.toHaveAttribute(
    "open",
    "",
  );
  let over = await overflowOf(config);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  // Switch back to pure-vision DeepSeek and connect in 1 click
  await config.getByLabel("服务商").selectOption("DeepSeek");
  await connectInConfig(config, "sk-pipe-e2e-secret-999");
  await btn(config, "关闭").click();
  await btn(dialog, "关闭").click();

  dialog = await scanBoard(p);

  // Single primary CTA `AI 深度还原` is enabled even for pure-vision DeepSeek; legacy tools stay collapsed
  await expect(btn(dialog, "AI 深度还原")).toBeEnabled();
  await expect(btn(dialog, "AI 深度还原")).toHaveClass(/solid5/);
  await expect(dialog.locator(".scan-advanced-tools")).not.toHaveAttribute(
    "open",
    "",
  );

  // Calibrate cell 0 as manual erase (-1) and cell 1 as H1 white anchor -> must survive pipeline AND cluster recolor!
  const H1_ID = Object.keys(palette).indexOf("H1");
  const G1_ID = Object.keys(palette).indexOf("G1");
  await dialog.getByRole("button", { name: /^点格擦空/ }).click();
  await dialog.locator(".scan-grid > span").nth(0).click();
  await btn(dialog, "指认白豆 H1").click();
  await dialog.locator(".scan-grid > span").nth(1).click();
  await btn(dialog, "指认白豆 H1").click();

  // The fixture deliberately asks to recolor cells outside local suspects.
  await openAdvancedTools(dialog);
  await btn(dialog, "全图重绘").click();
  await dialog.locator(".scan-advanced-tools summary").first().click();

  // Dismiss confirmation -> zero pipeline requests
  p.once("dialog", (d) => d.dismiss());
  await btn(dialog, "AI 深度还原").click();
  await p.waitForTimeout(80);
  expect(pipelineCalls).toBe(0);

  // Install controlled streaming NDJSON fetch interceptor to verify live step progression
  const cluster1Cells = [];
  const pipeGrid = new Array(64).fill(-1);
  pipeGrid[1] = H1_ID;
  for (let i = 8; i < 40; i++) {
    pipeGrid[i] = F5_ID;
    cluster1Cells.push(i);
  }
  for (let i = 40; i < 56; i++) {
    pipeGrid[i] = BLACK_ID;
  }

  await p.evaluate(
    ({ pipeGrid, cluster1Cells, f5Hex, blackHex }) => {
      const origFetch = window.fetch;
      window.__pipeCount = 0;
      window.fetch = async (url, init) => {
        if (!String(url).endsWith("/api/studio/pipeline")) {
          return origFetch(url, init);
        }
        window.__pipeCount++;
        window.__pipeBody = JSON.parse(init.body);
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            window.__pushPipeLine = (obj) => {
              if(obj.type==="result")Object.assign(obj,{draftRevision:window.__pipeBody.draftRevision,reviewRoundsUsed:0});
              controller.enqueue(enc.encode(JSON.stringify(obj) + "\n"));
            };
            window.__finishPipe = () => controller.close();
          },
        });
        window.__pipeReady?.();
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
        });
      };
      window.__pipeFixture = { pipeGrid, cluster1Cells, f5Hex, blackHex };
    },
    {
      pipeGrid,
      cluster1Cells,
      f5Hex: palette.F5,
      blackHex: palette.H7,
    },
  );

  acceptDialogs(p);
  await p.evaluate(() => {
    window.__waitPipe = new Promise((r) => {
      window.__pipeReady = r;
    });
  });
  await btn(dialog, "AI 深度还原").click();
  await p.evaluate(() => window.__waitPipe);

  // Push Step 1 running -> verify stage loader updates live to `Step 1/4 识别主体与手影干扰区…`
  await p.evaluate(() => {
    window.__pushPipeLine({
      type: "step",
      step: {
        id: "triage",
        index: 1,
        total: 5,
        label: "识别主体与手影干扰区",
        status: "running",
        summary: "正在分析…",
        ms: 0,
      },
    });
  });
  const loader = dialog.locator('[data-fx-loader="active"]');
  await expect(loader).toContainText("Step 1/4 识别主体与手影干扰区…");

  // Push Step 4 running (index 4 -> mapped to Step 3/4 for pure-vision!)
  await p.evaluate(() => {
    window.__pushPipeLine({
      type: "step",
      step: {
        id: "triage",
        index: 1,
        total: 5,
        label: "识别主体与手影干扰区",
        status: "done",
        summary: "检出 1 处手影",
        ms: 1200,
      },
    });
    window.__pushPipeLine({
      type: "step",
      step: {
        id: "cleanse",
        index: 2,
        total: 5,
        label: "原位光学去反光净化",
        status: "skipped",
        summary: "纯视觉直通",
        ms: 0,
      },
    });
    window.__pushPipeLine({
      type: "step",
      step: {
        id: "workbench",
        index: 3,
        total: 5,
        label: "亚像素锁格与同屏比色台",
        status: "done",
        summary: "凝聚 2 个色簇",
        ms: 48,
      },
    });
    window.__pushPipeLine({
      type: "step",
      step: {
        id: "palette_unify",
        index: 4,
        total: 5,
        label: "同屏比色卡合簇定色",
        status: "running",
        summary: "正在比色…",
        ms: 0,
      },
    });
  });
  await expect(loader).toContainText("Step 3/4 同屏比色卡合簇定色…");

  // A partial reply never replaces the pinned draft. Retry with a complete
  // proposal from the actual client grid, keeping occupancy and locks.
  const sent = await p.evaluate(()=>window.__pipeBody);
  expect(sent.scanEvidence.version).toBe(1);
  expect(sent.scanEvidence.groups.flatMap(g=>g.cells).sort((a,b)=>a-b)).toEqual(
    sent.baseGrid.flatMap((id,i)=>id<0 ? [] : [i]));
  await p.evaluate(()=>{
    window.__pushPipeLine({type:"result",ok:true,degraded:true,cols:8,rows:8,
      partialWarning:"微距限流",grid:window.__pipeFixture.pipeGrid,steps:[],clusters:[]});
    window.__finishPipe();
    window.__waitPipe=new Promise(resolve=>{window.__pipeReady=resolve;});
  });
  await expect(dialog.getByText(/已保留调用前原稿/)).toBeVisible();
  await expect(dialog.locator(".scan-stats")).not.toContainText("AI 深度还原后");
  await btn(dialog, "AI 深度还原").click();
  await p.evaluate(()=>window.__waitPipe);
  expect(await p.evaluate(()=>window.__pipeBody.baseGrid)).toEqual(sent.baseGrid);
  const available=sent.baseGrid.flatMap((id,i)=>id>=0&&i!==1?[i]:[]);
  // Keep the proposal under the same area guard used on the server.
  const free=available.slice(0,Math.floor(available.length*.3));
  expect(free.length).toBeGreaterThan(1);
  const split = Math.ceil(free.length/2);
  await p.evaluate(({free,split})=>{
    const fx = window.__pipeFixture;
    fx.cluster1Cells = free.slice(0,split);
    fx.cluster2Cells = free.slice(split);
    fx.accepted = window.__pipeBody.baseGrid.slice();
    free.forEach((i,k)=>{fx.accepted[i]=fx.pipeGrid[k<split ? 8 : 40];});
  },{free,split});
  await p.evaluate(() => {
    const fx = window.__pipeFixture;
    const steps = [
      {
        id: "triage",
        index: 1,
        total: 5,
        label: "识别主体与手影干扰区",
        status: "done",
        summary: "检出 1 处手影",
        ms: 1200,
      },
      {
        id: "cleanse",
        index: 2,
        total: 5,
        label: "原位光学去反光净化",
        status: "skipped",
        summary: "纯视觉直通",
        ms: 0,
      },
      {
        id: "workbench",
        index: 3,
        total: 5,
        label: "亚像素锁格与同屏比色台",
        status: "done",
        summary: "凝聚 2 个色簇",
        ms: 48,
      },
      {
        id: "palette_unify",
        index: 4,
        total: 5,
        label: "同屏比色卡合簇定色",
        status: "done",
        summary: "合并 1 组阴影同色簇",
        ms: 2100,
      },
      {
        id: "micro_repair",
        index: 5,
        total: 5,
        label: "微距切片精修五官细节",
        status: "skipped",
        summary: "全盘只提议合色，保留原有占格",
        ms: 300,
      },
    ];
    window.__pushPipeLine({
      type: "result",
      ok: true,
      degraded: false,
      partialWarning: "",
      cols: 8,
      rows: 8,
      grid: fx.accepted,
      confirmedPaletteIds: [
        fx.pipeGrid[8],
        fx.pipeGrid[40],
        fx.pipeGrid[1],
      ],
      clusters: [
        {
          clusterId: 1,
          mardCode: "F5",
          paletteId: fx.pipeGrid[8],
          hex: fx.f5Hex,
          cellCount: fx.cluster1Cells.length,
          cellIndices: fx.cluster1Cells,
          topCandidates: ["F5", "G1", "A12", "F15", "H1"],
          mergedFrom: [1, 3],
        },
        {
          clusterId: 2,
          mardCode: "H7",
          paletteId: fx.pipeGrid[40],
          hex: fx.blackHex,
          cellCount: fx.cluster2Cells.length,
          cellIndices: fx.cluster2Cells,
          topCandidates: ["H7", "H6"],
          mergedFrom: [2],
        },
      ],
      stats: {
        ignoredCellsCleared: 4,
        mergedClusterGroups: 1,
        recoloredClusters: 1,
        microPatchedCells: 0,
        scoreBefore: 72,
        scoreAfter: 91,
      },
      steps,
      summary: "已剔除 4 格边缘干扰、合并 1 组阴影同色区",
    });
    window.__finishPipe();
  });

  await expect(dialog.locator('[data-fx-loader="active"]')).toHaveCount(0);
  await expect(dialog.locator(".scan-stats")).toContainText("AI 深度还原后");
  await expect(
    dialog.getByRole("status", { name: "AI 流水线节点进度" }),
  ).toContainText("全盘只提议合色");
  pipelineCalls = await p.evaluate(() => window.__pipeCount);
  expect(pipelineCalls).toBe(2);

  // AC-05: 0ms One-Click Cluster Recolor (`色簇一键换色`) swaps Cluster #1 from F5 -> G1 with 0 network calls!
  const recolorRegion = dialog.getByRole("region", { name: "色簇一键换色" });
  await expect(recolorRegion).toBeVisible();
  await recolorRegion.getByRole("button", { name: "换色簇 #1 F5" }).click();
  await recolorRegion
    .getByRole("button", { name: "将色簇 #1 换为 G1" })
    .click();

  await expect(
    recolorRegion.getByRole("button", { name: "换色簇 #1 G1" }),
  ).toBeVisible();
  expect(await p.evaluate(() => window.__pipeCount)).toBe(2); // ZERO extra network calls!

  // Check 390x844 layout has zero horizontal overflow with trace + cluster picker rendered
  over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  // Step-by-step undo: undo cluster recolor (G1 -> F5), then redo or commit to verify manual locks
  await btn(dialog, "撤销修图").click();
  await expect(
    recolorRegion.getByRole("button", { name: "换色簇 #1 F5" }),
  ).toBeVisible();

  // Re-apply G1 swap and commit to verify cell 0 (-1), cell 1 (H1), and cluster #1 (G1) in saved work
  await recolorRegion.getByRole("button", { name: "换色簇 #1 F5" }).click();
  await recolorRegion
    .getByRole("button", { name: "将色簇 #1 换为 G1" })
    .click();

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [work] = (await db(p)).works;
  expect(work.grid[0]).toBe(-1);
  expect(work.grid[1]).toBe(H1_ID);
  expect(work.grid[free[0]]).toBe(G1_ID);
  expect(work.grid[free[split]]).toBe(BLACK_ID);
});

test("scan-finish-v1 S2/S3/S4: 291 Chinese names, swatch multi-group merge, Canvas reference eyedropper with stock filter, and 3-piece offline HTML/PNG/PDF export at 390px", async ({
  page: p,
  context,
}) => {
  const firstPaintFontsOrPdf = [];
  p.on("request", (req) => {
    const u = req.url();
    if (/\/print\/[^/]+\.ttf\b/i.test(u) || u.includes("jspdf")) {
      firstPaintFontsOrPdf.push(u);
    }
  });

  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto("/");
  await expect(p.getByRole("heading", { name: "工作台", exact: true })).toBeVisible();
  // AC-07: Zero jsPDF or print TTF requests on first paint
  expect(firstPaintFontsOrPdf).toHaveLength(0);

  // Seed stock with B25 and R17 in MARD · 2.6 mm
  await p.evaluate(async () => {
    const { readDB, commit, ledger } = await import("/src/studio/model.ts");
    const cur = await readDB();
    const next = ledger(cur, "测试库存", {
      "MARD · 2.6 mm/B25": 200,
      "MARD · 2.6 mm/R17": 310,
    });
    await commit(cur.rev, { ...next, rev: cur.rev + 1 });
  });
  await p.reload();

  const dialog = await scanBoard(p);
  // Open Swatches workbench: verify 249 default toggle, checkbox merge, and undo
  await dialog.locator(".scan-swatches summary").click();
  await expect(
    dialog.getByRole("button", { name: "MARD 249 实色（默认）" }),
  ).toHaveAttribute("aria-pressed", "true");
  const mergeBoxes = dialog.locator(
    '.scan-materials input[type="checkbox"][aria-label^="勾选合并 "]',
  );
  expect(await mergeBoxes.count()).toBeGreaterThanOrEqual(2);
  const readIds = () => dialog.locator(".scan-grid > span").evaluateAll(nodes=>nodes.map(el=>el.dataset.paletteId));
  const originalIds=await readIds();
  await dialog.getByLabel("模拟照片填色 · 色号估配").uncheck();
  expect(await readIds()).toEqual(originalIds);
  await dialog.getByLabel("模拟照片填色 · 色号估配").check();
  await mergeBoxes.nth(0).check();
  await mergeBoxes.nth(1).check();
  await dialog.getByRole("button", { name: "一键合并色组" }).click();
  await expect(
    dialog.getByRole("button", { name: "撤销上次色组调整" }),
  ).toBeVisible();
  const mergedIds=await readIds();
  expect(mergedIds).not.toEqual(originalIds);
  await dialog.getByLabel("离线色数上限").check();
  await btn(dialog, "撤销本次调整").click();
  expect(await readIds()).toEqual(mergedIds);
  await btn(dialog, "撤销本次调整").click();
  expect(await readIds()).toEqual(originalIds);
  await btn(dialog, "重做调整").click();
  expect(await readIds()).toEqual(mergedIds);

  let over = await overflowOf(dialog);
  expect(over.doc).toBeLessThanOrEqual(1);
  expect(over.inner).toBeLessThanOrEqual(1);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);

  // Canvas reference eyedropper: switch to 吸管, click empty cell (0,0) -> samples p.ref!
  await p.getByRole("button", { name: "吸管", exact: true }).click();
  const refBar = p.getByRole("region", { name: "参考图取色匹配" });
  await expect(refBar).toBeVisible();
  const boardBox = await p.locator(".paint5").boundingBox();
  await p.mouse.click(
    boardBox.x + boardBox.width * (0.5 / 8),
    boardBox.y + boardBox.height * (0.5 / 8),
  );
  await expect(
    refBar.getByRole("group", { name: "相近豆色候选" }).locator("button").first(),
  ).toBeVisible();
  await refBar.getByLabel("仅配豆仓有货").check();
  const stockBtns = refBar
    .getByRole("group", { name: "相近豆色候选" })
    .locator("button");
  await expect(stockBtns.first()).toContainText("有货");

  // Search Chinese color name "青绿" in Canvas palette inspector (切换侧栏 opens 色板 directly)
  await p.getByRole("button", { name: "切换侧栏" }).click();
  const inspector = p.getByRole("complementary", { name: "画布工具面板" });
  await inspector.getByLabel("搜索色号").fill("青绿");
  await expect(inspector.getByRole("button", { name: "R17" })).toBeVisible();
  await inspector.getByRole("button", { name: "R17" }).click();
  // Paint one R17 bead onto cell (0,0) so exported work includes extended MARD-291 R17!
  await p.mouse.click(
    boardBox.x + boardBox.width * (0.5 / 8),
    boardBox.y + boardBox.height * (0.5 / 8),
  );
  await saved(p);

  // Verify 390px zero horizontal overflow on Canvas with ref picker bar open
  const canvasScrollW = await p.evaluate(
    () => document.documentElement.scrollWidth,
  );
  expect(canvasScrollW).toBeLessThanOrEqual(391);

  // Open Export dialog and download all 3 finish artefacts (HTML, PNG, PDF)
  await p.getByRole("button", { name: "导出", exact: true }).click();
  const outDialog = p.getByRole("dialog", { name: /导出/ });
  await expect(outDialog).toBeVisible();
  const outScrollW = await p.evaluate(
    () => document.documentElement.scrollWidth,
  );
  expect(outScrollW).toBeLessThanOrEqual(391);

  const [htmlDownload] = await Promise.all([
    p.waitForEvent("download"),
    outDialog.getByRole("button", { name: "互动拼豆跟拼图 HTML" }).click(),
  ]);
  expect(htmlDownload.suggestedFilename()).toMatch(/_互动跟拼图\.html$/);
  const htmlPath = await htmlDownload.path();
  const htmlText = readFileSync(htmlPath, "utf8");
  expect(htmlText).not.toMatch(/data:image|(?:src|href)=["']https?:/i);
  expect(htmlText).toContain("青绿");

  const [pngDownload] = await Promise.all([
    p.waitForEvent("download"),
    outDialog.getByRole("button", { name: "高清色号图 PNG" }).click(),
  ]);
  expect(pngDownload.suggestedFilename()).toMatch(/_高清色号图\.png$/);

  const [pdfDownload] = await Promise.all([
    p.waitForEvent("download"),
    outDialog.getByRole("button", { name: "分区拼豆图纸 PDF" }).click(),
  ]);
  expect(pdfDownload.suggestedFilename()).toMatch(/_分区拼豆图纸\.pdf$/);

  // Verify main Douge Studio app wrote ZERO localStorage/sessionStorage entries
  const studioStorage = await p.evaluate(() => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(studioStorage.local).toHaveLength(0);
  expect(studioStorage.session).toHaveLength(0);

  // Open the exported standalone HTML in a brand-new isolated offline browser context
  // where EVERY external network request is aborted!
  const offlineCtx = await context.browser().newContext();
  const guidePage = await offlineCtx.newPage();
  const guideUrl = "http://offline-guide.local/guide.html";
  await guidePage.route("**/*", (route) =>
    route.request().url() === guideUrl
      ? route.fulfill({ contentType: "text/html; charset=utf-8", body: htmlText })
      : route.abort(),
  );
  await guidePage.goto(guideUrl);
  const r17Swatch = guidePage.locator('button[data-code="R17"]');
  await expect(r17Swatch).toContainText("青绿");
  await r17Swatch.click();
  await expect(guidePage.locator("#guide-progress")).toHaveAttribute(
    "data-spotlight",
    "R17",
  );
  await guidePage.getByRole("button", { name: "标记当前色已拼" }).click();
  await expect(guidePage.locator("#guide-progress")).toHaveAttribute(
    "data-done",
    "1",
  );
  await guidePage.reload();
  await expect(guidePage.locator("#guide-progress")).toHaveAttribute(
    "data-done",
    "1",
  );
  await offlineCtx.close();

  // [P1-2] Chinese color name search in 备料 (Prepare), 豆仓 (Store), and 作品库 (Library)
  await outDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await p.getByRole("button", { name: "备料", exact: true }).click();
  await p.getByLabel("搜索备料色号").fill("青绿");
  await expect(p.locator(".supply5").filter({ hasText: "R17" })).toBeVisible();
  await expect(p.locator("button.supply5")).toHaveCount(1);

  // Navigate to 作品库 & 豆仓 via 返回作品库
  await p.getByRole("button", { name: "返回作品库", exact: true }).click();
  await p.getByLabel("按色号或色名筛选").fill("青绿");
  await expect(p.locator(".card5")).toHaveCount(1);
  await p.getByLabel("按色号或色名筛选").fill("绝不存在的色名");
  await expect(p.locator(".card5")).toHaveCount(0);

  await p.getByRole("navigation", { name: "工作室导航" }).getByRole("button", { name: "豆仓" }).click();
  await p.getByLabel("搜索豆仓色号").fill("栗棕");
  await expect(p.locator(".stock5 button").filter({ hasText: "R22" })).toBeVisible();
  await expect(p.locator(".stock5 button")).toHaveCount(1);
});

test("P0-2 & P1-3 regression: Step 3 live MARD 291->221 switch remaps >=221 beads instantly, offline maxColors slider updates live & saves cleanly, and geometry change clears stale refSampleState", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 1280, height: 860 });
  await p.goto("/");

  // 1) Synthesize an 8x8 board containing extended colours Y1 (#ff6fb7) & Q3 (#ffff00) + H7 (#010101)
  const extBoardBuf = (() => {
    const canvas = createCanvas(FRAME, FRAME);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#faf8f4";
    ctx.fillRect(0, 0, FRAME, FRAME);
    for (let cy = 0; cy < H; cy++) {
      for (let cx = 0; cx < W; cx++) {
        const px = INSET + cx * CELL;
        const py = INSET + cy * CELL;
        if ((cx + cy) % 3 === 0) {
          ctx.fillStyle = "#f2eee6";
          ctx.beginPath();
          ctx.arc(px + CELL / 2, py + CELL / 2, CELL * 0.18, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        const hex = cx < 3 ? "#ff6fb7" : cx < 6 ? "#ffff00" : "#010101";
        ctx.fillStyle = hex;
        ctx.beginPath();
        ctx.arc(px + CELL / 2, py + CELL / 2, CELL * 0.44, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#181515";
        ctx.beginPath();
        ctx.arc(px + CELL / 2, py + CELL / 2, CELL * 0.14, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    return canvas.toBuffer("image/png");
  })();

  await btn(p, "实拍还原").click();
  const dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "ext-board.png",
    mimeType: "image/png",
    buffer: extBoardBuf,
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();

  await dialog.locator(".scan-swatches summary").click();
  // Default MARD 249 solid tier excludes optical beads Q3 / Y1!
  await expect(
    dialog.getByRole("button", { name: "MARD 249 实色（默认）" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator(".scan-materials")).not.toContainText(/Q3|Y1/);

  // Click "MARD 291 全色（含珠光/夜光特殊豆）" -> unlocks extended optical Q3 / Y1
  await dialog
    .getByRole("button", { name: "MARD 291 全色（含珠光/夜光特殊豆）" })
    .click();
  await expect(
    dialog.getByRole("button", { name: "MARD 291 全色（含珠光/夜光特殊豆）" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator(".scan-materials")).toContainText(/Q3|Y1/);

  // Click "MARD 221 核心色" -> immediately re-solves in <50ms and removes all P/Q/R/T/Y/ZG codes!
  await dialog.getByRole("button", { name: "MARD 221 核心色" }).click();
  await expect(
    dialog.getByRole("button", { name: "MARD 221 核心色" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator(".scan-materials")).not.toContainText(/Q3|Y1|R17/);

  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const [savedCoreWork] = (await db(p)).works;
  expect(savedCoreWork.catalogVersion).toBe("MARD-221/v1");
  expect(savedCoreWork.grid.every((id) => id < 221)).toBe(true);

  // 2) Return home, scan the 19-colour board, test P1-3 refSampleState invalidation & P0-2 offline maxColorsCap slider!
  await p.getByRole("button", { name: "返回作品库", exact: true }).click();
  await p.getByRole("navigation", { name: "工作室导航" }).getByRole("button", { name: "首页" }).click();
  const dialog2 = await scanBoard(p);
  await expect(dialog2.locator(".scan-stats")).toContainText("19 色");

  // Sample a cell via 吸参考图取色 -> opens 参考图取色匹配
  await dialog2.getByRole("button", { name: "吸参考图取色" }).click();
  await dialog2.locator(".scan-grid > span").nth(10).click();
  await expect(
    dialog2.getByRole("region", { name: "参考图取色匹配" }),
  ).toBeVisible();

  // Resize grid (列 +1 -> 9x8) -> commitLocal MUST clear stale refSampleState!
  await btn(dialog2, "列 +1").click();
  await expect(dialog2.locator(".scan-stats")).toContainText("9 × 8 格");
  await expect(
    dialog2.getByRole("region", { name: "参考图取色匹配" }),
  ).toHaveCount(0);

  // Restore 8x8 -> 19 色, then enable 离线色数上限 and set slider to 13 -> stats immediately drop to 13 色!
  await btn(dialog2, "列 -1").click();
  await expect(dialog2.locator(".scan-stats")).toContainText("19 色");

  await dialog2.locator(".scan-swatches summary").click();
  await dialog2.getByLabel("离线色数上限").check();
  const maxSlider = dialog2.getByLabel("离线最大色数");
  await maxSlider.fill("13");
  await expect(dialog2.locator(".scan-stats")).toContainText("13 色");

  // Saves directly without any false "超出 12 色上限" blocker!
  await btn(dialog2, "进入像素编辑").click();
  await saved(p);
  const worksAfter = (await db(p)).works;
  const newest = worksAfter[0];
  expect(new Set(newest.grid.filter((x) => x >= 0)).size).toBeLessThanOrEqual(13);
});

test("occupancy review defaults to no grants, preserves cancellation and supports partial approval and redo", async ({page:p})=>{
 const bodies=[];
 await mockAI(p,flatChart(REPAIR_CHART),bodies);
 await p.goto("/");
 await connectAI(p);
 acceptDialogs(p);
 const dialog=await scanBoard(p);
 await openAdvancedTools(dialog);
 await btn(dialog,"全图重绘").click();
 const ids=()=>dialog.locator(".scan-grid > span").evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.paletteId)));
 const original=await ids();
 const changes=original.flatMap((id,i)=>(id<0)!==(REPAIR_CHART[i]===-1)?[i]:[]);
 expect(changes.length).toBeGreaterThan(1);
 const modal=p.getByRole("dialog",{name:"核对增删格"});
 await btn(dialog,"AI 修图").click();
 await expect(modal.getByRole("checkbox")).toHaveCount(changes.length);
 await expect(modal.getByRole("checkbox",{checked:true})).toHaveCount(0);
 await modal.getByRole("checkbox").first().check();
 await btn(modal,"取消并保留原稿").click();
 expect(await ids()).toEqual(original);
 await expect(btn(dialog,"撤销修图")).toHaveCount(0);
 await btn(dialog,"AI 修图").click();
 await expect(modal).toBeVisible();
 await expect(modal.getByRole("checkbox",{checked:true})).toHaveCount(0);
 await modal.getByRole("checkbox").first().check();
 await btn(modal,"应用所选改动").click();
 await expect(btn(dialog,"撤销修图")).toBeVisible();
 const after=await ids();
 expect(after[changes[0]]<0).not.toBe(original[changes[0]]<0);
 for(const i of changes.slice(1))expect(after[i]).toBe(original[i]);
 await btn(dialog,"撤销修图").click();
 expect(await ids()).toEqual(original);
 await btn(dialog,"重做调整").click();
 expect(await ids()).toEqual(after);
 expect(bodies).toHaveLength(4);
});

test("read-only review keeps existing unresolved locations, warns on Esc and saves without adding undo steps",async({page:p})=>{
  await mockAI(p,flatChart(REPAIR_CHART),[],{caps:{visionAnalyze:true}});
  let calls=0;
  await p.route("**/api/studio/pipeline",r=>{
    const body=r.request().postDataJSON();
    expect(body.reviewOnly).toBe(true);
    expect(body.maxReviewRounds).toBe(1);
    calls++;
    return r.fulfill({json:{type:"result",ok:true,cols:body.cols,rows:body.rows,draftRevision:body.draftRevision,
      degraded:false,partialWarning:"",reviewRoundsUsed:1,clusters:[],confirmedPaletteIds:[],grid:body.baseGrid,
      reviewIssues:calls===1?[{cellIndex:2,kind:"occluded"}]:[],steps:[{id:"review",status:"done",index:1,total:1}]}});
  });
  await p.goto("/");
  await connectAI(p);
  acceptDialogs(p);
  const dialog=await scanBoard(p);
  const ids=()=>dialog.locator(".scan-grid > span").evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.paletteId)));
  const grid=await ids();
  await btn(dialog,"仅复核原图（只标疑点）").click();
  await expect(dialog.getByText(/本次新增 1 处/)).toBeVisible();
  await btn(dialog,"仅复核原图（只标疑点）").click();
  await expect(dialog.getByText(/本次新增 0 处，当前 1 处未决/)).toBeVisible();
  await expect(btn(dialog,"撤销本次调整")).toHaveCount(0);
  expect(await ids()).toEqual(grid);
  await p.keyboard.press("Escape");
  const guard=dialog.getByRole("region",{name:"未保存修改提醒"});
  await expect(guard).toContainText("1 处未决批注");
  await btn(guard,"先保存副本").click();
  await saved(p);
  const [work]=(await db(p)).works;
  expect(work.grid).toEqual(grid);
  expect(work.scanFlags.find(f=>f.i===2)).toMatchObject({kind:"occluded",source:"ai-occluded"});
  expect(calls).toBe(2);
});

test("AC-05 (N4 & B1): read-only review annotations block hash jumps, goBack and goForward without scanSentinel leaks or forward-stack corruption", async ({
  page: p,
}) => {
  await mockAI(p, flatChart(REPAIR_CHART), [], { caps: { visionAnalyze: true } });
  await p.route("**/api/studio/pipeline", (r) => {
    const body = r.request().postDataJSON();
    return r.fulfill({
      json: {
        type: "result",
        ok: true,
        cols: body.cols,
        rows: body.rows,
        draftRevision: body.draftRevision,
        degraded: false,
        partialWarning: "",
        reviewRoundsUsed: 1,
        clusters: [],
        confirmedPaletteIds: [],
        grid: body.baseGrid.slice(),
        reviewIssues: [{ cellIndex: 1, kind: "color" }],
        steps: [{ id: "review", status: "done", index: 1, total: 1 }],
      },
    });
  });

  // B1 Repro A: about:blank -> /#首页 -> scan with unsaved annotation -> discard close -> 1 goBack() returns to about:blank and scanSentinel is cleared
  await p.goto("about:blank");
  await p.goto("/#首页");
  await connectAI(p);
  acceptDialogs(p);

  let dialog = await scanBoard(p);
  await btn(dialog, "仅复核原图（只标疑点）").click();
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();
  await btn(dialog, "关闭").click();
  let guard = dialog.getByRole("region", { name: "未保存修改提醒" });
  await expect(guard).toContainText("还有 1 处未决批注");
  await btn(guard, "放弃本次修改并关闭").click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => p.evaluate(() => window.history.state?.scanSentinel ?? null))
    .toBeNull();
  await p.goBack();
  expect(p.url()).toBe("about:blank");

  // Re-enter /#首页: test hash jump interception + immediate save race + goBack()
  await p.goto("/#首页");
  await connectAI(p);
  dialog = await scanBoard(p);
  await btn(dialog, "仅复核原图（只标疑点）").click();
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();

  await p.evaluate(() => {
    window.location.hash = "作品库";
  });
  guard = dialog.getByRole("region", { name: "未保存修改提醒" });
  await expect(guard).toContainText("还有 1 处未决批注");
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#首页");
  await btn(guard, "继续核对").click();
  await expect(guard).toHaveCount(0);

  // Real browser goBack() on #首页 must ALSO keep dialog & annotations intact
  await p.goBack();
  await p.waitForTimeout(200);
  await expect(dialog).toBeVisible();
  await expect(guard).toContainText("还有 1 处未决批注");
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();

  // Save work -> transitions cleanly to #work/<id> and persists scanFlags details
  await btn(dialog, "进入像素编辑").click();
  await saved(p);
  const workUrl = p.url();
  expect(workUrl).toMatch(/#work\//);
  const hintDetails = p.locator("details.scan-hint");
  await expect(hintDetails).toBeVisible();
  await hintDetails.locator("summary").click();
  await expect(hintDetails).toContainText(/第 1 行第 2 列 · 颜色/);

  // Retake from #work/<id> -> run read-only review -> real browser goBack()
  await btn(p, "显示").click();
  await btn(p, "重新框选实拍照片").click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "retake.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await btn(dialog, "仅复核原图（只标疑点）").click();
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();

  await p.goBack();
  await p.waitForTimeout(200);
  await expect(dialog).toBeVisible();
  expect(p.url()).toBe(workUrl);
  const retakeGuard = dialog.getByRole("region", { name: "未保存修改提醒" });
  await expect(retakeGuard).toContainText("还有 1 处未决批注");
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();

  // Discard and close -> 1 goBack() cleanly returns to #首页 (history stack intact!)
  await btn(retakeGuard, "放弃本次修改并关闭").click();
  await expect(dialog).toHaveCount(0);
  await p.goBack();
  await expect(p.getByRole("heading", { name: "工作台" })).toBeVisible();

  // B1 Repro B: #首页 -> #创作 -> #作品库 -> goBack() to #创作 -> open scan + annotation -> goForward() blocked WITHOUT overwriting forward #作品库 slot!
  const nav = p.getByRole("navigation", { name: "工作室导航" });
  await nav.getByRole("button", { name: "创作" }).click();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#创作");
  await nav.getByRole("button", { name: "作品库" }).click();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#作品库");
  await p.goBack();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#创作");

  await p.getByRole("button", { name: /^实拍还原/ }).click();
  dialog = p.getByRole("dialog", { name: "实拍还原" });
  await dialog.getByLabel("宽（格）").fill("8");
  await dialog.getByLabel("高（格）").fill("8");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "board.png",
    mimeType: "image/png",
    buffer: photo(),
  });
  await expect(dialog.getByText(/左上 \(20, 20\)/)).toBeVisible();
  await btn(dialog, "开始还原").click();
  await expect(dialog.getByRole("heading", { name: /核对豆稿/ })).toBeVisible();
  await btn(dialog, "仅复核原图（只标疑点）").click();
  await expect(dialog.getByRole("region", { name: "AI 原图复核" })).toBeVisible();

  await p.goForward();
  guard = dialog.getByRole("region", { name: "未保存修改提醒" });
  await expect(guard).toContainText("还有 1 处未决批注");
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#创作");

  await btn(guard, "放弃本次修改并关闭").click();
  await expect(dialog).toHaveCount(0);
  await p.goForward();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#作品库");
  await p.goBack();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#创作");
  await p.goBack();
  await expect
    .poll(() => decodeURIComponent(new URL(p.url()).hash))
    .toBe("#首页");
});

test("AC-05, AC-06 & B2: occupancy review 0-checked recolor copy + batch selection without 24 popups, Step 3 stockOnly resize blocks optical beads, and 710x820 zero overflow", async ({
  page: p,
}) => {
  await p.setViewportSize({ width: 710, height: 820 });
  // REPAIR_CHART has both additions (empty -> bead), deletions (bead -> empty) and recolored cells vs TRUTH
  await mockAI(p, flatChart(REPAIR_CHART), []);
  await p.goto("/");
  // Seed stock with optical P12 and solid H7/C3 across both 2.6mm and 5mm specs to test B2 Step 3 stockOnly resize filter
  await p.evaluate(async () => {
    const { readDB, commit, ledger } = await import("/src/studio/model.ts");
    const cur = await readDB();
    const next = ledger(cur, "测试库存", {
      "MARD · 2.6 mm/P12": 200,
      "MARD · 2.6 mm/H7": 200,
      "MARD · 2.6 mm/C3": 200,
      "MARD · 5 mm/P12": 200,
      "MARD · 5 mm/H7": 200,
      "MARD · 5 mm/C3": 200,
    });
    await commit(cur.rev, { ...next, rev: cur.rev + 1 });
  });
  await p.reload();
  await connectAI(p);
  acceptDialogs(p);

  const dialog = await scanBoard(p);
  const over710 = await overflowOf(dialog);
  expect(over710.doc).toBeLessThanOrEqual(1);

  await openAdvancedTools(dialog);
  await btn(dialog, "全图重绘").click();
  await btn(dialog, "AI 修图").click();

  const modal = p.getByRole("dialog", { name: "核对增删格" });
  await expect(modal).toBeVisible();
  await expect(modal.getByRole("checkbox", { checked: true })).toHaveCount(0);
  // M1/F3: 0 checked + recolored > 0 shows explicit recolor-only label
  await expect(
    modal.getByRole("button", { name: /^仅应用 \d+ 格改色（不增删）$/ }),
  ).toBeVisible();

  // Batch group buttons: 仅选新增, 仅选删除, 全选增删, 清空勾选
  await modal.getByRole("button", { name: /^仅选新增/ }).click();
  const addedChecked = await modal.getByRole("checkbox", { checked: true }).count();
  expect(addedChecked).toBeGreaterThan(0);
  await expect(btn(modal, "应用所选改动")).toBeVisible();

  await modal.getByRole("button", { name: /^仅选删除/ }).click();
  const deletedChecked = await modal.getByRole("checkbox", { checked: true }).count();
  expect(deletedChecked).toBeGreaterThan(0);

  const totalBoxes = await modal.getByRole("checkbox").count();
  await modal.getByRole("button", { name: /^全选增删/ }).click();
  await expect(modal.getByRole("checkbox", { checked: true })).toHaveCount(totalBoxes);

  await btn(modal, "清空勾选").click();
  await expect(modal.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(
    modal.getByRole("button", { name: /^仅应用 \d+ 格改色（不增删）$/ }),
  ).toBeVisible();

  await modal.getByRole("button", { name: /^仅选新增/ }).click();
  await btn(modal, "应用所选改动").click();
  await expect(btn(dialog, "撤销修图")).toBeVisible();
  expect((await overflowOf(dialog)).doc).toBeLessThanOrEqual(1);

  // B2/F2: Step 3 stockOnly + commitGridSize under default MARD-249 must never leak P12 optical beads
  await btn(dialog, "全部展开").click();
  await dialog.getByLabel("仅用豆仓有货色号").check();
  const colsInput = dialog.getByLabel("列数");
  await colsInput.fill("9");
  await colsInput.press("Enter");
  await expect(dialog.locator(".scan-stats")).toContainText("9 × 8 格");
  await dialog.locator(".scan-swatches summary").click();
  await expect(dialog.locator(".scan-materials")).not.toContainText("P12");
});
