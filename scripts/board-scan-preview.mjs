// Render a three-panel comparison for every real photo in the fixture folder:
//   [ rectified photo | reconstruction | official spec (when available) ]
//
// The spec panel is parsed from the exported sheet's own colour chips, so it is
// independent ground truth rather than anything the scanner produced.
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage, ImageData } from "@napi-rs/canvas";
import { writeFileSync, mkdirSync } from "node:fs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './board-scan';export * from './color'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const M = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const {
  isConvexClockwiseQuad,
  computeHomography,
  warpBoardImage,
  extractBoardFeatures,
  resolveBoardGrid,
  detectBoardLattice,
  paletteRgb,
  paletteOklab,
  rgbToOklab,
} = M;

async function readImage(p) {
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
}

// Board quad from the surface mask, using robust diagonal extremes.
function boardQuad(img, threshold = 0.09) {
  const { rgba, width, height } = img;
  const n = width * height;
  const lums = new Float32Array(n),
    as = new Float32Array(n),
    bs = new Float32Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const lab = rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]);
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
    if (bins[b] > bsc) {
      bsc = bins[b];
      bb = b;
    }
  }
  const lo = bb / 64,
    hi = (bb + 1) / 64;
  let sl = 0,
    sa = 0,
    sb = 0,
    m = 0;
  for (let i = 0; i < n; i++)
    if (lums[i] >= lo && lums[i] < hi) {
      sl += lums[i];
      sa += as[i];
      sb += bs[i];
      m++;
    }
  const ref = [sl / m, sa / m, sb / m];
  const dA = [],
    dB = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const dl = lums[i] - ref[0],
        da = as[i] - ref[1],
        db = bs[i] - ref[2];
      if (Math.hypot(dl, da, db) > threshold) continue;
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
  const q = [tl, tr, brr, bl].map((p) => ({ x: p.x, y: p.y }));
  return isConvexClockwiseQuad(q) ? q : null;
}

function panelFromGrid(grid, cols, rows, scale) {
  const c = createCanvas(cols, rows);
  const ctx = c.getContext("2d");
  const id = ctx.createImageData(cols, rows);
  for (let i = 0; i < cols * rows; i++) {
    const g = grid[i];
    const o = i * 4;
    if (g < 0) {
      id.data[o] = 26;
      id.data[o + 1] = 26;
      id.data[o + 2] = 30;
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

const CASES = [
  {
    name: "nezha-wip",
    photo: "photo-wip-nezha.jpg",
    spec: "spec-nezha.png",
    cols: 53,
    rows: 78,
    kind: "pegboard_wip",
  },
  {
    name: "lion-dance-ironed",
    photo: "photo-ironed-lion-dance.jpg",
    spec: "spec-lion-dance.jpg",
    cols: 56,
    rows: 67,
    kind: "ironed_piece",
  },
  {
    name: "opera-a-render",
    photo: "photo-render-opera-a.jpg",
    spec: null,
    cols: 0,
    rows: 0,
    kind: "ironed_piece",
  },
  {
    name: "opera-b-render",
    photo: "photo-render-opera-b.jpg",
    spec: null,
    cols: 0,
    rows: 0,
    kind: "ironed_piece",
  },
];

mkdirSync(new URL("../preview", import.meta.url), { recursive: true });

for (const cs of CASES) {
  const img = await readImage(
    new URL(`../tests/fixtures/board-scan/${cs.photo}`, import.meta.url)
      .pathname,
  );
  let quad = boardQuad(img);
  let cols = cs.cols,
    rows = cs.rows;
  if (!quad) {
    console.log(`${cs.name}: no quad`);
    continue;
  }
  if (!cols || !rows) {
    // No known dimensions: fall back to the automatic lattice estimate.
    const lat = detectBoardLattice(img.rgba, img.width, img.height, {});
    if (!lat.quad) {
      console.log(`${cs.name}: no lattice`);
      continue;
    }
    quad = lat.quad;
    cols = lat.cols;
    rows = lat.rows;
    console.log(
      `${cs.name}: auto lattice ${cols}x${rows} (pitch ${lat.pitchX.toFixed(1)}x${lat.pitchY.toFixed(1)}, conf ${lat.confidence.toFixed(2)})`,
    );
  }
  const H = computeHomography(cols, rows, quad);
  const cellPx = 14;
  const warped = warpBoardImage(
    img.rgba,
    img.width,
    img.height,
    cols,
    rows,
    H,
    cellPx,
  );
  const feats = extractBoardFeatures(warped.rgba, cols, rows, cellPx);
  const res = resolveBoardGrid(feats, cols, rows, {
    scanKind: cs.kind,
    emptySensitivity: 50,
  });

  const scale = 5;
  const pad = 10;
  const panelW = cols * scale,
    panelH = rows * scale;
  const totalW = panelW * 3 + pad * 4;
  const cv = createCanvas(totalW, panelH + pad * 2 + 18);
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#17171b";
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.font = "13px sans-serif";
  ctx.fillStyle = "#9aa0a6";

  // 1. rectified photo
  const wc = createCanvas(warped.width, warped.height);
  wc.getContext("2d").putImageData(
    new ImageData(warped.rgba, warped.width, warped.height),
    0,
    0,
  );
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(wc, pad, pad + 18, panelW, panelH);
  ctx.fillText("rectified photo", pad, pad + 12);

  // 2. reconstruction
  const rc = panelFromGrid(res.grid, cols, rows, scale);
  ctx.drawImage(rc, pad * 2 + panelW, pad + 18);
  let occ = 0;
  for (let i = 0; i < res.occupied.length; i++) occ += res.occupied[i];
  ctx.fillText(
    `reconstruction (${occ}/${cols * rows} beads)`,
    pad * 2 + panelW,
    pad + 12,
  );

  // 3. official spec (rendered as text panel when it is an image we cannot parse)
  if (cs.spec) {
    const sp = await readImage(
      new URL(`../tests/fixtures/board-scan/${cs.spec}`, import.meta.url)
        .pathname,
    );
    const sc = createCanvas(sp.width, sp.height);
    sc.getContext("2d").putImageData(
      new ImageData(sp.rgba, sp.width, sp.height),
      0,
      0,
    );
    // fit into the panel box, preserving aspect
    const k = Math.min(panelW / sp.width, panelH / sp.height);
    const dw = sp.width * k,
      dh = sp.height * k;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(
      sc,
      pad * 3 + panelW * 2 + (panelW - dw) / 2,
      pad + 18 + (panelH - dh) / 2,
      dw,
      dh,
    );
    ctx.fillText("official spec", pad * 3 + panelW * 2, pad + 12);
  }

  const out = new URL(`../preview/${cs.name}.png`, import.meta.url).pathname;
  writeFileSync(out, cv.toBuffer("image/png"));
  console.log(
    `${cs.name}: ${occ}/${cols * rows} beads -> preview/${cs.name}.png`,
  );
}
