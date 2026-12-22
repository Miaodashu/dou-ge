// Old vs new `craftScore`, rendered side by side on real fixtures plus the
// pathological case that motivated the change.
//
// Why a picture: the defect is not visible in numbers alone. The old scorer
// reported "0 块浮豆" on a board made of 300 disconnected single beads, which
// reads as a *perfect* chart -- the failure is only obvious when you look at the
// grid next to the number.
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage, ImageData } from "@napi-rs/canvas";
import { writeFileSync, mkdirSync } from "node:fs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const algorithm = (specifier, extra = "") => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `export * from '${specifier}';${extra}`,
      resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  return Buffer.from(outputFiles[0].contents).toString("base64");
};

const { structure, paletteRgb, paletteCodes } = await import(
  "data:text/javascript;base64," +
    algorithm("./structure", "export * from './color'")
);

// ---------------------------------------------------------------------------
// The two scorers
// ---------------------------------------------------------------------------

// BEFORE: exactly what shipped until this session. Only components of >= 4 cells
// counted as floating, so single stray beads were invisible -- and a board made
// entirely of them scored 90.
function craftScoreOld(grid, w, h) {
  let beads = 0;
  const colors = new Set();
  for (const v of grid) if (v >= 0) (beads++, colors.add(v));
  if (!beads)
    return { total: 0, beads: 0, parts: 0, weak: 0, colors: 0, strays: 0 };

  const { parts, weak } = structure(grid.slice(), w, 128);
  const big = parts.filter((p) => p.length >= 4).length;
  const floating = Math.max(0, big - 1);

  let score = 100;
  score -= Math.min(30, floating * 10);
  score -= Math.min(25, weak.length * 0.6);
  score -= Math.min(20, Math.max(0, colors.size - 16) * 2);
  score -= Math.min(15, Math.max(0, 60 - (beads / (w * h)) * 100) * 0.25);

  return {
    total: Math.max(0, Math.round(score)),
    beads,
    parts: parts.length,
    weak: weak.length,
    colors: colors.size,
    strays: 0, // the old scorer had no notion of a stray bead
  };
}

// AFTER: the current implementation, kept in sync by importing it rather than
// copying it. A copy would drift and the comparison would stop meaning anything.
const { craftScore: craftScoreNew } = await import(
  "data:text/javascript;base64," + algorithm("./draft-repair")
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function blank(w, h) {
  return Array(w * h).fill(-1);
}

function disk(w, h, id, cx, cy, rx, ry) {
  const g = blank(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - cx) / rx,
        dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) g[y * w + x] = id;
    }
  }
  return g;
}

const code = (c) => {
  const i = paletteCodes.indexOf(c);
  if (i < 0) throw Error(`missing ${c}`);
  return i;
};
const BLACK = code("H7"),
  WHITE = code("H1"),
  RED = code("A1"),
  BLUE = code("C3");

// The defect, reproduced: 300 beads, no two touching.
function confetti(w, h, id) {
  const g = blank(w, h);
  for (let y = 2; y < h - 2; y += 3)
    for (let x = 2; x < w - 2; x += 3) g[y * w + x] = id;
  return g;
}

const CASES = [];

// `buildable` is the ground truth for each fixture, decided by looking at the
// grid rather than by any score: can a person lay these beads and iron them into
// one piece? Without it the verdict is the scorer grading its own homework -- the
// old image said "❌ 坏图纸得了高分" next to a *warning*, which is backwards.
// With it, each cell can be judged right or wrong against reality.

// 1. The pathological case that started this: fully disconnected single beads.
{
  const w = 30,
    h = 30;
  const g = confetti(w, h, BLACK);
  CASES.push({
    label: "互不相连的单豆阵列",
    note: "旧版报告「0 块浮豆」——整张图一颗都拼不到一起",
    grid: g,
    w,
    h,
    buildable: false,
  });
}

// 2. A healthy pendant: one connected blob with a margin.
{
  const w = 24,
    h = 24;
  const g = disk(w, h, BLACK, (w - 1) / 2, (h - 1) / 2, 9, 9);
  CASES.push({
    label: "健康挂件（单块、留边）",
    note: "两版应当一致——改动不能误伤好图纸",
    grid: g,
    w,
    h,
    buildable: true,
  });
}

// 3. One detached island: the case the old scorer *did* catch. Kept as a control,
// so the comparison shows the change is additive rather than a rewrite.
{
  const w = 24,
    h = 24;
  const g = blank(w, h);
  for (let y = 2; y <= 12; y++)
    for (let x = 3; x <= 20; x++) g[y * w + x] = BLACK;
  for (let y = 16; y <= 20; y++)
    for (let x = 4; x <= 8; x++) g[y * w + x] = BLUE;
  CASES.push({
    label: "一块脱离主体的小岛",
    note: "旧版抓得到，两版都该重罚",
    grid: g,
    w,
    h,
    buildable: false,
  });
}

// 4. A real scan: 哪吒 53x78, the actual fixture this scorer has to judge.
{
  const algorithm2 = (specifier, extra = "") => {
    const { outputFiles } = buildSync({
      stdin: {
        contents: `export * from '${specifier}';${extra}`,
        resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
      },
      bundle: true,
      write: false,
      format: "esm",
    });
    return Buffer.from(outputFiles[0].contents).toString("base64");
  };
  const B = await import(
    "data:text/javascript;base64," +
      algorithm2("./board-scan", "export * from './color'")
  );
  const readImage = async (p) => {
    const img = await loadImage(p);
    const c = createCanvas(img.width, img.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return {
      rgba: new Uint8ClampedArray(
        ctx.getImageData(0, 0, img.width, img.height).data,
      ),
      width: img.width,
      height: img.height,
    };
  };
  const quad = await (async () => {
    const img = await readImage(
      new URL(
        "../tests/fixtures/board-scan/photo-wip-nezha.jpg",
        import.meta.url,
      ).pathname,
    );
    const { rgba, width, height } = img;
    const n = width * height;
    const lums = new Float32Array(n),
      as = new Float32Array(n),
      bs = new Float32Array(n);
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      const lab = B.rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]);
      lums[i] = lab[0];
      as[i] = lab[1];
      bs[i] = lab[2];
    }
    const sorted = Float32Array.from(lums).sort();
    const median = sorted[Math.floor(n / 2)];
    const bins = new Float64Array(64);
    for (let i = 0; i < n; i++)
      bins[Math.min(63, Math.max(0, Math.floor(lums[i] * 64)))]++;
    let bb = -1,
      bsc = -1;
    for (let b = 0; b < 64; b++) {
      if ((b + 0.5) / 64 < Math.max(0.35, median)) continue;
      if (bins[b] > bsc) ((bsc = bins[b]), (bb = b));
    }
    const lo = bb / 64,
      hi = (bb + 1) / 64;
    let sl = 0,
      sa = 0,
      sb = 0,
      m = 0;
    for (let i = 0; i < n; i++)
      if (lums[i] >= lo && lums[i] < hi)
        ((sl += lums[i]), (sa += as[i]), (sb += bs[i]), m++);
    const ref = [sl / m, sa / m, sb / m];
    const dA = [],
      dB = [];
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const dl = lums[i] - ref[0],
          da = as[i] - ref[1],
          db = bs[i] - ref[2];
        if (Math.hypot(dl, da, db) > 0.09) continue;
        dA.push({ v: x + y, x, y });
        dB.push({ v: x - y, x, y });
      }
    if (dA.length < 64) return null;
    dA.sort((p, q) => p.v - q.v);
    dB.sort((p, q) => p.v - q.v);
    const pick = (a, f) => a[Math.round(f * (a.length - 1))];
    const tl = pick(dA, 0.002),
      brr = pick(dA, 0.998),
      tr = pick(dB, 0.998),
      bl = pick(dB, 0.002);
    return B.isConvexClockwiseQuad(
      [tl, tr, brr, bl].map((p) => ({ x: p.x, y: p.y })),
    )
      ? [tl, tr, brr, bl].map((p) => ({ x: p.x, y: p.y }))
      : null;
  })();
  if (quad) {
    const cols = 53,
      rows = 78;
    const img = await readImage(
      new URL(
        "../tests/fixtures/board-scan/photo-wip-nezha.jpg",
        import.meta.url,
      ).pathname,
    );
    const H = B.computeHomography(cols, rows, quad);
    const warped = B.warpBoardImage(
      img.rgba,
      img.width,
      img.height,
      cols,
      rows,
      H,
      14,
    );
    const feats = B.extractBoardFeatures(warped.rgba, cols, rows, 14);
    const res = B.resolveBoardGrid(feats, cols, rows, {
      scanKind: "pegboard_wip",
      emptySensitivity: 50,
    });
    const beads = res.grid.filter((v) => v >= 0).length;
    CASES.push({
      label: `真实实拍：哪吒 ${cols}×${rows}`,
      note: `识别出 ${beads} 颗豆`,
      grid: res.grid,
      w: cols,
      h: rows,
      // Ground truth is "can you iron this as-is", not "is it worth repairing".
      // The raw scan still has 47 loose beads and open gaps, so as-is it cannot
      // be built; it is a *draft*, which is a different claim. Marking it
      // buildable would make the scorer look wrong for correctly saying "needs
      // work", and the comparison would then argue against its own fix.
      buildable: false,
    });
  }
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function panelFromGrid(grid, cols, rows, scale) {
  const c = createCanvas(cols, rows);
  const ctx = c.getContext("2d");
  const id = ctx.createImageData(cols, rows);
  for (let i = 0; i < cols * rows; i++) {
    const g = grid[i];
    const o = i * 4;
    if (g < 0) {
      id.data[o] = 30;
      id.data[o + 1] = 30;
      id.data[o + 2] = 36;
    } else {
      const [r, gg, b] = paletteRgb[g];
      id.data[o] = r;
      id.data[o + 1] = gg;
      id.data[o + 2] = b;
    }
    id.data[o + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  const out = createCanvas(cols * scale, rows * scale);
  const octx = out.getContext("2d");
  octx.imageSmoothingEnabled = false;
  octx.drawImage(c, 0, 0, cols * scale, rows * scale);
  return out;
}

const CELL = 300; // fixed square for every thumbnail: grids differ wildly in size
const PAD = 20;
const COL = CELL + PAD * 2;
// 300 thumbnail + score block. The verdict baseline sits at y0+490; the next
// row's label needs clear air above it, so this reserves 230 rather than the 190
// that made the two lines collide.
const ROW_H = CELL + 230;
const HEAD = 172;

mkdirSync(new URL("../preview", import.meta.url), { recursive: true });

const cv = createCanvas(COL * 2 + PAD * 4, HEAD + ROW_H * CASES.length + PAD);
const ctx = cv.getContext("2d");
ctx.fillStyle = "#141418";
ctx.fillRect(0, 0, cv.width, cv.height);

// Header
ctx.fillStyle = "#f2f3f5";
ctx.font = "bold 26px sans-serif";
ctx.fillText("craftScore 修改前后对比", PAD * 2, 46);
ctx.fillStyle = "#9aa0a6";
ctx.font = "14px sans-serif";
ctx.fillText(
  "改动：新增「孤立碎豆（strays）」与「主块占比（mainShare）」两个维度 —— 不足 4 格的连通块此前完全不计分",
  PAD * 2,
  74,
);
ctx.fillText(
  "旧版 = 只惩罚 ≥4 格的脱离块　　新版 = 主块占比 < 98% 时平方衰减 + 碎豆按占比惩罚",
  PAD * 2,
  96,
);
ctx.fillText(
  "绿 = 判定与事实相符　　红 = 判错（左侧说明每张图是否真的能开拼）",
  PAD * 2,
  118,
);

// Column headers
const colX = [PAD * 2, PAD * 3 + COL];
ctx.font = "bold 17px sans-serif";
["修改前  craftScore", "修改后  craftScore"].forEach((t, i) => {
  ctx.fillStyle = i ? "#4ec98a" : "#e0716f";
  ctx.fillText(t, colX[i], HEAD - 8);
});

CASES.forEach((cs, row) => {
  const y0 = HEAD + row * ROW_H;
  const a = craftScoreOld(cs.grid, cs.w, cs.h);
  const b = craftScoreNew(cs.grid, cs.w, cs.h);

  // Row separator
  if (row) {
    ctx.strokeStyle = "#26262e";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD, y0 - 10);
    ctx.lineTo(cv.width - PAD, y0 - 10);
    ctx.stroke();
  }

  // Label row
  ctx.fillStyle = "#e8eaed";
  ctx.font = "bold 15px sans-serif";
  ctx.fillText(`${row + 1}. ${cs.label}   ${cs.w}×${cs.h}`, PAD * 2, y0 + 18);
  ctx.fillStyle = "#8b9096";
  ctx.font = "13px sans-serif";
  ctx.fillText(cs.note, PAD * 2, y0 + 38);

  [a, b].forEach((score, col) => {
    const x = colX[col] - (col ? 0 : 0);
    const boxX = col === 0 ? PAD * 2 : PAD * 3 + COL;
    const imgY = y0 + 50;

    // Thumbnail, letterboxed into a fixed square so sizes are comparable
    const scale = Math.max(1, Math.floor(Math.min(CELL / cs.w, CELL / cs.h)));
    const thumb = panelFromGrid(cs.grid, cs.w, cs.h, scale);
    const k = Math.min(CELL / thumb.width, CELL / thumb.height);
    const dw = thumb.width * k,
      dh = thumb.height * k;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      thumb,
      boxX + (CELL - dw) / 2,
      imgY + (CELL - dh) / 2,
      dw,
      dh,
    );

    // Score block under the thumbnail
    const sy = imgY + CELL + 8;
    const total = score.total;
    // Colour by correctness, not by value: a big green number on an unbuildable
    // chart is exactly the bug this comparison documents.
    const wrong = total >= 86 !== cs.buildable;
    ctx.fillStyle = wrong ? "#ff6b6b" : col === 0 ? "#8b9096" : "#4ec98a";
    ctx.font = "bold 30px sans-serif";
    ctx.fillText(String(total), boxX, sy + 30);
    // Measure the number in *its* font, then place the unit 8px after it. The old
    // fixed +46 offset assumed a one-character number and drifted on "100".
    const numW = ctx.measureText(String(total)).width;
    ctx.font = "13px sans-serif";
    ctx.fillStyle = "#8b9096";
    ctx.fillText("分", boxX + numW + 8, sy + 30);

    ctx.font = "13px sans-serif";
    ctx.fillStyle = "#c3c7cc";
    const facts = [
      `豆 ${score.beads} · 色 ${score.colors}`,
      `连通块 ${score.parts} · 细连接 ${score.weak}`,
      `孤立碎豆（strays） ${score.strays ?? "—"}`,
      score.mainShare === undefined
        ? "主块占比 —（旧版没有这个数）"
        : `主块占比 ${(score.mainShare * 100).toFixed(1)}%`,
    ];
    facts.forEach((t, i) => {
      ctx.fillStyle = i === 2 ? (col === 0 ? "#8a6a6a" : "#4ec98a") : "#c3c7cc";
      ctx.fillText(t, boxX, sy + 52 + i * 18);
    });

    // Verdict: compare the score against the ground truth, not against itself.
    // The question each cell answers is "did the number get this right?", which is
    // the whole reason the image exists.
    const pass = total >= 86; // the threshold assist.ts and wash.ts both use
    const correct = pass === cs.buildable;
    const verdict = correct
      ? cs.buildable
        ? "✅ 判对：可用"
        : "✅ 判对：不可拼"
      : cs.buildable
        ? "❌ 误杀：好图纸被判坏"
        : "❌ 漏放：坏图纸被判好";
    ctx.font = "bold 13px sans-serif";
    ctx.fillStyle = correct ? "#4ec98a" : "#ff6b6b";
    ctx.fillText(verdict, boxX, sy + 52 + 4 * 18 + 8);
  });
});

const out = new URL("../preview/craftscore-comparison.png", import.meta.url)
  .pathname;
writeFileSync(out, cv.toBuffer("image/png"));
console.log("wrote preview/craftscore-comparison.png");
// Print the verdicts too, so the correctness claim is checkable from the terminal
// and not only by reading pixels. `assert`-style: a wrong judgement exits nonzero,
// which makes this script usable as a regression check rather than just a picture.
let wrongCount = 0;
for (const cs of CASES) {
  const a = craftScoreOld(cs.grid, cs.w, cs.h);
  const b = craftScoreNew(cs.grid, cs.w, cs.h);
  const oldOk = a.total >= 86 === cs.buildable;
  const newOk = b.total >= 86 === cs.buildable;
  if (!newOk) wrongCount++;
  console.log(
    `${cs.label.padEnd(22)} 旧 ${String(a.total).padStart(3)}${oldOk ? "✓" : "✗"} → 新 ${String(b.total).padStart(3)}${newOk ? "✓" : "✗"}` +
      `  块${String(b.parts).padStart(3)} strays${String(b.strays).padStart(3)}` +
      ` 主块 ${(b.mainShare * 100).toFixed(1)}%` +
      `  事实=${cs.buildable ? "可拼" : "不可拼"}`,
  );
}
if (wrongCount) {
  console.error(`\n${wrongCount} 张图的判定与事实不符——这正说明量表还需要调整`);
  process.exitCode = 1;
}
