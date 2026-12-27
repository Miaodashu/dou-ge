// Multi-dimensional ground-truth evaluation & anti-overfitting diagnostic harness
// for board-scan (Slice S1 .. S3).
//
// Usage:
//   node scripts/board-scan-eval.mjs          # human-readable aligned table
//   node scripts/board-scan-eval.mjs --json   # machine-readable JSON report
import { buildSync } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createCanvas, loadImage } from "@napi-rs/canvas";

if (typeof globalThis.document === "undefined") {
  globalThis.document = { createElement: () => createCanvas(1, 1) };
}

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './board-scan';export * from './board-scan-lighting';export * from './color';" +
      "export * from './board-scan-superpixel';" +
      "export * from '../studio/OrthoGridCalibrator';export * from '../studio/scan/scan-geometry';",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  jsx: "automatic",
});

export const ScanModule = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const {
  computeHomography,
  warpBoardImage,
  extractBoardFeatures,
  resolveBoardGrid,
  alignLatticePhase,
  detectBoardLattice,
  paletteCodes,
  paletteRgb,
  paletteOklab,
  rgbToOklab,
  labDist,
  ZERO_CALIBRATION,
  calibrationCropPixels,
  latticeToCalibration,
  resampleRectRgba,
  scanGeometry,
  buildSuperpixelWorkbench,
} = ScanModule;

const FIXTURES_DIR = fileURLToPath(
  new URL("../tests/fixtures/board-scan", import.meta.url),
);

export const NEZHA_META = {
  name: "nezha-wip",
  photo: "photo-wip-nezha.jpg",
  spec: "spec-nezha.png",
  cols: 53,
  rows: 98,
  kind: "pegboard_wip",
  expectedBeads: 3377,
  expectedColors: 13,
  // Registered to physical pegboard (cols 2..54, rows 2..99 of spec-nezha.png;
  // col 1 and row 1 of spec-nezha.png are empty 1-cell padding).
  corners: [
    { x: 227.16316526592001, y: 22.95138052096 },
    { x: 1015.1220818411521, y: 12.104080166912 },
    { x: 1023.5892818411521, y: 1477.714683686912 },
    { x: 235.63036526592, y: 1488.56198404096 },
  ],
  legend: {
    A12: 744,
    A13: 163,
    F5: 120,
    F7: 347,
    F11: 61,
    F15: 388,
    G8: 48,
    G19: 11,
    G20: 11,
    H2: 59,
    H6: 535,
    H7: 860,
    M13: 30,
  },
  chipBoxes: [
    { code: "A12", x0: 26, x1: 53 },
    { code: "A13", x0: 119, x1: 146 },
    { code: "F5", x0: 212, x1: 234 },
    { code: "F7", x0: 301, x1: 326 },
    { code: "F11", x0: 392, x1: 419 },
    { code: "F15", x0: 486, x1: 511 },
    { code: "G8", x0: 578, x1: 604 },
    { code: "G19", x0: 667, x1: 694 },
    { code: "G20", x0: 760, x1: 786 },
    { code: "H2", x0: 852, x1: 879 },
    { code: "H6", x0: 945, x1: 972 },
    { code: "H7", x0: 1033, x1: 1063 },
    { code: "M13", x0: 1125, x1: 1152 },
  ],
  diagnosticAnchors: [
    { cellIndex: 1617, paletteId: paletteCodes.indexOf("H7") },
    { cellIndex: 1680, paletteId: paletteCodes.indexOf("H2") },
    { cellIndex: 1816, paletteId: paletteCodes.indexOf("A12") },
    { cellIndex: 4361, paletteId: paletteCodes.indexOf("F15") },
  ],
};

export const LION_META = {
  name: "lion-dance-ironed",
  photo: "photo-ironed-lion-dance.jpg",
  spec: "spec-lion-dance.jpg",
  cols: 56,
  rows: 67,
  kind: "ironed_piece",
  expectedBeads: 2800,
  expectedColors: 11,
  corners: [
    { x: 263.992411992064, y: 306.1550544363519 },
    { x: 830.734235992064, y: 307.0211512606719 },
    { x: 832.117740667904, y: 984.9832381726719 },
    { x: 265.375916667904, y: 984.1171413483519 },
  ],
  legend: {
    A19: 70,
    A4: 23,
    A8: 205,
    F10: 2,
    F5: 407,
    G10: 88,
    G16: 229,
    G6: 44,
    H2: 8,
    H21: 845,
    H7: 879,
  },
  diagnosticAnchors: [
    { cellIndex: 1085, paletteId: paletteCodes.indexOf("H7") },
    { cellIndex: 350, paletteId: paletteCodes.indexOf("H21") },
    { cellIndex: 1180, paletteId: paletteCodes.indexOf("F5") },
    { cellIndex: 2540, paletteId: paletteCodes.indexOf("G16") },
  ],
};

export async function readFixtureImage(fileName) {
  const full = path.isAbsolute(fileName)
    ? fileName
    : path.join(FIXTURES_DIR, fileName);
  const img = await loadImage(full);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  return {
    rgba: new Uint8ClampedArray(
      ctx.getImageData(0, 0, img.width, img.height).data,
    ),
    width: img.width,
    height: img.height,
  };
}

function medianChannel(samples, k) {
  const sorted = samples.map((s) => s[k]).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Parse spec-nezha.png (1260x2736 -> 53x98, 3377 beads, 13 colours) using its
// own bottom legend chips so third-party chart RGB differences never cause drift.
export function parseNezhaSpec(specImg, options = { alignToPhotoQuad: true }) {
  const { rgba, width } = specImg;
  const chips = NEZHA_META.chipBoxes.map((ch) => {
    const samples = [];
    for (let y = 2652; y <= 2676; y++) {
      for (let x = ch.x0 + 2; x <= ch.x1 - 2; x++) {
        if (x > ch.x0 + 5 && x < ch.x1 - 5 && y > 2655 && y < 2673) continue;
        const o = (y * width + x) * 4;
        samples.push([rgba[o], rgba[o + 1], rgba[o + 2]]);
      }
    }
    return {
      code: ch.code,
      id: paletteCodes.indexOf(ch.code),
      rgb: [
        medianChannel(samples, 0),
        medianChannel(samples, 1),
        medianChannel(samples, 2),
      ],
    };
  });

  const cols = NEZHA_META.cols;
  const rows = NEZHA_META.rows;
  const rawGrid = new Int16Array(cols * rows).fill(-1);
  const countsByCode = {};
  let totalBeads = 0;

  const x0 = 22.5;
  const y0 = 360.0;
  const x1 = 1237.0;
  const y1 = 2604.5;

  for (let j = 0; j < rows; j++) {
    const cy0 = y0 + (j * (y1 - y0)) / rows;
    const cy1 = y0 + ((j + 1) * (y1 - y0)) / rows;
    for (let i = 0; i < cols; i++) {
      const cx0 = x0 + (i * (x1 - x0)) / cols;
      const cx1 = x0 + ((i + 1) * (x1 - x0)) / cols;
      const cw = cx1 - cx0;
      const ch = cy1 - cy0;
      const samples = [];
      for (let fy = 0.16; fy <= 0.84; fy += 0.06) {
        for (let fx = 0.16; fx <= 0.84; fx += 0.06) {
          if (fx > 0.24 && fx < 0.76 && fy > 0.28 && fy < 0.72) continue;
          const px = Math.round(cx0 + fx * cw);
          const py = Math.round(cy0 + fy * ch);
          const o = (py * width + px) * 4;
          samples.push([rgba[o], rgba[o + 1], rgba[o + 2]]);
        }
      }
      const r = medianChannel(samples, 0);
      const g = medianChannel(samples, 1);
      const b = medianChannel(samples, 2);

      let darkPx = 0;
      for (
        let py = Math.ceil(cy0 + 0.3 * ch);
        py <= Math.floor(cy0 + 0.7 * ch);
        py++
      ) {
        for (
          let px = Math.ceil(cx0 + 0.26 * cw);
          px <= Math.floor(cx0 + 0.74 * cw);
          px++
        ) {
          const o = (py * width + px) * 4;
          if ((rgba[o] + rgba[o + 1] + rgba[o + 2]) / 3 < 200) darkPx++;
        }
      }
      if (r > 246 && g > 246 && b > 246 && darkPx < 10) continue;

      let best = chips[0];
      let bestD = Infinity;
      for (const chip of chips) {
        const d = Math.hypot(
          r - chip.rgb[0],
          g - chip.rgb[1],
          b - chip.rgb[2],
        );
        if (d < bestD) {
          bestD = d;
          best = chip;
        }
      }
      rawGrid[j * cols + i] = best.id;
      countsByCode[best.code] = (countsByCode[best.code] ?? 0) + 1;
      totalBeads++;
    }
  }

  let grid = rawGrid;
  if (options.alignToPhotoQuad !== false) {
    const shifted = new Int16Array(cols * rows).fill(-1);
    for (let y = 0; y < rows - 1; y++) {
      for (let x = 0; x < cols - 1; x++) {
        shifted[y * cols + x] = rawGrid[(y + 1) * cols + (x + 1)];
      }
    }
    grid = shifted;
  }

  const legendDiffs = {};
  let exactLegendMatch = totalBeads === NEZHA_META.expectedBeads;
  for (const [code, exp] of Object.entries(NEZHA_META.legend)) {
    const diff = (countsByCode[code] ?? 0) - exp;
    legendDiffs[code] = diff;
    if (diff !== 0) exactLegendMatch = false;
  }

  return {
    cols,
    rows,
    grid,
    rawSheetGrid: rawGrid,
    totalBeads,
    colorCount: Object.keys(countsByCode).length,
    countsByCode,
    legendDiffs,
    exactLegendMatch,
  };
}

// Parse spec-lion-dance.jpg (1440x1920 -> 56x67, 2800 beads, 11 colours).
export function parseLionDanceSpec(specImg) {
  const { rgba, width } = specImg;
  const cols = LION_META.cols;
  const rows = LION_META.rows;
  const legendIds = Object.keys(LION_META.legend).map((c) =>
    paletteCodes.indexOf(c),
  );
  const grid = new Int16Array(cols * rows).fill(-1);
  const countsByCode = {};
  let totalBeads = 0;

  const x0 = 227.0;
  const y0 = 305.0;
  const x1 = 1262.5;
  const y1 = 1544.0;

  for (let j = 0; j < rows; j++) {
    const cy0 = y0 + (j * (y1 - y0)) / rows;
    const cy1 = y0 + ((j + 1) * (y1 - y0)) / rows;
    for (let i = 0; i < cols; i++) {
      const cx0 = x0 + (i * (x1 - x0)) / cols;
      const cx1 = x0 + ((i + 1) * (x1 - x0)) / cols;
      const cw = cx1 - cx0;
      const ch = cy1 - cy0;
      const samples = [];
      for (let fy = 0.16; fy <= 0.84; fy += 0.06) {
        for (let fx = 0.16; fx <= 0.84; fx += 0.06) {
          if (fx > 0.24 && fx < 0.76 && fy > 0.28 && fy < 0.72) continue;
          const px = Math.round(cx0 + fx * cw);
          const py = Math.round(cy0 + fy * ch);
          const o = (py * width + px) * 4;
          samples.push([rgba[o], rgba[o + 1], rgba[o + 2]]);
        }
      }
      const r = medianChannel(samples, 0);
      const g = medianChannel(samples, 1);
      const b = medianChannel(samples, 2);

      let darkPx = 0;
      for (
        let py = Math.ceil(cy0 + 0.3 * ch);
        py <= Math.floor(cy0 + 0.7 * ch);
        py++
      ) {
        for (
          let px = Math.ceil(cx0 + 0.24 * cw);
          px <= Math.floor(cx0 + 0.76 * cw);
          px++
        ) {
          const o = (py * width + px) * 4;
          if ((rgba[o] + rgba[o + 1] + rgba[o + 2]) / 3 < 200) darkPx++;
        }
      }
      if (r > 248 && g > 246 && b > 238 && darkPx < 12) continue;

      const lab = rgbToOklab(r, g, b);
      let bestId = legendIds[0];
      let bestD = Infinity;
      for (const id of legendIds) {
        const d = labDist(lab, paletteOklab[id]);
        if (d < bestD) {
          bestD = d;
          bestId = id;
        }
      }
      grid[j * cols + i] = bestId;
      const code = paletteCodes[bestId];
      countsByCode[code] = (countsByCode[code] ?? 0) + 1;
      totalBeads++;
    }
  }

  const legendDiffs = {};
  let exactLegendMatch = totalBeads === LION_META.expectedBeads;
  for (const [code, exp] of Object.entries(LION_META.legend)) {
    const diff = (countsByCode[code] ?? 0) - exp;
    legendDiffs[code] = diff;
    if (diff !== 0) exactLegendMatch = false;
  }

  return {
    cols,
    rows,
    grid,
    totalBeads,
    colorCount: Object.keys(countsByCode).length,
    countsByCode,
    legendDiffs,
    exactLegendMatch,
  };
}

export function scoreBoardScan(result, gtGrid, cols, rows, closeOklab = 0.045) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let exact = 0;
  let close = 0;
  const confusions = new Map();
  const gtColorSet = new Set();
  const predColorSet = new Set();

  for (let i = 0; i < cols * rows; i++) {
    const g = gtGrid[i];
    const p = result.occupied[i] ? result.grid[i] : -1;
    if (g >= 0) gtColorSet.add(g);
    if (p >= 0) predColorSet.add(p);
    if (g >= 0 && p >= 0) {
      tp++;
      if (g === p) {
        exact++;
        close++;
      } else {
        if (labDist(paletteOklab[g], paletteOklab[p]) <= closeOklab) {
          close++;
        }
        const key = `${paletteCodes[g]}->${paletteCodes[p]}`;
        confusions.set(key, (confusions.get(key) ?? 0) + 1);
      }
    } else if (g < 0 && p >= 0) {
      fp++;
    } else if (g >= 0 && p < 0) {
      fn++;
    } else {
      tn++;
    }
  }

  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const f1 =
    recall + precision > 0
      ? (2 * recall * precision) / (recall + precision)
      : 0;
  const colorExact = tp > 0 ? exact / tp : 0;
  const colorClose = tp > 0 ? close / tp : 0;
  const topConfusions = [...confusions.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([pair, count]) => `${pair}:${count}`);

  return {
    tp,
    fp,
    fn,
    tn,
    recall: +recall.toFixed(4),
    precision: +precision.toFixed(4),
    f1: +f1.toFixed(4),
    colorExact: +colorExact.toFixed(4),
    colorClose: +colorClose.toFixed(4),
    colorsPred: predColorSet.size,
    colorsGT: gtColorSet.size,
    lowConf: result.lowConfidenceCells.length,
    topConfusions,
  };
}

// --- Synthetic anti-overfitting benchmark builders -------------------------

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function renderSyntheticBoard({
  grid,
  w,
  h,
  cellPx = 24,
  warm = false,
  bgRgb = [245, 245, 245],
  pegboard = true,
}) {
  const width = w * cellPx;
  const height = h * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const radius = cellPx / 2;
  const whiteId = paletteCodes.indexOf("H1");

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const j = Math.floor(y / cellPx);
      const cx = (i + 0.5) * cellPx;
      const cy = (j + 0.5) * cellPx;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const cell = grid[j * w + i];
      let r = bgRgb[0];
      let g = bgRgb[1];
      let b = bgRgb[2];
      if (cell < 0) {
        if (pegboard) {
          const peg = d < radius * 0.28 ? 0.99 : 0.96;
          r = g = b = 255 * peg;
        }
      } else if (!pegboard && d >= radius * 0.94) {
        // Keep faint background seam around ironed bead
      } else {
        const [pr, pg, pb] = paletteRgb[cell];
        const k =
          d < radius * 0.28
            ? cell === whiteId
              ? 0.82
              : 0.45
            : d > radius * 0.78
              ? 1 - 0.3 * Math.min(1, (d - radius * 0.78) / (radius * 0.22))
              : 1;
        r = pr * k;
        g = pg * k;
        b = pb * k;
      }
      const warmR = warm ? 1.06 : 1;
      const warmB = warm ? 0.9 : 1;
      const o = (y * width + x) * 4;
      rgba[o] = Math.min(255, Math.round(r * warmR));
      rgba[o + 1] = Math.min(255, Math.round(g));
      rgba[o + 2] = Math.min(255, Math.round(b * warmB));
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

function runSyntheticChecks() {
  const out = {};

  // 1) Aligned 29x29 pegboard with 2-cell empty bare-peg border + secondary lock
  {
    const w = 29;
    const h = 29;
    const cellPx = 24;
    const rand = makeRng(12345);
    const gt = new Int16Array(w * h).fill(-1);
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    const rad = Math.min(w, h) * 0.42;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > rad || rand() < 0.4) continue;
        const isEye =
          Math.hypot(x - (cx - rad * 0.34), y - (cy - rad * 0.2)) < 1.6 ||
          Math.hypot(x - (cx + rad * 0.34), y - (cy - rad * 0.2)) < 1.6;
        const code = isEye ? "H7" : d > rad - 1.2 ? "H1" : "A5";
        gt[y * w + x] = paletteCodes.indexOf(code);
      }
    }
    const img = renderSyntheticBoard({ grid: gt, w, h, cellPx, pegboard: true });
    const t0 = performance.now();
    const locked = alignLatticePhase(img.rgba, img.width, img.height, {
      expectedCols: w,
      expectedRows: h,
    });
    const cal = latticeToCalibration(locked, img.width, img.height);
    const crop = calibrationCropPixels(cal, img.width, img.height);
    const resampled = resampleRectRgba(
      img.rgba,
      img.width,
      img.height,
      crop.x0,
      crop.y0,
      crop.rw,
      crop.rh,
      w * cellPx,
      h * cellPx,
    );
    const feats = extractBoardFeatures(resampled, w, h, cellPx);
    const res = resolveBoardGrid(feats, w, h, { emptySensitivity: 50 });
    const ms = +(performance.now() - t0).toFixed(1);
    out["aligned-29x29-pegboard"] = {
      ...scoreBoardScan(res, gt, w, h),
      phaseX: +locked.phaseX.toFixed(2),
      phaseY: +locked.phaseY.toFixed(2),
      ms,
    };
  }

  // 2) Aligned 29x29 ironed piece through scanGeometry auto-lock gate
  {
    const w = 29;
    const h = 29;
    const cellPx = 24;
    const gt = new Int16Array(w * h).fill(-1);
    const codes = ["A5", "C3", "E1", "F5", "H1", "H7"].map((c) =>
      paletteCodes.indexOf(c),
    );
    for (let y = 3; y < h - 3; y++) {
      for (let x = 3; x < w - 3; x++) {
        gt[y * w + x] = codes[(x * 5 + y * 7) % codes.length];
      }
    }
    const img = renderSyntheticBoard({
      grid: gt,
      w,
      h,
      cellPx,
      bgRgb: [208, 212, 216],
      pegboard: false,
    });
    const corners = [
      { x: 0, y: 0 },
      { x: img.width, y: 0 },
      { x: img.width, y: img.height },
      { x: 0, y: img.height },
    ];
    const t0 = performance.now();
    const geo = scanGeometry({
      pixels: img,
      corners,
      targetCols: w,
      targetRows: h,
      cal: ZERO_CALIBRATION,
      getOrthoBase: () => img,
      options: { scanKind: "ironed_piece", emptySensitivity: 50 },
    });
    const res = resolveBoardGrid(geo.features, w, h, {
      scanKind: "ironed_piece",
      emptySensitivity: 50,
    });
    const ms = +(performance.now() - t0).toFixed(1);
    out["aligned-29x29-ironed"] = {
      ...scoreBoardScan(res, gt, w, h),
      ms,
    };
  }

  // 3) Pastel-only board with ZERO black/dark-grey beads (anti-overfitting check)
  {
    const w = 16;
    const h = 16;
    const cellPx = 24;
    const gt = new Int16Array(w * h).fill(-1);
    const pastelIds = ["H1", "A1", "A2", "C1", "G16"].map((c) =>
      paletteCodes.indexOf(c),
    );
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        gt[y * w + x] = pastelIds[(x + y) % pastelIds.length];
      }
    }
    const img = renderSyntheticBoard({
      grid: gt,
      w,
      h,
      cellPx,
      bgRgb: [178, 184, 190],
      pegboard: false,
    });
    const feats = extractBoardFeatures(img.rgba, w, h, cellPx);
    const res = resolveBoardGrid(feats, w, h, {
      scanKind: "ironed_piece",
      emptySensitivity: 50,
    });
    const darkIds = new Set(
      ["H7", "H6", "H16"].map((c) => paletteCodes.indexOf(c)),
    );
    const falseBlackCount = res.grid.filter((id) => darkIds.has(id)).length;
    out["pastel-no-black"] = {
      ...scoreBoardScan(res, gt, w, h),
      falseBlackCount,
    };
  }

  // 4) H6 dark-grey-only board without H7 black beads
  {
    const w = 16;
    const h = 16;
    const cellPx = 24;
    const gt = new Int16Array(w * h).fill(-1);
    const ids = ["H6", "A5", "C3", "E1"].map((c) => paletteCodes.indexOf(c));
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        gt[y * w + x] = ids[(x * 3 + y) % ids.length];
      }
    }
    const img = renderSyntheticBoard({ grid: gt, w, h, cellPx, pegboard: true });
    const feats = extractBoardFeatures(img.rgba, w, h, cellPx);
    const res = resolveBoardGrid(feats, w, h, { emptySensitivity: 50 });
    const h7Id = paletteCodes.indexOf("H7");
    const falseH7Count = res.grid.filter((id) => id === h7Id).length;
    out["dark-grey-h6-only"] = {
      ...scoreBoardScan(res, gt, w, h),
      falseH7Count,
    };
  }

  // 5) Rare 2-bead H7 eyes & 2-bead A4 yellow accents under intrinsic convergence
  {
    const w = 22;
    const h = 22;
    const cellPx = 24;
    const gt = new Int16Array(w * h).fill(-1);
    const mainIds = ["F5", "D2", "A6", "C5", "G8", "H2"].map((c) =>
      paletteCodes.indexOf(c),
    );
    const eyeId = paletteCodes.indexOf("H7");
    const yellowId = paletteCodes.indexOf("A4");
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const band = Math.floor(((x - 2) / (w - 4)) * mainIds.length);
        gt[y * w + x] = mainIds[Math.min(mainIds.length - 1, band)];
      }
    }
    const eyeCells = [6 * w + 6, 6 * w + 15];
    const yellowCells = [14 * w + 10, 14 * w + 11];
    for (const c of eyeCells) gt[c] = eyeId;
    for (const c of yellowCells) gt[c] = yellowId;
    const img = renderSyntheticBoard({ grid: gt, w, h, cellPx, pegboard: true });
    const feats = extractBoardFeatures(img.rgba, w, h, cellPx);
    const res = resolveBoardGrid(feats, w, h, { emptySensitivity: 50 });
    const eyesPreserved = eyeCells.filter((c) => res.grid[c] === eyeId).length;
    const yellowPreserved = yellowCells.filter(
      (c) => res.grid[c] === yellowId,
    ).length;
    out["rare-2bead-accents"] = {
      ...scoreBoardScan(res, gt, w, h),
      eyesPreserved,
      yellowPreserved,
    };
  }

  // 6) Warm-cast ironed piece with VLM dominantColors priors (>= 90% exact)
  {
    const w = 19;
    const h = 19;
    const cellPx = 24;
    const codes = ["A5", "A6", "C3", "E1", "F5", "H1", "H7"];
    const ids = codes.map((c) => paletteCodes.indexOf(c));
    const rand = makeRng(4242);
    const gt = new Int16Array(w * h).fill(-1);
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (Math.hypot(x - cx, y - cy) > w * 0.43) continue;
        gt[y * w + x] = ids[Math.floor(rand() * ids.length)];
      }
    }
    const img = renderSyntheticBoard({
      grid: gt,
      w,
      h,
      cellPx,
      warm: true,
      bgRgb: [205, 210, 214],
      pegboard: false,
    });
    const feats = extractBoardFeatures(img.rgba, w, h, cellPx);
    const res = resolveBoardGrid(feats, w, h, {
      scanKind: "ironed_piece",
      emptySensitivity: 50,
      shadingCompensation: false,
      autoWhiteBalance: true,
      dominantColors: codes.map((mardCode) => ({ mardCode })),
    });
    out["warm-cast-vlm-priors"] = scoreBoardScan(res, gt, w, h);
  }

  return out;
}

export async function runBoardScanEval() {
  const [spNezha, spLion, phNezha, phLion, phOperaA, phOperaB] =
    await Promise.all([
      readFixtureImage(NEZHA_META.spec),
      readFixtureImage(LION_META.spec),
      readFixtureImage(NEZHA_META.photo),
      readFixtureImage(LION_META.photo),
      readFixtureImage("photo-render-opera-a.jpg"),
      readFixtureImage("photo-render-opera-b.jpg"),
    ]);

  const nezhaSpec = parseNezhaSpec(spNezha, { alignToPhotoQuad: true });
  const lionSpec = parseLionDanceSpec(spLion);

  // 1) Nezha evaluations
  const tNezha0 = performance.now();
  const geoNezha = scanGeometry({
    pixels: phNezha,
    corners: NEZHA_META.corners,
    targetCols: NEZHA_META.cols,
    targetRows: NEZHA_META.rows,
    cal: ZERO_CALIBRATION,
    getOrthoBase: () => null,
    options: { scanKind: NEZHA_META.kind, emptySensitivity: 50 },
  });
  const nezhaGeomMs = +(performance.now() - tNezha0).toFixed(1);
  const nezhaOracleIds = Object.keys(NEZHA_META.legend).map((c) =>
    paletteCodes.indexOf(c),
  );

  const evalNezhaVariant = (opts) => {
    const s0 = performance.now();
    const res = resolveBoardGrid(
      geoNezha.features,
      NEZHA_META.cols,
      NEZHA_META.rows,
      {
        scanKind: NEZHA_META.kind,
        emptySensitivity: 50,
        ...opts,
      },
    );
    const resolveMs = +(performance.now() - s0).toFixed(1);
    return {
      ...scoreBoardScan(res, nezhaSpec.grid, NEZHA_META.cols, NEZHA_META.rows),
      ms: resolveMs,
    };
  };

  const nezhaVariants = {
    default: evalNezhaVariant({}),
    wbTrue: evalNezhaVariant({ autoWhiteBalance: true }),
    oracle13: evalNezhaVariant({ allowedPaletteIds: nezhaOracleIds }),
    anchors4: evalNezhaVariant({ anchors: NEZHA_META.diagnosticAnchors }),
  };

  // 2) Lion Dance evaluations
  const tLion0 = performance.now();
  const geoLion = scanGeometry({
    pixels: phLion,
    corners: LION_META.corners,
    targetCols: LION_META.cols,
    targetRows: LION_META.rows,
    cal: ZERO_CALIBRATION,
    getOrthoBase: () => null,
    options: { scanKind: LION_META.kind, emptySensitivity: 50 },
  });
  const lionGeomMs = +(performance.now() - tLion0).toFixed(1);
  const lionOracleIds = Object.keys(LION_META.legend).map((c) =>
    paletteCodes.indexOf(c),
  );

  const evalLionVariant = (opts) => {
    const s0 = performance.now();
    const res = resolveBoardGrid(
      geoLion.features,
      LION_META.cols,
      LION_META.rows,
      {
        scanKind: LION_META.kind,
        emptySensitivity: 50,
        ...opts,
      },
    );
    const resolveMs = +(performance.now() - s0).toFixed(1);
    return {
      ...scoreBoardScan(res, lionSpec.grid, LION_META.cols, LION_META.rows),
      ms: resolveMs,
    };
  };

  const lionVariants = {
    default: evalLionVariant({}),
    oracle11: evalLionVariant({ allowedPaletteIds: lionOracleIds }),
    anchors4: evalLionVariant({ anchors: LION_META.diagnosticAnchors }),
  };

  // 3) Unlabelled render fixtures stability monitor
  const unlabeled = {};
  for (const [name, img] of [
    ["opera-a-render", phOperaA],
    ["opera-b-render", phOperaB],
  ]) {
    const u0 = performance.now();
    const lat = detectBoardLattice(img.rgba, img.width, img.height, {});
    if (!lat.quad || lat.cols < 4 || lat.rows < 4) {
      unlabeled[name] = { detected: false };
      continue;
    }
    const H = computeHomography(lat.cols, lat.rows, lat.quad);
    const warped = warpBoardImage(
      img.rgba,
      img.width,
      img.height,
      lat.cols,
      lat.rows,
      H,
      16,
    );
    const feats = extractBoardFeatures(warped.rgba, lat.cols, lat.rows, 16);
    const r0 = performance.now();
    const res = resolveBoardGrid(feats, lat.cols, lat.rows, {
      scanKind: "ironed_piece",
      emptySensitivity: 50,
    });
    const resolveMs = +(performance.now() - r0).toFixed(1);
    const totalMs = +(performance.now() - u0).toFixed(1);
    let occ = 0;
    for (let i = 0; i < res.occupied.length; i++) occ += res.occupied[i];
    unlabeled[name] = {
      detected: true,
      cols: lat.cols,
      rows: lat.rows,
      occupied: occ,
      occupancyRatio: +(occ / (lat.cols * lat.rows)).toFixed(4),
      colorsPred: new Set(res.grid.filter((v) => v >= 0)).size,
      resolveMs,
      totalMs,
    };
  }

  const synthetic = runSyntheticChecks();

  const evalWorkbench = (geo, gtGrid, cols, rows, kind, allowedIds) => {
    const t0 = performance.now();
    const wb = buildSuperpixelWorkbench(
      geo.rgba,
      geo.width,
      geo.height,
      cols,
      rows,
      {
        scanKind: kind,
        emptySensitivity: 50,
        allowedPaletteIds: allowedIds,
      },
    );
    const ms = +(performance.now() - t0).toFixed(1);
    let pureCells = 0;
    let top5Hits = 0;
    let gtCovered = 0;
    for (const cl of wb.clusters) {
      const counts = new Map();
      for (const idx of cl.cellIndices) {
        const g = gtGrid[idx];
        if (g >= 0) {
          counts.set(g, (counts.get(g) ?? 0) + 1);
          gtCovered++;
        }
      }
      if (!counts.size) continue;
      let majId = -1;
      let majCnt = 0;
      for (const [id, cnt] of counts) {
        if (cnt > majCnt) {
          majCnt = cnt;
          majId = id;
        }
      }
      pureCells += majCnt;
      if (cl.topCandidates.some((c) => c.paletteId === majId)) {
        top5Hits += majCnt;
      }
    }
    return {
      clusters: wb.clusters.length,
      purity: gtCovered > 0 ? +(pureCells / gtCovered).toFixed(4) : 0,
      top5HitRate: gtCovered > 0 ? +(top5Hits / gtCovered).toFixed(4) : 0,
      ms,
    };
  };

  const superpixelWorkbench = {
    nezha: evalWorkbench(
      geoNezha,
      nezhaSpec.grid,
      NEZHA_META.cols,
      NEZHA_META.rows,
      NEZHA_META.kind,
      nezhaOracleIds,
    ),
    lion: evalWorkbench(
      geoLion,
      lionSpec.grid,
      LION_META.cols,
      LION_META.rows,
      LION_META.kind,
      lionOracleIds,
    ),
  };

  return {
    groundTruth: {
      nezha: {
        cols: nezhaSpec.cols,
        rows: nezhaSpec.rows,
        totalBeads: nezhaSpec.totalBeads,
        colorCount: nezhaSpec.colorCount,
        exactLegendMatch: nezhaSpec.exactLegendMatch,
        geometryMs: nezhaGeomMs,
      },
      lion: {
        cols: lionSpec.cols,
        rows: lionSpec.rows,
        totalBeads: lionSpec.totalBeads,
        colorCount: lionSpec.colorCount,
        exactLegendMatch: lionSpec.exactLegendMatch,
        geometryMs: lionGeomMs,
      },
    },
    realBenchmarks: {
      nezha: nezhaVariants,
      lion: lionVariants,
    },
    superpixelWorkbench,
    unlabeledMonitors: unlabeled,
    syntheticGuards: synthetic,
  };
}

function formatPct(v) {
  return `${(v * 100).toFixed(2)}%`.padStart(7);
}

function printHumanReport(report) {
  console.log("=== 1. Ground-Truth Spec Verification ===");
  for (const [k, gt] of Object.entries(report.groundTruth)) {
    console.log(
      `  ${k.padEnd(8)}: ${gt.cols}x${gt.rows} | beads=${gt.totalBeads} | colors=${gt.colorCount} | exactLegendMatch=${gt.exactLegendMatch} | geom=${gt.geometryMs}ms`,
    );
  }

  console.log("\n=== 2. Real Photograph Benchmarks ===");
  console.log(
    "  Case                     Recall   Precis   F1       Exact    Close   FP    FN   Pred/GT  ms     Top-3 Confusions",
  );
  for (const [sample, variants] of Object.entries(report.realBenchmarks)) {
    for (const [variant, m] of Object.entries(variants)) {
      const label = `${sample}:${variant}`.padEnd(23);
      const top3 = m.topConfusions.slice(0, 3).join(", ");
      console.log(
        `  ${label} ${formatPct(m.recall)} ${formatPct(m.precision)} ${formatPct(m.f1)} ${formatPct(m.colorExact)} ${formatPct(m.colorClose)} ${String(m.fp).padStart(4)}  ${String(m.fn).padStart(4)}  ${String(m.colorsPred).padStart(3)}/${String(m.colorsGT).padEnd(2)} ${String(m.ms).padStart(5)}  ${top3}`,
      );
    }
  }

  console.log("\n=== 3. Unlabelled Render Monitors ===");
  for (const [name, u] of Object.entries(report.unlabeledMonitors)) {
    if (!u.detected) {
      console.log(`  ${name}: not detected`);
      continue;
    }
    console.log(
      `  ${name.padEnd(18)}: ${u.cols}x${u.rows} | occ=${u.occupied} (${(u.occupancyRatio * 100).toFixed(1)}%) | colors=${u.colorsPred} | resolve=${u.resolveMs}ms`,
    );
  }

  console.log("\n=== 4. Synthetic Anti-Overfitting Guards ===");
  for (const [name, s] of Object.entries(report.syntheticGuards)) {
    const extra = [];
    if ("falseBlackCount" in s) extra.push(`falseBlack=${s.falseBlackCount}`);
    if ("falseH7Count" in s) extra.push(`falseH7=${s.falseH7Count}`);
    if ("eyesPreserved" in s)
      extra.push(`eyes=${s.eyesPreserved}/2 yellow=${s.yellowPreserved}/2`);
    console.log(
      `  ${name.padEnd(24)}: recall=${formatPct(s.recall)} precision=${formatPct(s.precision)} exact=${formatPct(s.colorExact)} ${extra.join(" ")}`,
    );
  }
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  const report = await runBoardScanEval();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}
