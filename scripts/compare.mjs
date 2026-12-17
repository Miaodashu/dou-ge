import { drawFrame } from "../src/render/frame.mjs";
// Offline comparison against a user-supplied exported trial. No sample files bundled.
import { loadImage, createCanvas } from "@napi-rs/canvas";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const [src, record, destination, index = "0"] = process.argv.slice(2);
if (!destination)
  throw Error(
    "Usage: node compare.mjs source.jpg records.json report.html [recordIndex]",
  );
const { codes, data } = JSON.parse(readFileSync(record, "utf8"));
const palette = JSON.parse(readFileSync(new URL("../src/assets/palette.json", import.meta.url), "utf8"));
assert.deepEqual(codes, Object.keys(palette));
const trial = data[+index],
  { w, h, max, ink, remove, frame } = trial.config;
const target = trial.edits[7];
assert.ok(w >= 1 && w <= 128 && h >= 1 && h <= 128 && target?.length === w * h);
const img = await loadImage(src);
function sample(n) {
  const c = createCanvas(w * n, h * n),
    ctx = c.getContext("2d");
  drawFrame(c, img, frame);
  return ctx.getImageData(0, 0, c.width, c.height).data;
}
const worker = {
  postMessage(g) {
    this.g = g;
  },
};
const bundle = readdirSync("dist/assets").find(
  (f) => f.startsWith("engine-") && f.endsWith(".js"),
);
new Function("self", readFileSync("dist/assets/" + bundle, "utf8"))(worker);
worker.onmessage({
  data: {
    pixels: sample(6),
    detail: sample(16),
    w,
    h,
    max,
    ink,
    remove,
    outline: false,
    shadows: false,
  },
});
const baseline = worker.g[7];
worker.onmessage({
  data: { w, h, max, ink, reuse: true, outline: true, shadows: true },
});
const next = worker.g[7];
const count = (a, b) => a.reduce((n, x, i) => n + (x !== b[i]), 0);
const fixed = next.filter(
  (v, i) => v === target[i] && baseline[i] !== v,
).length;
const worse = baseline.filter(
  (v, i) => v === target[i] && next[i] !== v,
).length;
const stats = {
  originalMismatch: count(baseline, trial.grids[7]),
  before: count(baseline, target),
  after: count(next, target),
  fixed,
  worse,
  stillDifferent: count(next, baseline) - fixed - worse,
};
console.log(stats);
const show = [baseline, next, target];
function plot(grid, diff) {
  const s = 16,
    c = createCanvas(w * s, h * s),
    ctx = c.getContext("2d");
  grid.forEach((id, i) => {
    const color = palette[codes[id]];
    if (!color && (!diff || target[i] === id)) return;
    ctx.fillStyle =
      diff && target[i] !== id
        ? id < 0
          ? "#1275bc"
          : target[i] < 0
            ? "#d94932"
            : "#ce8421"
        : color;
    ctx.globalAlpha = diff && target[i] === id ? 0.22 : 1;
    ctx.fillRect((i % w) * s, Math.floor(i / w) * s, s, s);
  });
  return c.toDataURL();
}
const report = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>豆格 · 手修稿对比</title><style>
body{font:15px/1.7 system-ui;color:#183e36;margin:3%;background:#f4f6f3}section{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}article{padding:15px;background:white;border-radius:16px}img{width:100%;image-rendering:pixelated;background:#dce7e2}button{border:none;color:white;padding:12px;background:#166953;border-radius:8px;font:inherit}h2{font-size:17px}small{color:#49615a}body:not(.diff) .marks,.diff .plain{display:none}@media(max-width:730px){section{grid-template-columns:1fr}}</style>
<h1>精细像素化 · ${w} × ${h}</h1>
<p>相同取景与采样，色数上限 ${+max}。新版有 ${fixed} 格更贴近手修稿，${worse} 格偏离，另有 ${stats.stillDifferent} 格改后仍不一致。</p>
<button onclick="this.textContent=document.body.classList.toggle('diff')?'查看实际豆色':'标出与手修稿不同的格子'">标出与手修稿不同的格子</button>
<p class="marks">🟠 需换色　🔴 需删除　🔵 需补豆</p>
<section>${show.map((g, i) => `<article><h2>${["关闭优化", "开启优化", "你的手修稿"][i]}</h2><img alt="拼豆预览" class="plain" src="${plot(g, false)}"><img alt="差异分布" class="marks" src="${plot(g, i !== 2)}"><small>${g.filter((x) => x >= 0).length} 颗 · ${new Set(g.filter((x) => x >= 0)).size} 色　${i !== 2 ? "差 " + count(g, target) + " 格" : "对照目标"}</small></article>`).join("")}</section>
<p>采用本地离线缩放。关闭优化的结果与浏览器原始自动稿相差 ${stats.originalMismatch} 格。差异按格子位置和色号统计，不能直接等同于操作次数或审美评分。</p></html>`;
writeFileSync(destination, report, { flag: "wx" });
