// Offline buildability benchmark for the local "wash" pipeline.
//
// Compares the plain full-frame conversion against the auto-trim + four-plan
// CraftScore winner on a deterministic synthetic fixture set (or a local
// manifest of images). Everything runs in-process with the real bundled engine;
// no network call is ever made.
//
// Usage:
//   node scripts/ai-harness-eval.mjs <outDir> [--manifest <samples.json>]
//
// Refuses to overwrite an existing report/summary, and refuses manifests that
// point at remote URLs.
import { buildSync } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import vm from "node:vm";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REMOTE = /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i;

class CliError extends Error {}

function fail(message) {
  throw new CliError(message);
}

function parseArgs(argv) {
  const out = { outDir: "", manifest: "" };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--manifest") {
      const next = argv[++i];
      if (!next) fail("--manifest 需要一个本地文件路径");
      out.manifest = next;
    } else if (arg.startsWith("--manifest=")) {
      out.manifest = arg.slice("--manifest=".length);
    } else if (arg.startsWith("--")) {
      fail(`未知参数：${arg}`);
    } else rest.push(arg);
  }
  if (rest.length !== 1) fail("用法：node scripts/ai-harness-eval.mjs <outDir> [--manifest <samples.json>]");
  out.outDir = rest[0];
  if (REMOTE.test(out.outDir.trim())) fail("输出目录必须是本地路径，拒绝远程地址");
  return out;
}

function assertLocal(value, label) {
  if (typeof value !== "string" || !value.trim())
    fail(`${label} 缺少本地路径`);
  const raw = value.trim();
  if (REMOTE.test(raw) || /^https?:\/\//i.test(raw))
    fail(`${label} 必须是本地路径，拒绝远程 URL：${raw}`);
  return raw;
}

// --- Real engine in a Node-side "Worker" -----------------------------------

const engineBundle = buildSync({
  stdin: {
    contents: "import './engine'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "iife",
});
const engineSelf = {
  postMessage(v) {
    this.result = v;
  },
};
vm.runInNewContext(engineBundle.outputFiles[0].text, { self: engineSelf });

class NodeImage {
  constructor() {
    this._loaded = null;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
  }
  set src(value) {
    this._src = value;
  }
  get src() {
    return this._src;
  }
  get width() {
    return this.naturalWidth;
  }
  get height() {
    return this.naturalHeight;
  }
  async decode() {
    const im = await loadImage(this._src);
    this._loaded = im;
    this.naturalWidth = im.width;
    this.naturalHeight = im.height;
  }
}

globalThis.document = {
  createElement(tag) {
    if (tag !== "canvas") throw Error("unsupported element " + tag);
    const canvas = createCanvas(1, 1);
    const getContext = canvas.getContext.bind(canvas);
    canvas.getContext = (type, options) => {
      const ctx = getContext(type, options);
      if (type === "2d" && !ctx.__dougePatched) {
        const drawImage = ctx.drawImage.bind(ctx);
        ctx.drawImage = (img, ...rest) =>
          drawImage(img && img._loaded ? img._loaded : img, ...rest);
        ctx.__dougePatched = true;
      }
      return ctx;
    };
    return canvas;
  },
};
globalThis.Image = NodeImage;
globalThis.Worker = class {
  constructor() {
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
  }
  postMessage(data) {
    engineSelf.postMessage = (result) => this.onmessage?.({ data: result });
    try {
      engineSelf.onmessage({ data });
    } catch (e) {
      this.onerror?.(e);
    }
  }
  terminate() {}
};

const runnerBundle = buildSync({
  stdin: {
    contents: "export * from './wash-runner'",
    resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const runnerDir = mkdtempSync(join(tmpdir(), "douge-harness-eval-"));
const runnerFile = join(runnerDir, "wash-runner.mjs");
writeFileSync(runnerFile, runnerBundle.outputFiles[0].contents);
const { runWashPipeline } = await import(pathToFileURL(runnerFile).href);
rmSync(runnerDir, { recursive: true, force: true });

// --- Palette + rendering helpers -------------------------------------------

const palette = JSON.parse(
  readFileSync(join(ROOT, "src/assets/palette.json"), "utf8"),
);
const colors = Object.values(palette);
const codes = Object.keys(palette);

function gridDataUrl(grid, w, h, cell = 7) {
  const canvas = createCanvas(w * cell, h * cell);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < grid.length; i++) {
    const id = grid[i];
    if (id < 0 || !colors[id]) continue;
    ctx.fillStyle = colors[id];
    ctx.fillRect((i % w) * cell, Math.floor(i / w) * cell, cell, cell);
  }
  return canvas.toDataURL("image/png");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --- Built-in synthetic fixture set (>= 6 difficulty classes) ---------------

function drawScene(width, height, fill, paint) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, width, height);
  paint(ctx, width, height);
  return canvas.toDataURL("image/png");
}

function builtInSamples() {
  const samples = [];
  samples.push({
    id: "S01",
    title: "宽白边小主体",
    category: "宽白边小主体",
    size: 29,
    maxColors: 16,
    pendant: false,
    make: () =>
      drawScene(480, 480, "#ffffff", (ctx) => {
        ctx.fillStyle = "#2f6f9f";
        ctx.beginPath();
        ctx.ellipse(350, 330, 48, 52, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#f0c14b";
        ctx.beginPath();
        ctx.ellipse(350, 348, 24, 18, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#241c33";
        for (const dx of [-16, 16]) {
          ctx.beginPath();
          ctx.ellipse(350 + dx, 316, 6, 8, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      }),
  });
  samples.push({
    id: "S02",
    title: "米灰底插画",
    category: "米灰底插画",
    size: 29,
    maxColors: 16,
    pendant: false,
    make: () =>
      drawScene(400, 400, "#e8e4dc", (ctx) => {
        ctx.fillStyle = "#d16a4f";
        ctx.beginPath();
        ctx.ellipse(200, 200, 78, 96, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#f7e0a8";
        ctx.beginPath();
        ctx.ellipse(200, 236, 44, 34, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#2b2438";
        for (const dx of [-28, 28]) {
          ctx.beginPath();
          ctx.ellipse(200 + dx, 172, 9, 12, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      }),
  });
  samples.push({
    id: "S03",
    title: "AI 伪像素偏移网格",
    category: "AI 伪像素偏移网格",
    size: 29,
    maxColors: 16,
    pendant: false,
    make: () =>
      drawScene(400, 400, "#ffffff", (ctx) => {
        const pattern = [
          "..####..",
          ".######.",
          "##.##.##",
          "########",
          "#.####.#",
          "##.##.##",
          ".######.",
          "..####..",
        ];
        const cell = 18;
        const ox = 112,
          oy = 112;
        pattern.forEach((row, y) => {
          for (let x = 0; x < row.length; x++) {
            if (row[x] !== "#") continue;
            ctx.fillStyle = (x + y) % 3 === 0 ? "#e88b4f" : "#23202b";
            ctx.fillRect(ox + x * cell + 5, oy + y * cell + 5, cell, cell);
          }
        });
      }),
  });
  samples.push({
    id: "S04",
    title: "细连接挂件",
    category: "细连接挂件",
    size: 24,
    maxColors: 8,
    pendant: true,
    make: () =>
      drawScene(360, 360, "#ffffff", (ctx) => {
        ctx.fillStyle = "#3a5a9f";
        ctx.beginPath();
        ctx.ellipse(180, 140, 38, 38, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(180, 230, 38, 38, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillRect(177, 150, 6, 70);
        ctx.fillStyle = "#f0c14b";
        ctx.beginPath();
        ctx.ellipse(180, 230, 14, 14, 0, 0, Math.PI * 2);
        ctx.fill();
      }),
  });
  samples.push({
    id: "S05",
    title: "高频杂色噪点",
    category: "高频杂色噪点",
    size: 29,
    maxColors: 16,
    pendant: false,
    make: () =>
      drawScene(400, 400, "#ffffff", (ctx) => {
        ctx.fillStyle = "#4c8f6b";
        ctx.beginPath();
        ctx.ellipse(200, 200, 80, 90, 0, 0, Math.PI * 2);
        ctx.fill();
        let seed = 17;
        const rand = () => {
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          return seed / 0x7fffffff;
        };
        const paletteNoise = [
          "#c0392b",
          "#2f6f9f",
          "#f0c14b",
          "#8e44ad",
          "#e67e22",
        ];
        for (let k = 0; k < 140; k++) {
          const x = 110 + Math.floor(rand() * 180);
          const y = 100 + Math.floor(rand() * 200);
          ctx.fillStyle = paletteNoise[k % paletteNoise.length];
          ctx.fillRect(x, y, 3, 3);
        }
      }),
  });
  samples.push({
    id: "S06",
    title: "分离碎块",
    category: "分离碎块",
    size: 29,
    maxColors: 16,
    pendant: false,
    make: () =>
      drawScene(400, 400, "#ffffff", (ctx) => {
        ctx.fillStyle = "#23202b";
        ctx.beginPath();
        ctx.ellipse(160, 150, 40, 40, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#d94b4b";
        ctx.beginPath();
        ctx.ellipse(240, 150, 26, 26, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#2f6f9f";
        ctx.beginPath();
        ctx.ellipse(200, 240, 18, 18, 0, 0, Math.PI * 2);
        ctx.fill();
      }),
  });
  return samples;
}

function loadManifestSamples(manifestPath) {
  const raw = assertLocal(manifestPath, "清单路径");
  if (!existsSync(raw)) fail(`找不到清单文件：${raw}`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(raw, "utf8"));
  } catch {
    fail("清单不是合法的 JSON 文件");
  }
  const list = Array.isArray(doc) ? doc : doc?.samples;
  if (!Array.isArray(list) || !list.length)
    fail("清单缺少非空的 samples 数组");
  const base = dirname(resolve(raw));
  const mime = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  };
  return list.map((entry, index) => {
    const id = String(entry?.id ?? `M${String(index + 1).padStart(2, "0")}`);
    const path = assertLocal(entry?.path, `样本 ${id} 的路径`);
    const full = resolve(base, path);
    if (!existsSync(full)) fail(`样本 ${id} 的本地文件不存在：${path}`);
    const ext = extname(full).toLowerCase();
    const type = mime[ext];
    if (!type) fail(`样本 ${id} 仅支持 PNG / JPEG / WebP`);
    const size = Number.isInteger(entry?.size) ? entry.size : 29;
    if (size < 8 || size > 128) fail(`样本 ${id} 的 size 须在 8..128`);
    let maxColors = 16;
    if (entry?.maxColors !== undefined) {
      if (
        !Number.isInteger(entry.maxColors) ||
        entry.maxColors < 2 ||
        entry.maxColors > 64
      )
        fail(`样本 ${id} 的 maxColors 须为 2..64 的整数`);
      maxColors = entry.maxColors;
    }
    return {
      id,
      title: String(entry?.title ?? entry?.name ?? id),
      category: String(entry?.category ?? "本地样本"),
      size,
      maxColors,
      pendant: entry?.pendant === true,
      make: () =>
        `data:${type};base64,${readFileSync(full).toString("base64")}`,
    };
  });
}

// --- Run + report ----------------------------------------------------------

const args = parseArgs(process.argv.slice(2));
const samples = args.manifest
  ? loadManifestSamples(args.manifest)
  : builtInSamples();

const outDir = resolve(args.outDir);
const summaryPath = join(outDir, "summary.json");
const reportPath = join(outDir, "ai-benchmark-report.html");
if (existsSync(summaryPath) || existsSync(reportPath))
  fail(`输出文件已存在，拒绝覆盖：${outDir}`);

mkdirSync(outDir, { recursive: true });

const rows = [];
for (const sample of samples) {
  const dataUrl = sample.make();
  const started = Date.now();
  const result = await runWashPipeline({
    beforeSource: dataUrl,
    afterSource: dataUrl,
    size: sample.size,
    maxColors: sample.maxColors,
    isPendant: sample.pendant,
  });
  const elapsed = Date.now() - started;
  const pick = (score) => ({
    total: score.total,
    borderCleanliness: score.borderCleanliness,
    subjectOccupancy: score.subjectOccupancy,
    connectivity: score.connectivity,
    featureSurvival: score.featureSurvival,
    colorPurity: score.colorPurity,
    partsCount: score.partsCount,
    weakBridges: score.weakBridges,
    confettiCount: score.confettiCount,
  });
  rows.push({
    id: sample.id,
    title: sample.title,
    category: sample.category,
    size: sample.size,
    pendant: sample.pendant,
    planLabel: result.planLabel,
    trimmed: result.trimmed,
    elapsedMs: elapsed,
    plain: pick(result.beforeScore),
    wash: pick(result.afterScore),
    improvement: result.afterScore.total - result.beforeScore.total,
    beforeImage: gridDataUrl(result.before, sample.size, sample.size),
    afterImage: gridDataUrl(result.after, result.afterCfg.w, result.afterCfg.h),
  });
  console.log(
    `[${sample.id}] ${sample.title}: 普通直转 ${result.beforeScore.total} → 洗图 ${result.afterScore.total}（${result.planLabel}）`,
  );
}

const avg = (key) =>
  Math.round(
    (rows.reduce((sum, row) => sum + row.wash[key], 0) / rows.length) * 10,
  ) / 10;
const avgPlain = (key) =>
  Math.round(
    (rows.reduce((sum, row) => sum + row.plain[key], 0) / rows.length) * 10,
  ) / 10;

const summary = {
  tool: "ai-harness-eval",
  version: 1,
  network: false,
  generatedAt: new Date().toISOString(),
  sampleCount: rows.length,
  averages: {
    plainTotal: avgPlain("total"),
    washTotal: avg("total"),
    improvement: Math.round((avg("total") - avgPlain("total")) * 10) / 10,
    plainPartsCount: avgPlain("partsCount"),
    washPartsCount: avg("partsCount"),
    plainWeakBridges: avgPlain("weakBridges"),
    washWeakBridges: avg("weakBridges"),
    plainConfettiCount: avgPlain("confettiCount"),
    washConfettiCount: avg("confettiCount"),
    elapsedMs: Math.round(
      rows.reduce((sum, row) => sum + row.elapsedMs, 0) / rows.length,
    ),
  },
  samples: rows.map(({ beforeImage, afterImage, ...rest }) => rest),
};
writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

const htmlRows = rows
  .map(
    (row) => `<tr>
  <td><b>${escapeHtml(row.id)}</b><br>${escapeHtml(row.title)}</td>
  <td>${escapeHtml(row.category)}${row.pendant ? " · 挂件" : ""}</td>
  <td><img src="${row.beforeImage}" alt="普通直转 ${escapeHtml(row.title)}"></td>
  <td><img src="${row.afterImage}" alt="洗图后 ${escapeHtml(row.title)}"></td>
  <td>${row.plain.total} → <b>${row.wash.total}</b><br><small>${row.improvement >= 0 ? "+" : ""}${row.improvement}</small></td>
  <td>${row.plain.partsCount} → ${row.wash.partsCount}</td>
  <td>${row.plain.weakBridges} → ${row.wash.weakBridges}</td>
  <td>${row.plain.confettiCount} → ${row.wash.confettiCount}</td>
  <td>${escapeHtml(row.planLabel)}<br><small>${row.elapsedMs} ms</small></td>
</tr>`,
  )
  .join("\n");

const report = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>豆格 AI 洗图离线基准报告</title>
<style>
  body { font: 14px/1.5 -apple-system, "PingFang SC", sans-serif; margin: 24px; color: #1e2a28; background: #f7faf9; }
  h1 { margin: 0 0 6px; }
  p.meta { margin: 0 0 18px; color: #536663; }
  table { width: 100%; border-collapse: collapse; background: #fff; }
  th, td { border: 1px solid #d9e3e1; padding: 8px; vertical-align: middle; text-align: left; }
  th { background: #edf3f1; position: sticky; top: 0; }
  img { width: 140px; height: 140px; image-rendering: pixelated; border: 1px solid #d9e3e1; background: #fff; }
  small { color: #536663; }
</style>
</head>
<body>
<h1>豆格 AI 洗图离线基准报告</h1>
<p class="meta">${rows.length} 组样本 · 零网络 · 普通直转均分 ${summary.averages.plainTotal} → 本地洗图择优均分 ${summary.averages.washTotal}（+${summary.averages.improvement}）</p>
<table>
<thead>
<tr><th>样本</th><th>类别</th><th>普通直转</th><th>本地洗图择优</th><th>CraftScore</th><th>连通块</th><th>细连接</th><th>杂豆</th><th>方案 / 耗时</th></tr>
</thead>
<tbody>
${htmlRows}
</tbody>
</table>
</body>
</html>
`;
writeFileSync(reportPath, report);
console.log(`已写出 ${summaryPath} 与 ${reportPath}`);
