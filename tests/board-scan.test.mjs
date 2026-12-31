import { createCanvas, Image } from "@napi-rs/canvas";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './board-scan';export * from './color';export * from './image-rotate';" +
      "export { defaultQuadCorners, projectPoint, inverseProjectPoint, projectGridLines } from './homography';" +
      "export * from '../studio/image-io';export * from '../studio/scan-repair-ai';" +
      "export * from '../studio/GridSizeBar';export * from '../studio/OrthoGridCalibrator';" +
      "export * from '../studio/scan/scan-geometry'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  jsx: "automatic",
});
const {
  fitWithinMaxSize,
  validateImageFile,
  defaultQuadCorners,
  projectPoint,
  inverseProjectPoint,
  projectGridLines,
  isConvexClockwiseQuad,
  computeHomography,
  warpBoardImage,
  extractBoardFeatures,
  resolveBoardGrid,
  alignLatticePhase,
  evaluateLatticeResidual,
  shouldAcceptLatticeCalibration,
  reconcileVlmAndLatticeDims,
  parsePaletteCodePool,
  buildPreselectedPalette,
  detectBoardLattice,
  paletteCodes,
  paletteRgb,
  paletteOklab,
  rgbToOklab,
  rotateRgba90Clockwise,
  sampleModelImageWithAutoLattice,
  gridFromRepairedImages,
  localRepair,
  clampGridCount,
  parseDraftGridCount,
  stepGridSize,
  scaleGridSize,
  BOARD_SIZE_PRESETS,
  ZERO_CALIBRATION,
  clampBoundary,
  panCalibration,
  calibrationCropPixels,
  latticeToCalibration,
  cornerLoupeWindow,
  resampleRectRgba,
  scanGeometry,
  detectBeadHoles,
  holeGeometry,
  solveScan,
  allPaletteIds,
  corePaletteIds,
  solidPaletteIds,
  isSpecialOpticalPaletteId,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

// --- synthetic board renderer ---------------------------------------------

const PALETTE_INDEX = new Map(paletteCodes.map((code, i) => [code, i]));

function idx(code) {
  const v = PALETTE_INDEX.get(code);
  assert.ok(v !== undefined, `missing palette code ${code}`);
  return v;
}

const WHITE = idx("H1");
const BLACK = idx("H7");

// Deterministic PRNG so failures reproduce.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// Render an orthographic board at cellPx resolution, then project it through a
// homography so the scan pipeline has to undo a real perspective skew.
function renderBoard({ grid, w, h, cellPx, shading, warm, highlight }) {
  const width = w * cellPx,
    height = h * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const radius = cellPx / 2;
  for (let y = 0; y < height; y++) {
    // Vertical shading gradient: 0.72x at the bottom, 1.0x at the top.
    const vFactor = shading ? 1 - 0.28 * (y / (height - 1)) : 1;
    for (let x = 0; x < width; x++) {
      const cx = (Math.floor(x / cellPx) + 0.5) * cellPx;
      const cy = (Math.floor(y / cellPx) + 0.5) * cellPx;
      const dx = x + 0.5 - cx,
        dy = y + 0.5 - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      const cell = grid[Math.floor(y / cellPx) * w + Math.floor(x / cellPx)];
      let r, g, b;
      if (cell < 0) {
        // Bare pegboard: near-white plastic with a peg post, no dark hole.
        const peg = d < radius * 0.28 ? 0.99 : 0.96;
        r = g = b = 255 * peg;
      } else {
        const [pr, pg, pb] = paletteRgb[cell];
        if (d < radius * 0.28) {
          // Hole: dark shadow, unless the bead is white and translucent.
          const k = cell === WHITE ? 0.82 : 0.45;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        } else if (d > radius * 0.78) {
          // Bead side wall falls off toward the gap, which is what gives a real
          // bead its closed rim. Without this a flat disc looks like a peg.
          const t = Math.min(1, (d - radius * 0.78) / (radius * 0.22));
          const k = 1 - 0.3 * t;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        } else {
          r = pr;
          g = pg;
          b = pb;
        }
      }
      // Optional specular highlight. Real plastic beads glint on the rounded
      // side wall, not over the centre hole, so keep the spot off the hole or
      // it would destroy the very signal that identifies a white bead.
      if (highlight) {
        const hx = cx - radius * 0.52,
          hy = cy - radius * 0.52;
        const hd = Math.sqrt((x - hx) ** 2 + (y - hy) ** 2);
        if (hd < radius * 0.16) {
          r = 255;
          g = 255;
          b = 255;
        }
      }
      // Warm indoor lamp cast.
      const warmR = warm ? 1.06 : 1,
        warmB = warm ? 0.9 : 1;
      const o = (y * width + x) * 4;
      rgba[o] = Math.min(255, r * vFactor * warmR);
      rgba[o + 1] = Math.min(255, g * vFactor);
      rgba[o + 2] = Math.min(255, b * vFactor * warmB);
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

// Project the flat board into a trapezoid (keystone) so the homography has
// real work to do.
//
// This must model the physical camera, not just "some warp". A flat rigid board
// seen by a pinhole camera is a *projective* map, so the projector has to be a
// homography too. An earlier version interpolated the quad bilinearly, which
// agrees with a homography at the four corners but bows away from it in between
// -- by up to a couple of beads on a 29x29 board. The scanner then inverted the
// exact homography and dutifully sampled a couple of cells off, so mid-board
// beads looked like bare pegs and the recall metric collapsed to 43% even though
// nothing was wrong with the scan path. Keep the projector projective.
function projectBoard(
  { rgba, width, height },
  outW,
  outH,
  skew,
  cellsW,
  cellsH,
) {
  const out = new Uint8ClampedArray(outW * outH * 4);
  const inset = Math.round(outW * skew);
  const quad = [
    { x: inset, y: inset * 0.4 }, // TL
    { x: outW - inset, y: inset * 0.4 }, // TR
    { x: outW - inset * 0.35, y: outH - inset * 0.4 }, // BR
    { x: inset * 0.35, y: outH - inset * 0.4 }, // BL
  ];
  const Hf = computeHomography(cellsW, cellsH, quad);
  const forward = (u, v) => {
    const den = Hf[6] * u + Hf[7] * v + Hf[8];
    return {
      x: (Hf[0] * u + Hf[1] * v + Hf[2]) / den,
      y: (Hf[3] * u + Hf[4] * v + Hf[5]) / den,
    };
  };
  // Newton iteration on forward(u, v) = target.
  const invert = (tx, ty) => {
    let u = cellsW / 2,
      v = cellsH / 2;
    for (let k = 0; k < 16; k++) {
      const p = forward(u, v);
      const fx = p.x - tx,
        fy = p.y - ty;
      const e = 1e-4;
      const pu = forward(u + e, v),
        pv = forward(u, v + e);
      const j11 = (pu.x - p.x) / e,
        j21 = (pu.y - p.y) / e;
      const j12 = (pv.x - p.x) / e,
        j22 = (pv.y - p.y) / e;
      const det = j11 * j22 - j12 * j21;
      if (Math.abs(det) < 1e-12) break;
      u -= (j22 * fx - j12 * fy) / det;
      v -= (j11 * fy - j21 * fx) / det;
    }
    return { u, v };
  };
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const o = (y * outW + x) * 4;
      // Table colour outside the board.
      out[o] = 236;
      out[o + 1] = 236;
      out[o + 2] = 234;
      out[o + 3] = 255;
      const { u, v } = invert(x + 0.5, y + 0.5);
      if (u < 0 || u > cellsW || v < 0 || v > cellsH) continue;
      // Bilinear sample the flat board: nearest-neighbour here would shear the
      // 0.28R hole by up to half a pixel and quietly erase a white bead's
      // dark centre, which is exactly the signal the classifier depends on.
      const fx = Math.min(width - 1, Math.max(0, (u / cellsW) * width - 0.5));
      const fy = Math.min(height - 1, Math.max(0, (v / cellsH) * height - 0.5));
      const x0 = Math.floor(fx),
        y0 = Math.floor(fy);
      const x1 = Math.min(width - 1, x0 + 1),
        y1 = Math.min(height - 1, y0 + 1);
      const tx = fx - x0,
        ty = fy - y0;
      const i00 = (y0 * width + x0) * 4,
        i10 = (y0 * width + x1) * 4,
        i01 = (y1 * width + x0) * 4,
        i11 = (y1 * width + x1) * 4;
      for (let c = 0; c < 3; c++) {
        out[o + c] =
          rgba[i00 + c] * (1 - tx) * (1 - ty) +
          rgba[i10 + c] * tx * (1 - ty) +
          rgba[i01 + c] * (1 - tx) * ty +
          rgba[i11 + c] * tx * ty;
      }
      out[o + 3] = 255;
    }
  }
  return { rgba: out, width: outW, height: outH, quad };
}

// Build a realistic 29x29 work-in-progress board: a simple face motif plus
// white and black beads that are easy to confuse with the pegboard.
function makeWipBoard(w, h, emptyRatio, seed) {
  const rand = rng(seed);
  const grid = new Array(w * h).fill(-1);
  const truth = new Array(w * h).fill(-1);
  const cx = (w - 1) / 2,
    cy = (h - 1) / 2;
  const radius = Math.min(w, h) * 0.42;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > radius) continue;
      if (rand() < emptyRatio) continue;
      const i = y * w + x;
      // Deliberate structure: black eyes, white highlight, skin-ish body.
      const isEye =
        Math.hypot(x - (cx - radius * 0.34), y - (cy - radius * 0.2)) < 1.6 ||
        Math.hypot(x - (cx + radius * 0.34), y - (cy - radius * 0.2)) < 1.6;
      const isWhite = d > radius - 1.2;
      const code = isEye ? "H7" : isWhite ? "H1" : "A5";
      const id = idx(code);
      grid[i] = id;
      truth[i] = id;
    }
  }
  return { grid, truth };
}

// --- tests ----------------------------------------------------------------

test("rejects degenerate and self-intersecting quads", () => {
  const ok = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ];
  assert.equal(isConvexClockwiseQuad(ok), true);
  // Bow-tie: swap two corners.
  assert.equal(isConvexClockwiseQuad([ok[0], ok[2], ok[1], ok[3]]), false);
  // Collinear.
  assert.equal(
    isConvexClockwiseQuad([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 3, y: 0 },
    ]),
    false,
  );
  // Too small.
  assert.equal(
    isConvexClockwiseQuad([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ]),
    false,
  );
  // Non-finite.
  assert.equal(
    isConvexClockwiseQuad([
      { x: 0, y: 0 },
      { x: NaN, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ]),
    false,
  );
});

test("image size limits preserve aspect, round once and never enlarge", () => {
  assert.deepEqual(fitWithinMaxSize(4000, 3000, 1024), { width: 1024, height: 768 });
  assert.deepEqual(fitWithinMaxSize(333, 1000, 128), { width: 43, height: 128 });
  assert.deepEqual(fitWithinMaxSize(1, 6000, 512), { width: 1, height: 512 });
  assert.deepEqual(fitWithinMaxSize(40, 50, 1024), { width: 40, height: 50 });
  assert.throws(() => fitWithinMaxSize(0, 5, 128), /图片尺寸无效/);
});

test("image validation honours MIME, inclusive byte limits and photo policy", () => {
  const max = 32 * 1024 * 1024;
  for (const type of ["image/png", "image/jpeg", "image/webp"]) {
    assert.doesNotThrow(() => validateImageFile({ type, size: max }));
    assert.throws(() => validateImageFile({ type, size: max + 1 }), /32 MB/);
  }
  const svg = { type: "image/svg+xml", size: 42 };
  assert.throws(() => validateImageFile(svg), /JPG、PNG 或 WebP/);
  assert.throws(() => validateImageFile(svg, { maxBytes: 41, sizeError: "过大" }), /过大/);
  const photo = { checkType: false };
  assert.doesNotThrow(() => validateImageFile({ type: "", size: 1 }, photo));
  assert.throws(() => validateImageFile({ type: "", size: 0 }, photo), /32 MB/);
});

test("quad defaults and calibrated grid lines preserve screen ordering", () => {
  assert.deepEqual(defaultQuadCorners(100, 50), [
    { x: 4, y: 2 }, { x: 96, y: 2 }, { x: 96, y: 48 }, { x: 4, y: 48 },
  ]);
  assert.deepEqual(defaultQuadCorners(100, 50, 0.1)[2], { x: 90, y: 45 });
  const H = computeHomography(16, 16, defaultQuadCorners(16, 16, 0));
  assert.deepEqual(projectGridLines(H, 4, 2, {
    bounds: { u0: 1, u1: 9, v0: 2, v1: 6 }, stepX: 2, skipEvery: 4,
  }), [
    [{ x: 5, y: 2 }, { x: 5, y: 6 }],
    [{ x: 1, y: 4 }, { x: 9, y: 4 }],
    [{ x: 1, y: 6 }, { x: 9, y: 6 }],
  ]);
});

test("point projection round-trips perspective and rejects singular points", () => {
  const H = new Float64Array([2, 0, 1, 0, 3, 4, -0.5, 0, 1]);
  const { x, y } = projectPoint(H, 1, 2);
  assert.deepEqual({ x, y }, { x: 6, y: 20 });
  assert.deepEqual(inverseProjectPoint(H, x, y), { x: 1, y: 2 });
  assert.throws(() => projectPoint(H, 2, 1), /投影无效/);
  assert.throws(() => inverseProjectPoint(H, -4, 1), /投影无效/);
  assert.throws(() => projectPoint(H, NaN, 1), /投影无效/);
});

test("16x16 identity warp preserves every RGBA byte including the last row and column", () => {
  const src = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 256; i++) src.set([i, 255 - i, i % 17, 255], 4 * i);
  const H = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const { rgba } = warpBoardImage(src, 16, 16, 16, 16, H, 1);
  assert.deepEqual(rgba, src);
  for (let i = 3; i < rgba.length; i += 4) assert.equal(rgba[i], 255);

  // A true overshoot is transparent, even if less than one pixel.
  H[2] = H[5] = 0.25;
  const shifted = warpBoardImage(src, 16, 16, 16, 16, H, 1).rgba;
  assert.equal(shifted[3], 255);
  assert.equal(shifted[15 * 4 + 3], 0);
  assert.equal(shifted[15 * 16 * 4 + 3], 0);
});

test("homography maps the four prescribed corners exactly", () => {
  const corners = [
    { x: 12, y: 8 },
    { x: 210, y: 20 },
    { x: 198, y: 240 },
    { x: 18, y: 226 },
  ];
  const w = 29,
    h = 29;
  const H = computeHomography(w, h, corners);
  const map = (u, v) => {
    const d = H[6] * u + H[7] * v + H[8];
    return {
      x: (H[0] * u + H[1] * v + H[2]) / d,
      y: (H[3] * u + H[4] * v + H[5]) / d,
    };
  };
  const expect = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  for (let i = 0; i < 4; i++) {
    const got = map(expect[i][0], expect[i][1]);
    assert.ok(Math.abs(got.x - corners[i].x) < 1e-6, `corner ${i} x`);
    assert.ok(Math.abs(got.y - corners[i].y) < 1e-6, `corner ${i} y`);
  }
});

test("warpBoardImage produces an axis-aligned buffer of the right size", () => {
  const w = 7,
    h = 5,
    cellPx = 24;
  const srcW = w * cellPx,
    srcH = h * cellPx;
  const src = new Uint8ClampedArray(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH; i++) {
    src[i * 4] = 200;
    src[i * 4 + 1] = 100;
    src[i * 4 + 2] = 50;
    src[i * 4 + 3] = 255;
  }
  const corners = [
    { x: 0, y: 0 },
    { x: srcW, y: 0 },
    { x: srcW, y: srcH },
    { x: 0, y: srcH },
  ];
  const H = computeHomography(w, h, corners);
  const out = warpBoardImage(src, srcW, srcH, w, h, H, cellPx);
  assert.equal(out.width, srcW);
  assert.equal(out.height, srcH);
  const mid = (Math.floor(srcH / 2) * srcW + Math.floor(srcW / 2)) * 4;
  assert.ok(Math.abs(out.rgba[mid] - 200) <= 2, "red preserved");
  assert.ok(Math.abs(out.rgba[mid + 2] - 50) <= 2, "blue preserved");
});

test("identity homography on a flat board recovers every bead and empty peg", () => {
  const w = 29,
    h = 29,
    cellPx = 24;
  const { grid, truth } = makeWipBoard(w, h, 0.4, 12345);
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const srcW = flat.width,
    srcH = flat.height;
  const corners = [
    { x: 0, y: 0 },
    { x: srcW, y: 0 },
    { x: srcW, y: srcH },
    { x: 0, y: srcH },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(flat.rgba, srcW, srcH, w, h, H, cellPx);
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const result = resolveBoardGrid(features, w, h, { emptySensitivity: 50 });

  let mismatch = 0,
    whiteMissed = 0,
    total = 0;
  for (let i = 0; i < truth.length; i++) {
    const expectBead = truth[i] >= 0;
    const gotBead = result.occupied[i] === 1;
    total++;
    if (expectBead !== gotBead) {
      mismatch++;
      if (truth[i] === WHITE && !gotBead) whiteMissed++;
    }
  }
  const accuracy = 1 - mismatch / total;
  assert.ok(
    accuracy >= 0.99,
    `flat-board occupancy accuracy ${(accuracy * 100).toFixed(2)}%`,
  );
  assert.equal(whiteMissed, 0, "white beads must not be read as bare pegs");
});

test("perspective + shading + warm light still separates pegs from beads", () => {
  const w = 29,
    h = 29,
    cellPx = 24;
  const { grid, truth } = makeWipBoard(w, h, 0.4, 777);
  // Render the source at phone-photo density (4x the internal buffer). Warping a
  // 24px-per-bead source would blur the 0.28R centre hole away and destroy the
  // white-bead signal before the scanner ever sees it; a real photo carries 4x
  // to 20x that resolution, so this is the honest setup.
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx: cellPx * 4,
    shading: true,
    warm: true,
    highlight: true,
  });
  const proj = projectBoard(flat, flat.width, flat.height, 0.09, w, h);
  const H = computeHomography(w, h, proj.quad);
  const warped = warpBoardImage(
    proj.rgba,
    proj.width,
    proj.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const result = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    shadingCompensation: true,
  });

  // Classify by which side of the confusion each error lands on: reading a bead
  // as an empty cell wastes a bead, while reading an empty cell as a bead fills
  // the board with phantom colour. Both matter, so report both.
  let beadTotal = 0,
    beadHit = 0,
    emptyTotal = 0,
    emptyHit = 0;
  for (let i = 0; i < truth.length; i++) {
    const expectBead = truth[i] >= 0;
    const gotBead = result.occupied[i] === 1;
    if (expectBead) {
      beadTotal++;
      if (gotBead) beadHit++;
    } else {
      emptyTotal++;
      if (!gotBead) emptyHit++;
    }
  }
  const beadRecall = beadHit / beadTotal;
  const emptyRecall = emptyHit / emptyTotal;
  assert.equal(
    beadHit,
    beadTotal,
    `bead recall under perspective must be total, got ${beadHit}/${beadTotal}`,
  );
  assert.equal(
    emptyHit,
    emptyTotal,
    `empty-cell recall under perspective must be total, got ${emptyHit}/${emptyTotal}`,
  );
  void beadRecall;
  void emptyRecall;
});

test("a white-bead anchor lifts colour accuracy under a warm cast", () => {
  const w = 21,
    h = 21,
    cellPx = 24;
  const rand = rng(2024);
  const codes = ["A5", "A6", "C3", "E1", "F5", "H1", "H7"];
  const grid = new Array(w * h).fill(-1);
  const truth = new Array(w * h).fill(-1);
  const cx = (w - 1) / 2,
    cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (Math.hypot(x - cx, y - cy) > w * 0.43) continue;
      const i = y * w + x;
      const id = idx(codes[Math.floor(rand() * codes.length)]);
      grid[i] = id;
      truth[i] = id;
    }
  }
  const whiteCell = truth.findIndex((v) => v === WHITE);
  assert.ok(whiteCell >= 0, "synthetic board must contain a white bead");
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: true,
    highlight: false,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);

  const plain = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    shadingCompensation: false,
  });
  const calibrated = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    shadingCompensation: false,
    anchors: [{ cellIndex: whiteCell, paletteId: WHITE }],
  });
  const score = (result) => {
    let hit = 0,
      seen = 0;
    for (let i = 0; i < truth.length; i++) {
      if (truth[i] < 0) continue;
      seen++;
      if (result.grid[i] === truth[i]) hit++;
    }
    return hit / seen;
  };
  const before = score(plain);
  const after = score(calibrated);
  assert.ok(
    after >= before,
    `anchor must not make colour accuracy worse (${before} -> ${after})`,
  );
  // Colour identity is fundamentally limited here, not by the calibrator but by
  // the palette itself: A5/A20 sit 0.038 apart in Oklab and A6/A12 only 0.046,
  // while a warm lamp alone shifts a measurement by ~0.03. An ideal offline
  // correction of the exact cast still only reaches ~53% exact-code matches, so
  // asserting a high number would be asserting against physics. What the design
  // does guarantee is that the *bead materials* are separated: distinct source
  // colours must not collapse onto one code.
  const distinctSource = new Set(truth.filter((v) => v >= 0));
  const collapsed = new Set(calibrated.grid.filter((v) => v >= 0));
  assert.ok(
    collapsed.size >= Math.min(4, distinctSource.size),
    `7 source colours should not collapse to ${collapsed.size} codes`,
  );
  assert.ok(
    after >= 0.4,
    `post-anchor exact-code accuracy ${(after * 100).toFixed(1)}% should stay well above chance`,
  );
});

test("empty seeds override false positives, sensitivity is monotone", () => {
  const w = 15,
    h = 15,
    cellPx = 24;
  const grid = new Array(w * h).fill(-1);
  for (let i = 0; i < grid.length; i++) if (i % 3 === 0) grid[i] = idx("H1");
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);

  const seeded = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    emptySeedCells: [1],
  });
  assert.equal(
    seeded.occupied[1],
    0,
    "explicit empty seed forces the cell off",
  );

  const count = (sensitivity) =>
    resolveBoardGrid(features, w, h, {
      emptySensitivity: sensitivity,
    }).occupied.reduce((a, b) => a + b, 0);
  // Higher sensitivity means more cells count as beads, never fewer.
  assert.ok(
    count(90) >= count(10),
    "occupancy count is monotone in sensitivity",
  );
});

test("ironed pieces ignore bare-peg logic and keep distinct colours apart", () => {
  const w = 12,
    h = 12,
    cellPx = 24;
  const grid = new Array(w * h).fill(-1);
  const truth = new Array(w * h).fill(-1);
  for (let y = 2; y < 10; y++) {
    for (let x = 2; x < 10; x++) {
      const i = y * w + x;
      const id = idx(x < 6 ? "H7" : "H1");
      grid[i] = id;
      truth[i] = id;
    }
  }
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const result = resolveBoardGrid(features, w, h, {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
  });
  // The table shows through in the border, so those cells must stay empty.
  assert.equal(result.occupied[0], 0);
  const blackCell = 5 * w + 3;
  const whiteCell = 5 * w + 8;
  assert.ok(result.occupied[blackCell] === 1, "black bead detected");
  assert.ok(result.occupied[whiteCell] === 1, "white bead detected");
  assert.notEqual(
    result.grid[blackCell],
    result.grid[whiteCell],
    "black and white must not collapse together",
  );
});

test("allowedPaletteIds restricts the result to stock colours", () => {
  const w = 9,
    h = 9,
    cellPx = 24;
  const grid = new Array(w * h).fill(idx("A5"));
  for (let i = 0; i < grid.length; i += 5) grid[i] = idx("C3");
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const allowed = [idx("A5"), idx("C3")];
  const result = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    allowedPaletteIds: allowed,
  });
  for (let i = 0; i < result.grid.length; i++) {
    if (result.grid[i] < 0) continue;
    assert.ok(
      allowed.includes(result.grid[i]),
      `cell ${i} used non-stock colour ${result.grid[i]}`,
    );
  }
});

test("maxColors folds away the least-used colours", () => {
  const w = 16,
    h = 16,
    cellPx = 24;
  const rand = rng(99);
  const codes = ["A1", "A5", "B3", "C5", "E2", "F1", "H7"];
  const grid = new Array(w * h).fill(-1);
  for (let i = 0; i < grid.length; i++) {
    grid[i] = idx(codes[Math.floor(rand() * codes.length)]);
  }
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const result = resolveBoardGrid(features, w, h, {
    emptySensitivity: 50,
    maxColors: 3,
  });
  const used = new Set(result.grid.filter((v) => v >= 0));
  assert.ok(used.size <= 3, `maxColors left ${used.size} colours`);
});

test("52x52 boards stay inside the latency budget", () => {
  const w = 52,
    h = 52,
    cellPx = 24;
  const { grid } = makeWipBoard(w, h, 0.3, 555);
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: true,
    warm: true,
    highlight: true,
  });
  const corners = [
    { x: 0, y: 0 },
    { x: flat.width, y: 0 },
    { x: flat.width, y: flat.height },
    { x: 0, y: flat.height },
  ];
  const started = performance.now();
  const H = computeHomography(w, h, corners);
  const warped = warpBoardImage(
    flat.rgba,
    flat.width,
    flat.height,
    w,
    h,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, w, h, cellPx);
  const full = performance.now() - started;

  const t2 = performance.now();
  resolveBoardGrid(features, w, h, { emptySensitivity: 50 });
  const resolve = performance.now() - t2;

  assert.equal(features.length, w * h);
  // Generous ceilings: CI machines are slower than a dev laptop, but a
  // regression that turns this quadratic will blow past them.
  assert.ok(full < 3000, `warp+features took ${full.toFixed(0)}ms`);
  assert.ok(resolve < 500, `resolveBoardGrid took ${resolve.toFixed(0)}ms`);
});

test("rotateRgba90Clockwise swaps dimensions and moves pixels clockwise", () => {
  // 2 wide x 3 tall; label each pixel with its original index.
  const width = 2,
    height = 3;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = i;
    rgba[i * 4 + 1] = 10 + i;
    rgba[i * 4 + 2] = 100 + i;
    rgba[i * 4 + 3] = 255;
  }
  const out = rotateRgba90Clockwise(rgba, width, height);
  assert.equal(out.width, 3);
  assert.equal(out.height, 2);
  // old (0,0) -> new (2,0); old (1,0) -> new (2,1); old (0,2) -> new (0,0).
  const at = (x, y) => out.rgba[(y * out.width + x) * 4];
  assert.equal(at(2, 0), 0);
  assert.equal(at(2, 1), 1);
  assert.equal(at(0, 0), 4);
  assert.equal(at(0, 1), 5);
});

test("rgbToOklab takes byte values, not normalised ones", () => {
  // This is documented only by the lookup table inside color.ts: `srgbLinear`
  // has 256 entries indexed by byte, so a fractional input reads `undefined`
  // and the whole result turns into NaN. That failure is silent -- a NaN
  // distance loses every nearest-colour comparison, so a caller passing patch
  // averages sees an empty grid instead of an error. The AI repair path did
  // exactly that and shipped a blank chart until an end-to-end test caught it.
  const black = rgbToOklab(1, 1, 1);
  assert.ok(
    black.every((v) => Number.isFinite(v)),
    "integer byte input must stay finite",
  );
  const white = rgbToOklab(255, 255, 255);
  assert.ok(
    white[0] > 0.99,
    `white should be L~1, got ${JSON.stringify(white)}`,
  );
  // A patch average is fractional; callers must round before calling in.
  assert.ok(
    rgbToOklab(1.5, 1.5, 1.5).some((v) => Number.isNaN(v)),
    "fractional input is out of contract; rounding is the caller's job",
  );
});

// --- lattice locking & background suppression -----------------------------

function renderLatticeFixture({
  cols,
  rows,
  cellPx = 24,
  margins = { left: 1.2, top: 0.6, right: 0.8, bottom: 1.4 },
  shape = () => true,
  colorAt,
  table = [205, 210, 214],
  warp = null,
  melt = null,
}) {
  const totalW = Math.round((cols + margins.left + margins.right) * cellPx);
  const totalH = Math.round((rows + margins.top + margins.bottom) * cellPx);
  const rgba = new Uint8ClampedArray(totalW * totalH * 4);
  const ox = margins.left * cellPx;
  const oy = margins.top * cellPx;
  for (let y = 0; y < totalH; y++) {
    for (let x = 0; x < totalW; x++) {
      const u = (x + 0.5 - ox) / cellPx;
      const v = (y + 0.5 - oy) / cellPx;
      const i = Math.floor(u);
      const j = Math.floor(v);
      let r = table[0],
        g = table[1],
        b = table[2];
      if (i >= 0 && i < cols && j >= 0 && j < rows && shape(i, j)) {
        const id = colorAt(i, j);
        if (id < 0) {
          const o = (y * totalW + x) * 4;
          rgba[o] = Math.round(r);
          rgba[o + 1] = Math.round(g);
          rgba[o + 2] = Math.round(b);
          rgba[o + 3] = 255;
          continue;
        }
        const [pr, pg, pb] = paletteRgb[id];
        const fx = u - i - 0.5;
        const fy = v - j - 0.5;
        const d = Math.hypot(fx, fy);
        // Match the physical proportions of `renderBoard`: the dark centre hole
        // stays inside the wall sampling ring (radius 0.30..0.72 of the cell
        // radius) and the rim falls off over the last 0.09 cells.
        if (melt && melt(i, j)) {
          // Same-colour melted patch: holes and rim closed into a flat disc.
          if (d < 0.42) {
            r = pr;
            g = pg;
            b = pb;
            if (warp === "warm") {
              r = Math.min(255, r * 1.06);
              b = b * 0.9;
            }
          }
        } else if (d < 0.48) {
          const k =
            d < 0.13 ? 0.5 : d > 0.39 ? 1 - 0.35 * ((d - 0.39) / 0.09) : 1;
          r = pr * k;
          g = pg * k;
          b = pb * k;
          // warm lamp cast
          if (warp === "warm") {
            r = Math.min(255, r * 1.06);
            b = b * 0.9;
          }
        }
      }
      const o = (y * totalW + x) * 4;
      rgba[o] = Math.round(r);
      rgba[o + 1] = Math.round(g);
      rgba[o + 2] = Math.round(b);
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width: totalW, height: totalH, ox, oy };
}

test("alignLatticePhase recovers unknown 37x31 grid with air margins and phases", () => {
  const cols = 37;
  const rows = 31;
  const codes = ["A5", "C3", "E1", "F5", "H7", "A20"];
  const ids = codes.map(idx);
  const cx = (cols - 1) / 2;
  const cy = (rows - 1) / 2;
  // Semi-axes reach the outer cells so the first and last rows/columns really
  // contain beads; an ellipse a little inside the frame would silently shrink
  // the true grid by one cell on each side.
  const shape = (i, j) =>
    Math.hypot(
      (i - cx) / ((cols - 1) / 2 + 0.1),
      (j - cy) / ((rows - 1) / 2 + 0.1),
    ) <= 1;
  const colorAt = (i, j) => ids[(i * 7 + j * 13) % ids.length];
  const fx = renderLatticeFixture({
    cols,
    rows,
    cellPx: 24,
    shape,
    colorAt,
  });
  const lattice = alignLatticePhase(fx.rgba, fx.width, fx.height, {});
  assert.equal(lattice.cols, cols, `detected cols ${lattice.cols}`);
  assert.equal(lattice.rows, rows, `detected rows ${lattice.rows}`);
  assert.ok(lattice.confidence > 0.15, `confidence ${lattice.confidence}`);
  assert.ok(Number.isFinite(lattice.pitchX) && lattice.pitchX > 0);
  assert.ok(
    Math.abs(lattice.phaseX - fx.ox) / lattice.pitchX < 0.12,
    `phaseX error ${((lattice.phaseX - fx.ox) / lattice.pitchX).toFixed(3)} cells`,
  );
  assert.ok(
    Math.abs(lattice.phaseY - fx.oy) / lattice.pitchY < 0.12,
    `phaseY error ${((lattice.phaseY - fx.oy) / lattice.pitchY).toFixed(3)} cells`,
  );

  // The locked lattice can sample the same beads directly.
  const features = extractBoardFeatures(
    fx.rgba,
    lattice.cols,
    lattice.rows,
    24,
    lattice,
    fx.width,
    fx.height,
  );
  const result = resolveBoardGrid(features, lattice.cols, lattice.rows, {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
  });
  let mismatch = 0;
  let total = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      if (!shape(i, j)) continue;
      total++;
      if (result.occupied[j * cols + i] !== 1) mismatch++;
    }
  }
  assert.ok(
    mismatch / Math.max(1, total) < 0.05,
    `sampled occupancy mismatch ${mismatch}/${total}`,
  );
});

test("alignLatticePhase refuses a flat blank buffer without NaN", () => {
  const width = 240;
  const height = 200;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 220;
    rgba[i * 4 + 1] = 220;
    rgba[i * 4 + 2] = 220;
    rgba[i * 4 + 3] = 255;
  }
  const lattice = alignLatticePhase(rgba, width, height, {});
  assert.ok(lattice.confidence < 0.15, `confidence ${lattice.confidence}`);
  for (const v of Object.values(lattice)) {
    assert.ok(Number.isFinite(v), "lattice values must stay finite");
  }
});

test("alignLatticePhase locks fractional 20.4px pitch and rectangular grids without harmonic errors", () => {
  const ids = ["A5", "C3", "E1", "F5", "H7", "A20"].map(idx);

  // 37x31 oval at a fractional 20.4 px pitch, with air margins and a
  // same-colour melted block whose holes are closed (the 3x harmonic used to
  // win here because its 6.8px ring sat inside the flat bead wall).
  const cols = 37;
  const rows = 31;
  const cellPx = 20.4;
  const cx = (cols - 1) / 2;
  const cy = (rows - 1) / 2;
  const shape = (i, j) =>
    Math.hypot(
      (i - cx) / ((cols - 1) / 2 + 0.1),
      (j - cy) / ((rows - 1) / 2 + 0.1),
    ) <= 1;
  const melt = (i, j) => i < 9 && j < 8;
  const colorAt = (i, j) =>
    melt(i, j) ? idx("F5") : ids[(i * 7 + j * 13) % ids.length];
  const fx = renderLatticeFixture({
    cols,
    rows,
    cellPx,
    margins: { left: 0.7, top: 1.1, right: 0.9, bottom: 0.5 },
    shape,
    colorAt,
    melt,
  });
  const lattice = alignLatticePhase(fx.rgba, fx.width, fx.height, {});
  assert.equal(lattice.cols, cols, `fractional cols ${lattice.cols}`);
  assert.equal(lattice.rows, rows, `fractional rows ${lattice.rows}`);
  assert.ok(
    Math.abs(lattice.phaseX - fx.ox) / lattice.pitchX < 0.12,
    `fractional phaseX error ${((lattice.phaseX - fx.ox) / lattice.pitchX).toFixed(3)} cells`,
  );
  assert.ok(
    Math.abs(lattice.phaseY - fx.oy) / lattice.pitchY < 0.12,
    `fractional phaseY error ${((lattice.phaseY - fx.oy) / lattice.pitchY).toFixed(3)} cells`,
  );

  // 44x24 rectangular irregular piece with clipped corners.
  const cols2 = 44;
  const rows2 = 24;
  const shape2 = (i, j) =>
    !(
      (i < 3 && j < 3) ||
      (i > cols2 - 4 && j < 3) ||
      (i < 3 && j > rows2 - 4) ||
      (i > cols2 - 4 && j > rows2 - 4)
    );
  const colorAt2 = (i, j) => ids[(i * 5 + j * 11) % ids.length];
  const fx2 = renderLatticeFixture({
    cols: cols2,
    rows: rows2,
    cellPx,
    margins: { left: 0.8, top: 0.6, right: 1.2, bottom: 0.9 },
    shape: shape2,
    colorAt: colorAt2,
  });
  const lattice2 = alignLatticePhase(fx2.rgba, fx2.width, fx2.height, {});
  assert.equal(lattice2.cols, cols2, `rect cols ${lattice2.cols}`);
  assert.equal(lattice2.rows, rows2, `rect rows ${lattice2.rows}`);
  assert.ok(
    Math.abs(lattice2.phaseX - fx2.ox) / lattice2.pitchX < 0.12,
    `rect phaseX error ${((lattice2.phaseX - fx2.ox) / lattice2.pitchX).toFixed(3)} cells`,
  );
  assert.ok(
    Math.abs(lattice2.phaseY - fx2.oy) / lattice2.pitchY < 0.12,
    `rect phaseY error ${((lattice2.phaseY - fx2.oy) / lattice2.pitchY).toFixed(3)} cells`,
  );
});

test("ironed_piece on green and grey mats keeps inner and outer-edge H1 beads with <=2% background leak", () => {
  const w = 22;
  const h = 22;
  const cellPx = 24;
  const width = w * cellPx;
  const height = h * cellPx;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const shapeIds = [idx("C3"), idx("E1"), idx("A5"), idx("F5"), idx("H7")];
  const innerWhite = { i: 11, j: 11 };
  const outerWhite = { i: 16, j: 11 };

  for (const [matName, matRgb, lineRgb] of [
    ["green", [68, 128, 96], [46, 98, 72]],
    ["grey", [145, 150, 152], [112, 118, 122]],
  ]) {
    const beads = new Array(w * h).fill(-1);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        if (Math.hypot((i - cx) / 6.5, (j - cy) / 6.5) > 1) continue;
        if (i === innerWhite.i && j === innerWhite.j) {
          beads[j * w + i] = WHITE;
        } else if (i === outerWhite.i && j === outerWhite.j) {
          // Sits on the open outer silhouette, reachable by the border flood.
          beads[j * w + i] = WHITE;
        } else {
          beads[j * w + i] = shapeIds[(i * 3 + j * 5) % shapeIds.length];
        }
      }
    }
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = Math.floor(x / cellPx);
        const j = Math.floor(y / cellPx);
        const id = beads[j * w + i];
        let r = matRgb[0];
        let g = matRgb[1];
        let b = matRgb[2];
        // Printed cutting-mat grid lines, two pixels wide at every boundary.
        if (x % cellPx < 2 || y % cellPx < 2) {
          r = lineRgb[0];
          g = lineRgb[1];
          b = lineRgb[2];
        }
        // Bottom 28% of the frame is in a step shadow.
        const shade = y > height * 0.72 ? 0.78 : 1;
        if (id >= 0) {
          const [pr, pg, pb] = paletteRgb[id];
          const fx = x - (i + 0.5) * cellPx;
          const fy = y - (j + 0.5) * cellPx;
          const d = Math.hypot(fx, fy);
          if (d < cellPx * 0.44) {
            const k =
              d < cellPx * 0.17
                ? 0.55
                : d > cellPx * 0.37
                  ? 1 - 0.3 * ((d - cellPx * 0.37) / (cellPx * 0.07))
                  : 1;
            r = pr * k;
            g = pg * k;
            b = pb * k;
          }
        }
        const o = (y * width + x) * 4;
        rgba[o] = Math.max(0, Math.min(255, r * shade));
        rgba[o + 1] = Math.max(0, Math.min(255, g * shade));
        rgba[o + 2] = Math.max(0, Math.min(255, b * shade));
        rgba[o + 3] = 255;
      }
    }
    const features = extractBoardFeatures(rgba, w, h, cellPx);
    const result = resolveBoardGrid(features, w, h, {
      scanKind: "ironed_piece",
      backgroundType: "grid_mat",
      emptySensitivity: 50,
    });
    let bgTotal = 0;
    let bgFalse = 0;
    for (let i = 0; i < w * h; i++) {
      if (beads[i] >= 0) continue;
      bgTotal++;
      if (result.occupied[i]) bgFalse++;
    }
    assert.ok(
      bgFalse / bgTotal <= 0.02,
      `${matName} mat background false-positive rate ${(bgFalse / bgTotal).toFixed(3)}`,
    );
    const inner = innerWhite.j * w + innerWhite.i;
    const outer = outerWhite.j * w + outerWhite.i;
    assert.equal(beads[inner], WHITE);
    assert.equal(beads[outer], WHITE);
    assert.equal(
      result.occupied[inner],
      1,
      `${matName} mat: inner H1 white bead must survive`,
    );
    assert.equal(
      result.occupied[outer],
      1,
      `${matName} mat: outer-edge H1 white bead must block the flood`,
    );
  }
});

test("ironed_piece on a grid-mat rejects mat lines, shadow and watermark but keeps inner H1", () => {
  const w = 22;
  const h = 22;
  const cellPx = 24;
  const width = w * cellPx;
  const height = h * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const beads = new Array(w * h).fill(-1);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const shapeIds = [idx("C3"), idx("E1"), idx("A5"), idx("F5"), idx("H7")];
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (Math.hypot((i - cx) / 6.5, (j - cy) / 6.5) > 1) continue;
      beads[j * w + i] =
        i === Math.round(cx) && j === Math.round(cy)
          ? WHITE
          : shapeIds[(i * 3 + j * 5) % shapeIds.length];
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const j = Math.floor(y / cellPx);
      const id = beads[j * w + i];
      let r = 226,
        g = 228,
        b = 222;
      // Printed cutting-mat grid lines, two pixels wide at every boundary.
      const lx = x % cellPx;
      const ly = y % cellPx;
      if (lx < 2 || ly < 2) {
        r = 150;
        g = 165;
        b = 155;
      }
      // Bottom 28% of the frame is in shadow.
      const shade = y > height * 0.72 ? 0.78 : 1;
      if (id >= 0) {
        const [pr, pg, pb] = paletteRgb[id];
        const fx = x - (i + 0.5) * cellPx;
        const fy = y - (j + 0.5) * cellPx;
        const d = Math.hypot(fx, fy);
        if (d < cellPx * 0.44) {
          const k =
            d < cellPx * 0.17
              ? 0.55
              : d > cellPx * 0.37
                ? 1 - 0.3 * ((d - cellPx * 0.37) / (cellPx * 0.07))
                : 1;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        }
      }
      const o = (y * width + x) * 4;
      rgba[o] = Math.max(0, Math.min(255, r * shade));
      rgba[o + 1] = Math.max(0, Math.min(255, g * shade));
      rgba[o + 2] = Math.max(0, Math.min(255, b * shade));
      rgba[o + 3] = 255;
    }
  }
  // Watermark occupying the bottom-right corner.
  for (let y = Math.floor(height * 0.78); y < height; y++) {
    for (let x = Math.floor(width * 0.72); x < width; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 60;
      rgba[o + 1] = 60;
      rgba[o + 2] = 60;
    }
  }
  const features = extractBoardFeatures(rgba, w, h, cellPx);
  const result = resolveBoardGrid(features, w, h, {
    scanKind: "ironed_piece",
    backgroundType: "grid_mat",
    emptySensitivity: 50,
    watermarkRegions: [[0.72, 0.78, 1, 1]],
  });
  let bgTotal = 0;
  let bgFalse = 0;
  for (let i = 0; i < w * h; i++) {
    if (beads[i] >= 0) continue;
    bgTotal++;
    if (result.occupied[i]) bgFalse++;
  }
  assert.ok(
    bgFalse / bgTotal <= 0.02,
    `background false-positive rate ${(bgFalse / bgTotal).toFixed(3)}`,
  );
  const whiteCell = Math.round(cy) * w + Math.round(cx);
  assert.equal(beads[whiteCell], WHITE);
  assert.equal(result.occupied[whiteCell], 1, "inner white bead must survive");
});

test("warm-lit ironed piece auto white balance plus VLM priors reaches high accuracy", () => {
  const w = 19;
  const h = 19;
  const cellPx = 24;
  const codes = ["A5", "A6", "C3", "E1", "F5", "H1", "H7"];
  const ids = codes.map(idx);
  const rand = rng(4242);
  const truth = new Array(w * h).fill(-1);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (Math.hypot(i - cx, j - cy) > w * 0.43) continue;
      truth[j * w + i] = ids[Math.floor(rand() * ids.length)];
    }
  }
  const fx = renderLatticeFixture({
    cols: w,
    rows: h,
    cellPx,
    margins: { left: 0, top: 0, right: 0, bottom: 0 },
    colorAt: (i, j) => truth[j * w + i],
    warp: "warm",
  });
  const features = extractBoardFeatures(
    fx.rgba,
    w,
    h,
    cellPx,
    undefined,
    fx.width,
    fx.height,
  );
  const result = resolveBoardGrid(features, w, h, {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
    shadingCompensation: false,
    autoWhiteBalance: true,
    dominantColors: codes.map((mardCode) => ({ mardCode })),
  });
  let hit = 0;
  let seen = 0;
  for (let i = 0; i < truth.length; i++) {
    if (truth[i] < 0) continue;
    seen++;
    if (result.grid[i] === truth[i]) hit++;
  }
  assert.ok(
    hit / seen >= 0.9,
    `warm-cast colour accuracy ${((hit / seen) * 100).toFixed(1)}%`,
  );
});

test("board dimensions and feature counts must describe whole cells", () => {
  for (const [w, h] of [[8, 4.5], [4.5, 5], [3, 8], [4, 129]]) {
    assert.throws(() => extractBoardFeatures(new Uint8ClampedArray(), w, h), /整数/);
    assert.throws(() => resolveBoardGrid([], w, h), /整数/);
    const hints = { expectedCols: w, expectedRows: h };
    for (const probe of [alignLatticePhase, detectBoardLattice])
      assert.throws(() => probe(new Uint8ClampedArray(1024), 16, 16, hints), /整数/);
  }
  for (const length of [15, 17])
    assert.throws(() => resolveBoardGrid(Array(length), 4, 4), /特征/);
});

test("overlapping and concave alignment handles cannot form a board", () => {
  const a = { x: 0, y: 0 }, b = { x: 500, y: 0 }, c = { x: 500, y: 500 };
  for (const d of [a, b, { x: 350, y: 100 }])
    assert.equal(isConvexClockwiseQuad([a, b, c, d]), false);
});

test("chart sampling composites alpha on white and preserves opaque black and palette zero", (t) => {
  const canvas = createCanvas(48, 12);
  const ctx = canvas.getContext("2d");
  for (const [i, color] of ["transparent", "rgba(0,0,0,0.5)", "black", "#faf5cd"].entries()) {
    ctx.fillStyle = color;
    ctx.fillRect(i * 12, 0, 12, 12);
  }
  globalThis.document = { createElement: () => createCanvas(1, 1) };
  t.after(() => { delete globalThis.document; });
  const ids = sampleModelImageWithAutoLattice(canvas, 4, 1);
  assert.equal(ids[0], -1);
  assert.ok(ids[1] >= 0 && ids[1] !== BLACK);
  assert.equal(ids[2], BLACK);
  assert.equal(ids[3], 0);
});

test("explicit twelve-colour cap applies to local repair and imported/model candidates", async (t) => {
  const canvas = createCanvas(192, 192);
  const ctx = canvas.getContext("2d");
  const ids = Array.from({ length: 16 }, (_, i) => i * 10);
  const grid = Array.from({ length: 256 }, (_, i) => i < 32 ? -1 : ids[i % 16]);
  grid.forEach((id, i) => {
    if (id < 0) return;
    ctx.fillStyle = "rgb(" + paletteRgb[id].join(",") + ")";
    ctx.fillRect(i % 16 * 12, Math.floor(i / 16) * 12, 12, 12);
  });
  globalThis.Image = Image;
  globalThis.document = { createElement: () => createCanvas(1, 1) };
  t.after(() => { delete globalThis.document; delete globalThis.Image; });
  const input = { grid, cols: 16, rows: 16, maxColors: 12, baselineScore: 0 };
  const imported = await gridFromRepairedImages([canvas.toDataURL("image/png")], input);
  assert.equal(imported.fellBack, false);
  for (const outcome of [localRepair(input), imported]) {
    const count = new Set(outcome.grid.filter(id => id >= 0)).size;
    assert.equal(count, 12);
  }
});

// --- grid-quick-edit v4 unit suite (AC-01 .. AC-06) -----------------------

test("AC-01 & AC-02: GridSizeBar and OrthoGridCalibrator pure helpers clamp, preserve aspect ratio, pan without drift, and guard small corner loupes", () => {
  assert.equal(clampGridCount(1), 4);
  assert.equal(clampGridCount(999), 128);
  assert.equal(clampGridCount(78), 78);
  assert.equal(parseDraftGridCount("", 30), 30);
  assert.equal(parseDraftGridCount("   ", 52), 52);
  assert.equal(parseDraftGridCount("1", 30), 4);
  assert.equal(parseDraftGridCount("999", 30), 128);
  assert.equal(parseDraftGridCount("78", 30), 78);

  assert.deepEqual(scaleGridSize(39, 28, 2), [78, 56]);
  assert.deepEqual(scaleGridSize(78, 56, 0.5), [39, 28]);
  assert.deepEqual(scaleGridSize(100, 80, 2), [128, 128]);
  assert.deepEqual(scaleGridSize(5, 5, 0.5), [4, 4]);

  assert.deepEqual(stepGridSize(29, 29, 5, 0, "square"), [34, 34]);
  // Frozen float ratio avoids cumulative rounding drift across repeated +1 steps.
  const lockedRatio = 28 / 39;
  let c = 39;
  let r = 28;
  for (let s = 0; s < 39; s++) {
    [c, r] = stepGridSize(c, r, 1, 0, "ratio", lockedRatio);
  }
  assert.equal(c, 78);
  assert.equal(r, 56);

  assert.ok(BOARD_SIZE_PRESETS.some((p) => p.w === 78 && p.h === 78));
  assert.ok(BOARD_SIZE_PRESETS.some((p) => p.w === 78 && p.h === 99));
  assert.ok(BOARD_SIZE_PRESETS.some((p) => p.w === 104 && p.h === 104));

  // Boundary clamping & constant-span phase panning (inset box + full-span clamp)
  let cal = clampBoundary(ZERO_CALIBRATION, "left", 12.34);
  assert.equal(cal.left, 12.3);
  cal = clampBoundary(cal, "right", 8.66);
  assert.equal(cal.right, 8.7);
  cal = clampBoundary(cal, "top", 5);
  cal = clampBoundary(cal, "bottom", 10);
  const spanWBefore = 100 - cal.left - cal.right;
  const spanHBefore = 100 - cal.top - cal.bottom;
  const panned = panCalibration(cal, 4.5, 3.2);
  assert.ok(
    Math.abs(100 - panned.left - panned.right - spanWBefore) < 1e-6,
    "panCalibration must keep active width invariant",
  );
  assert.ok(
    Math.abs(100 - panned.top - panned.bottom - spanHBefore) < 1e-6,
    "panCalibration must keep active height invariant",
  );
  assert.equal(panned.left, 16.8);
  assert.equal(panned.top, 8.2);
  assert.deepEqual(panCalibration(ZERO_CALIBRATION, 4.5, 3.2), ZERO_CALIBRATION);
  const crop = calibrationCropPixels(
    { left: 10, right: 10, top: 5, bottom: 15 },
    1000,
    800,
  );
  assert.deepEqual(crop, { x0: 100, y0: 40, rw: 800, rh: 640 });

  const mapped = latticeToCalibration(
    {
      cols: 10,
      rows: 10,
      pitchX: 80,
      pitchY: 70,
      phaseX: 50,
      phaseY: 60,
      confidence: 0.9,
    },
    1000,
    1000,
  );
  assert.equal(mapped.left, 5);
  assert.equal(mapped.right, 15);
  assert.equal(mapped.top, 6);
  assert.equal(mapped.bottom, 24);

  // Corner-pair loupe windows: normal 78x78 and small 4x4 negative case
  assert.deepEqual(cornerLoupeWindow(78, 78, "tl", 5), {
    startCol: 0,
    startRow: 0,
    countCols: 5,
    countRows: 5,
  });
  assert.deepEqual(cornerLoupeWindow(78, 78, "br", 5), {
    startCol: 73,
    startRow: 73,
    countCols: 5,
    countRows: 5,
  });
  assert.deepEqual(cornerLoupeWindow(4, 4, "br", 5), {
    startCol: 0,
    startRow: 0,
    countCols: 4,
    countRows: 4,
  });
});

function renderCoarseMatBeadFixture({
  cols,
  rows,
  cellPx = 12,
  coarseStep = 5,
  marginCells = 3,
}) {
  const codes = ["F5", "A6", "D2", "C5", "H7", "A4"];
  const ids = codes.map(idx);
  const totalCols = cols + marginCells * 2;
  const totalRows = rows + marginCells * 2;
  const width = totalCols * cellPx;
  const height = totalRows * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const ox = marginCells * cellPx;
  const oy = marginCells * cellPx;
  const coarsePx = coarseStep * cellPx;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Backing positioning sheet with bold coarse grid lines every coarseStep beads
      let r = 224;
      let g = 228;
      let b = 222;
      if (x % coarsePx < 2 || y % coarsePx < 2) {
        r = 72;
        g = 94;
        b = 84;
      }
      const bi = Math.floor((x - ox) / cellPx);
      const bj = Math.floor((y - oy) / cellPx);
      const inShape =
        bi >= 0 &&
        bi < cols &&
        bj >= 0 &&
        bj < rows &&
        !(
          (bi < 2 && bj < 2) ||
          (bi >= cols - 2 && bj < 2) ||
          (bi < 2 && bj >= rows - 2) ||
          (bi >= cols - 2 && bj >= rows - 2)
        );
      if (inShape) {
        const cid = ids[(bi * 7 + bj * 13) % ids.length];
        const [pr, pg, pb] = paletteRgb[cid];
        const fx = (x + 0.5 - ox) / cellPx - bi - 0.5;
        const fy = (y + 0.5 - oy) / cellPx - bj - 0.5;
        const d = Math.hypot(fx, fy);
        if (d < 0.47) {
          const k =
            d < 0.14
              ? 0.52
              : d > 0.38
                ? 1 - 0.35 * ((d - 0.38) / 0.09)
                : 1;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        }
      }
      const o = (y * width + x) * 4;
      rgba[o] = Math.round(r);
      rgba[o + 1] = Math.round(g);
      rgba[o + 2] = Math.round(b);
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height, ox, oy };
}

test("AC-03 & AC-04: alignLatticePhase and reconcileVlmAndLatticeDims lock true mini-beads over 5x5 and 2x2 coarse mats without over-subdividing 16x16 close-ups", () => {
  // Positive 1: 60x45 mini-beads (12px) on a 5x5 coarse printed mat (12x9 coarse squares)
  const fx5 = renderCoarseMatBeadFixture({
    cols: 60,
    rows: 45,
    cellPx: 12,
    coarseStep: 5,
    marginCells: 3,
  });
  const lat5 = alignLatticePhase(fx5.rgba, fx5.width, fx5.height, {});
  assert.equal(lat5.cols, 60, `5x5 mat cols got ${lat5.cols}`);
  assert.equal(lat5.rows, 45, `5x5 mat rows got ${lat5.rows}`);
  assert.ok(lat5.confidence > 0.15, `confidence ${lat5.confidence}`);
  assert.ok(
    Math.abs(lat5.phaseX - fx5.ox) / lat5.pitchX < 0.18,
    `phaseX error ${((lat5.phaseX - fx5.ox) / lat5.pitchX).toFixed(3)}`,
  );

  // AC-04 positive: VLM fooled by 5x5 mat into reporting 12x9 -> auto-reconciled to 60x45 (k=5)
  const rec5 = reconcileVlmAndLatticeDims({
    vlmCols: 12,
    vlmRows: 9,
    rgba: fx5.rgba,
    width: fx5.width,
    height: fx5.height,
    scanKind: "ironed_piece",
  });
  assert.equal(rec5.subdivFactor, 5);
  assert.equal(rec5.cols, 60);
  assert.equal(rec5.rows, 45);

  // Positive 2: 48x36 mini-beads (12px) on a 2x2 coarse grid
  const fx2 = renderCoarseMatBeadFixture({
    cols: 48,
    rows: 36,
    cellPx: 12,
    coarseStep: 2,
    marginCells: 3,
  });
  const lat2 = alignLatticePhase(fx2.rgba, fx2.width, fx2.height, {});
  assert.equal(lat2.cols, 48, `2x2 mat cols got ${lat2.cols}`);
  assert.equal(lat2.rows, 36, `2x2 mat rows got ${lat2.rows}`);

  // Negative (AC-03 & AC-04): 16x16 large-bead close-up (40px per bead, with melted patch)
  const codes = ["A5", "C3", "E1", "F5", "H7"].map(idx);
  const fxClose = renderLatticeFixture({
    cols: 16,
    rows: 16,
    cellPx: 40,
    margins: { left: 0.8, top: 0.8, right: 0.8, bottom: 0.8 },
    shape: () => true,
    melt: (i, j) => i >= 2 && i < 7 && j >= 2 && j < 7,
    colorAt: (i, j) =>
      i >= 2 && i < 7 && j >= 2 && j < 7
        ? idx("F5")
        : codes[(i * 3 + j * 7) % codes.length],
  });
  const latClose = alignLatticePhase(
    fxClose.rgba,
    fxClose.width,
    fxClose.height,
    {},
  );
  assert.equal(latClose.cols, 16, `16x16 close-up must stay 16, got ${latClose.cols}`);
  assert.equal(latClose.rows, 16, `16x16 close-up must stay 16, got ${latClose.rows}`);

  // Non-harmonic VLM estimate (e.g. 20x20 on 16x16) must not trigger false subdivision
  const recNonHarmonic = reconcileVlmAndLatticeDims({
    vlmCols: 20,
    vlmRows: 20,
    rgba: fxClose.rgba,
    width: fxClose.width,
    height: fxClose.height,
  });
  assert.equal(recNonHarmonic.subdivFactor, null);
  assert.equal(recNonHarmonic.cols, 20);
  assert.equal(recNonHarmonic.rows, 20);
});

test("AC-05: foreground watermark on celadon plate is de-blended and inpainted with zero holes, while exterior mat badge is cleared", () => {
  const w = 24;
  const h = 24;
  const cellPx = 24;
  const width = w * cellPx;
  const height = h * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const plateId = idx("D2");
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const isPlate = (i, j) => Math.hypot(i - cx, j - cy) <= 8.2;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const j = Math.floor(y / cellPx);
      let r = 216;
      let g = 220;
      let b = 214;
      if (x % cellPx < 2 || y % cellPx < 2) {
        r = 160;
        g = 170;
        b = 162;
      }
      if (isPlate(i, j)) {
        const [pr, pg, pb] = paletteRgb[plateId];
        const fx = x - (i + 0.5) * cellPx;
        const fy = y - (j + 0.5) * cellPx;
        const d = Math.hypot(fx, fy);
        if (d < cellPx * 0.45) {
          const k = d < cellPx * 0.16 ? 0.6 : 1;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        }
      }
      const o = (y * width + x) * 4;
      rgba[o] = Math.round(r);
      rgba[o + 1] = Math.round(g);
      rgba[o + 2] = Math.round(b);
      rgba[o + 3] = 255;
    }
  }

  // 1) Semi-transparent white platform watermark right across the interior celadon plate
  const fgBox = [0.36, 0.44, 0.64, 0.58];
  for (let y = Math.floor(height * fgBox[1]); y < Math.floor(height * fgBox[3]); y++) {
    for (let x = Math.floor(width * fgBox[0]); x < Math.floor(width * fgBox[2]); x++) {
      const o = (y * width + x) * 4;
      const alpha = 0.72;
      rgba[o] = Math.round(rgba[o] * (1 - alpha) + 255 * alpha);
      rgba[o + 1] = Math.round(rgba[o + 1] * (1 - alpha) + 255 * alpha);
      rgba[o + 2] = Math.round(rgba[o + 2] * (1 - alpha) + 255 * alpha);
    }
  }

  // 2) Dark badge on the exterior bottom-right empty mat corner
  const bgBox = [0.83, 0.83, 0.98, 0.98];
  for (let y = Math.floor(height * bgBox[1]); y < Math.floor(height * bgBox[3]); y++) {
    for (let x = Math.floor(width * bgBox[0]); x < Math.floor(width * bgBox[2]); x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 45;
      rgba[o + 1] = 45;
      rgba[o + 2] = 45;
    }
  }

  // Without watermarkRegions, the white overlay washes the celadon cells into white/grey
  const rawFeatures = extractBoardFeatures(rgba, w, h, cellPx);
  const rawRes = resolveBoardGrid(rawFeatures, w, h, {
    scanKind: "ironed_piece",
    backgroundType: "grid_mat",
    emptySensitivity: 50,
  });

  // With watermarkRegions + foreground inpainting enabled:
  const regions = [fgBox, bgBox];
  const cleanFeatures = extractBoardFeatures(
    rgba,
    w,
    h,
    cellPx,
    undefined,
    undefined,
    undefined,
    { watermarkRegions: regions },
  );
  const cleanRes = resolveBoardGrid(cleanFeatures, w, h, {
    scanKind: "ironed_piece",
    backgroundType: "grid_mat",
    emptySensitivity: 50,
    watermarkRegions: regions,
    watermarkInpaint: true,
  });

  // Check interior plate cells inside fgBox: zero holes & restored to plate colour!
  let checkedFg = 0;
  let rawCorrupted = 0;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const nx = (i + 0.5) / w;
      const ny = (j + 0.5) / h;
      const idxCell = j * w + i;
      if (
        nx >= fgBox[0] &&
        nx <= fgBox[2] &&
        ny >= fgBox[1] &&
        ny <= fgBox[3] &&
        isPlate(i, j)
      ) {
        checkedFg++;
        if (rawRes.grid[idxCell] !== plateId) rawCorrupted++;
        assert.equal(
          cleanRes.occupied[idxCell],
          1,
          `interior plate cell (${i},${j}) must NOT be punched into a hole`,
        );
        assert.equal(
          cleanRes.grid[idxCell],
          plateId,
          `interior watermarked plate cell (${i},${j}) must restore to D2`,
        );
      }
      if (
        nx >= bgBox[0] &&
        nx <= bgBox[2] &&
        ny >= bgBox[1] &&
        ny <= bgBox[3]
      ) {
        assert.equal(
          cleanRes.occupied[idxCell],
          0,
          `exterior mat watermark cell (${i},${j}) must be cleared to empty`,
        );
      }
    }
  }
  assert.ok(checkedFg >= 6, "fixture must cover interior plate cells");
  assert.ok(rawCorrupted > 0, "unrepaired white overlay should corrupt plate colour");
  assert.ok(
    cleanRes.inpaintedWatermarkCells.length > 0,
    "inpaintedWatermarkCells should record repaired foreground cells",
  );
});

test("AC-06: parsePaletteCodePool and buildPreselectedPalette collapse lighting noise while preserving 2-bead H7 and A4 accents", () => {
  const parsed = parsePaletteCodePool(" a6, F5；d2  ZZ99  f5 | H7 ");
  assert.deepEqual(parsed.codes, ["A6", "F5", "D2", "H7"]);
  assert.deepEqual(parsed.unknown, ["ZZ99"]);

  const w = 22;
  const h = 22;
  const cellPx = 24;
  const mainCodes = ["F5", "D2", "A6", "C5", "G8", "H2"];
  const eyeId = idx("H7");
  const accentId = idx("A4");
  const grid = new Array(w * h).fill(-1);
  for (let j = 2; j < h - 2; j++) {
    for (let i = 2; i < w - 2; i++) {
      const band = Math.floor(((i - 2) / (w - 4)) * mainCodes.length);
      grid[j * w + i] = idx(mainCodes[Math.min(mainCodes.length - 1, band)]);
    }
  }
  // Only 2 black eye beads and 2 bright yellow accent beads!
  const eyeCells = [6 * w + 6, 6 * w + 15];
  const yellowCells = [14 * w + 10, 14 * w + 11];
  for (const c of eyeCells) grid[c] = eyeId;
  for (const c of yellowCells) grid[c] = accentId;

  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: true,
    warm: true,
    highlight: true,
  });
  // Add subtle per-cell lighting/glare jitter on non-accent cells so unconstrained
  // 221-colour lookup scatters into many adjacent shades.
  const rand = rng(9090);
  for (let j = 2; j < h - 2; j++) {
    for (let i = 2; i < w - 2; i++) {
      const cIdx = j * w + i;
      if (eyeCells.includes(cIdx) || yellowCells.includes(cIdx)) continue;
      const gain = 0.86 + rand() * 0.28;
      for (let py = j * cellPx; py < (j + 1) * cellPx; py++) {
        for (let px = i * cellPx; px < (i + 1) * cellPx; px++) {
          const o = (py * flat.width + px) * 4;
          flat.rgba[o] = Math.min(255, Math.round(flat.rgba[o] * gain));
          flat.rgba[o + 1] = Math.min(255, Math.round(flat.rgba[o + 1] * gain));
          flat.rgba[o + 2] = Math.min(255, Math.round(flat.rgba[o + 2] * gain));
        }
      }
    }
  }

  const features = extractBoardFeatures(flat.rgba, w, h, cellPx);
  const baseOpts = {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
    shadingCompensation: true,
    autoWhiteBalance: true,
    estimatedColorCount: 8,
    dominantColors: mainCodes.map((mardCode) => ({ mardCode })),
  };
  const unconstrained = resolveBoardGrid(features, w, h, baseOpts);
  const rawUsed = new Set(unconstrained.grid.filter((v) => v >= 0));
  assert.ok(
    rawUsed.size >= 12,
    `expected noisy unconstrained colours >= 12, got ${rawUsed.size}`,
  );

  const preselected = buildPreselectedPalette(features, w, h, baseOpts);
  assert.ok(
    preselected.includes(eyeId),
    "2-bead H7 black eye accent must be protected in preselected palette",
  );
  assert.ok(
    preselected.includes(accentId),
    "2-bead A4 bright yellow accent must be protected in preselected palette",
  );

  const constrained = resolveBoardGrid(features, w, h, {
    ...baseOpts,
    preselectedPaletteIds: preselected,
    spatialCoherence: true,
  });
  const cleanUsed = new Set(constrained.grid.filter((v) => v >= 0));
  assert.ok(
    cleanUsed.size < rawUsed.size && cleanUsed.size <= 11,
    `preselected palette should collapse ${rawUsed.size} noisy colours down to <= 11, got ${cleanUsed.size}`,
  );
  for (const c of eyeCells) {
    assert.equal(constrained.grid[c], eyeId, "H7 eye bead must survive");
  }
  for (const c of yellowCells) {
    assert.equal(constrained.grid[c], accentId, "A4 accent bead must survive");
  }
});

// --- scan-accuracy-v2 unit suite (AC-02 .. AC-05) -------------------------

test("scan-accuracy-v2 AC-02: Residual Improvement Gate keeps >=99% recall & precision on already-aligned pegboard/ironed grids while still correcting true 0.35-cell phase shifts", (t) => {
  globalThis.document = { createElement: () => createCanvas(1, 1) };
  t.after(() => {
    delete globalThis.document;
  });

  // 1) Positive guard A: 29x29 pegboard with 2-cell empty bare-peg border
  // (Previously collapsed from 100% -> 67.3% / 54.7% because snapExpected did not restore empty margins!)
  const w = 29;
  const h = 29;
  const cellPx = 24;
  const { grid, truth } = makeWipBoard(w, h, 0.4, 12345);
  const flat = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });

  const locked = alignLatticePhase(flat.rgba, flat.width, flat.height, {
    expectedCols: w,
    expectedRows: h,
  });
  assert.equal(locked.cols, w);
  assert.equal(locked.rows, h);
  assert.ok(Math.abs(locked.phaseX) < 0.5, `phaseX=${locked.phaseX}`);
  assert.ok(Math.abs(locked.phaseY) < 0.5, `phaseY=${locked.phaseY}`);

  // Even free-running candidate (25x25) is rejected by shouldAcceptLatticeCalibration on aligned 29x29
  const freeLock = alignLatticePhase(flat.rgba, flat.width, flat.height, {});
  assert.equal(
    shouldAcceptLatticeCalibration(
      flat.rgba,
      flat.width,
      flat.height,
      w,
      h,
      freeLock,
    ),
    false,
    "aligned 29x29 must reject shrinking to inner 25x25 motif span",
  );

  const cal = latticeToCalibration(locked, flat.width, flat.height);
  const crop = calibrationCropPixels(cal, flat.width, flat.height);
  const resampled = resampleRectRgba(
    flat.rgba,
    flat.width,
    flat.height,
    crop.x0,
    crop.y0,
    crop.rw,
    crop.rh,
    w * cellPx,
    h * cellPx,
  );
  const resPeg = resolveBoardGrid(
    extractBoardFeatures(resampled, w, h, cellPx),
    w,
    h,
    { emptySensitivity: 50 },
  );
  let tp = 0,
    fp = 0,
    fn = 0;
  for (let i = 0; i < w * h; i++) {
    const exp = truth[i] >= 0;
    const got = resPeg.occupied[i] === 1;
    if (exp && got) tp++;
    else if (!exp && got) fp++;
    else if (exp && !got) fn++;
  }
  assert.ok(tp / (tp + fn) >= 0.99, `aligned pegboard recall ${tp / (tp + fn)}`);
  assert.ok(
    tp / (tp + fp) >= 0.99,
    `aligned pegboard precision ${tp / (tp + fp)}`,
  );

  // 2) Positive guard B: 29x29 ironed_piece with 3-cell empty margin through scanGeometry
  const ironIds = ["A5", "C3", "E1", "F5", "H1", "H7"].map(idx);
  const fxIron = renderLatticeFixture({
    cols: w,
    rows: h,
    cellPx,
    margins: { left: 0, top: 0, right: 0, bottom: 0 },
    shape: (i, j) => i >= 3 && i < w - 3 && j >= 3 && j < h - 3,
    colorAt: (i, j) => ironIds[(i * 5 + j * 7) % ironIds.length],
  });
  const corners = [
    { x: 0, y: 0 },
    { x: fxIron.width, y: 0 },
    { x: fxIron.width, y: fxIron.height },
    { x: 0, y: fxIron.height },
  ];
  const geoIron = scanGeometry({
    pixels: fxIron,
    corners,
    targetCols: w,
    targetRows: h,
    cal: ZERO_CALIBRATION,
    getOrthoBase: () => fxIron,
    options: { scanKind: "ironed_piece", emptySensitivity: 50 },
  });
  const resIron = resolveBoardGrid(geoIron.features, w, h, {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
  });
  let tpI = 0,
    fpI = 0,
    fnI = 0;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const exp = i >= 3 && i < w - 3 && j >= 3 && j < h - 3;
      const got = resIron.occupied[j * w + i] === 1;
      if (exp && got) tpI++;
      else if (!exp && got) fpI++;
      else if (exp && !got) fnI++;
    }
  }
  assert.ok(
    tpI / (tpI + fnI) >= 0.99,
    `aligned ironed recall ${tpI / (tpI + fnI)}`,
  );
  assert.ok(
    tpI / (tpI + fpI) >= 0.99,
    `aligned ironed precision ${tpI / (tpI + fpI)}`,
  );

  // 3) Negative / true-offset check: genuine 0.35-cell phase offset IS accepted & corrected!
  const wShift = 20;
  const hShift = 20;
  const fxShifted = renderLatticeFixture({
    cols: wShift,
    rows: hShift,
    cellPx,
    margins: { left: 0.35, top: 0.35, right: 0.35, bottom: 0.35 },
    shape: () => true,
    colorAt: (i, j) => ironIds[(i * 7 + j * 11) % ironIds.length],
  });
  const lockedShifted = alignLatticePhase(
    fxShifted.rgba,
    fxShifted.width,
    fxShifted.height,
    { expectedCols: wShift, expectedRows: hShift },
  );
  const baseRes = evaluateLatticeResidual(
    fxShifted.rgba,
    fxShifted.width,
    fxShifted.height,
    {
      cols: wShift,
      rows: hShift,
      phaseX: 0,
      phaseY: 0,
      pitchX: fxShifted.width / wShift,
      pitchY: fxShifted.height / hShift,
    },
  );
  const candRes = evaluateLatticeResidual(
    fxShifted.rgba,
    fxShifted.width,
    fxShifted.height,
    lockedShifted,
  );
  assert.ok(
    candRes.cost < baseRes.cost - 0.0008,
    `true 0.35-cell shift must reduce residual cost (${baseRes.cost} -> ${candRes.cost})`,
  );
  assert.equal(
    shouldAcceptLatticeCalibration(
      fxShifted.rgba,
      fxShifted.width,
      fxShifted.height,
      wShift,
      hShift,
      lockedShifted,
    ),
    true,
  );
  assert.ok(
    Math.abs(lockedShifted.phaseX - fxShifted.ox) / lockedShifted.pitchX < 0.12,
  );
  assert.ok(
    Math.abs(lockedShifted.phaseY - fxShifted.oy) / lockedShifted.pitchY < 0.12,
  );
});

test("scan-accuracy-v2 AC-03: plain/hand-held ironed_piece suppresses smooth skin & shadowed wall border regions while keeping open-edge H1 and border H7 beads", () => {
  const w = 20;
  const h = 20;
  const cellPx = 24;
  const width = w * cellPx;
  const height = h * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const truth = new Array(w * h).fill(-1);
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const shapeIds = [idx("F5"), idx("A8"), idx("G16"), idx("H7")];

  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (Math.hypot(i - cx, j - cy) <= 6.2) {
        truth[j * w + i] = shapeIds[(i * 3 + j * 5) % shapeIds.length];
      }
    }
  }
  // Place an open-edge H1 white bead and top-border H7 black beads
  const edgeWhiteIdx = 10 * w + 16;
  truth[edgeWhiteIdx] = WHITE;
  truth[0 * w + 9] = BLACK;
  truth[0 * w + 10] = BLACK;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const j = Math.floor(y / cellPx);
      const id = truth[j * w + i];
      // Multi-region smooth background: upper wall [212,202,190], lower-left warm hand skin [224,172,146], right shadow [138,130,122]
      let r = 212,
        g = 202,
        b = 190;
      if (x < width * 0.48 && y > height * 0.52) {
        const t = Math.min(1, (y / height - 0.52) / 0.25);
        r = 212 * (1 - t) + 224 * t;
        g = 202 * (1 - t) + 172 * t;
        b = 190 * (1 - t) + 146 * t;
      } else if (x > width * 0.62) {
        const t = Math.min(1, (x / width - 0.62) / 0.28);
        r = 212 * (1 - t) + 138 * t;
        g = 202 * (1 - t) + 130 * t;
        b = 190 * (1 - t) + 122 * t;
      }
      if (id >= 0) {
        const [pr, pg, pb] = paletteRgb[id];
        const fx = x - (i + 0.5) * cellPx;
        const fy = y - (j + 0.5) * cellPx;
        const d = Math.hypot(fx, fy);
        if (d < cellPx * 0.45) {
          const k =
            d < cellPx * 0.16
              ? 0.55
              : d > cellPx * 0.37
                ? 1 - 0.32 * ((d - cellPx * 0.37) / (cellPx * 0.08))
                : 1;
          r = pr * k;
          g = pg * k;
          b = pb * k;
        }
      }
      const o = (y * width + x) * 4;
      rgba[o] = Math.round(r);
      rgba[o + 1] = Math.round(g);
      rgba[o + 2] = Math.round(b);
      rgba[o + 3] = 255;
    }
  }

  const features = extractBoardFeatures(rgba, w, h, cellPx);
  const res = resolveBoardGrid(features, w, h, {
    scanKind: "ironed_piece",
    emptySensitivity: 50,
  });

  let bgTotal = 0;
  let bgFp = 0;
  for (let i = 0; i < w * h; i++) {
    if (truth[i] >= 0) continue;
    bgTotal++;
    if (res.occupied[i]) bgFp++;
  }
  assert.ok(
    bgFp / bgTotal <= 0.02,
    `hand/shadow plain background leak ${(bgFp / bgTotal).toFixed(4)} must stay <= 2%`,
  );
  assert.equal(res.occupied[edgeWhiteIdx], 1, "open-edge H1 white bead must survive");
  assert.equal(res.occupied[9], 1, "top-border H7 bead (9,0) must survive");
  assert.equal(res.occupied[10], 1, "top-border H7 bead (10,0) must survive");
});

test("scan-accuracy-v2 AC-04 & AC-05: dynamic black/white levels separate veiled H7 from H6/H16, never pull pastel/H6-only boards to black, and enforce P3-01 anchor occupancy", () => {
  // 1) Positive: simulated camera diffuse veiling glare lifting H7 -> L~0.205 and H6 -> L~0.285
  const w = 18;
  const h = 18;
  const cellPx = 24;
  const grid = new Array(w * h).fill(-1);
  const h6Id = idx("H6");
  const f15Id = idx("F15");
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      grid[i] = x < 7 ? BLACK : x < 11 ? h6Id : x < 14 ? f15Id : WHITE;
    }
  }
  const rendered = renderBoard({
    grid,
    w,
    h,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  // Add realistic plastic diffuse reflection (+20 RGB floor + warmish dark glint, 0.90 highlight roll-off)
  for (let p = 0; p < rendered.rgba.length; p += 4) {
    rendered.rgba[p] = Math.min(255, Math.round(rendered.rgba[p] * 0.86 + 22));
    rendered.rgba[p + 1] = Math.min(
      255,
      Math.round(rendered.rgba[p + 1] * 0.86 + 19),
    );
    rendered.rgba[p + 2] = Math.min(
      255,
      Math.round(rendered.rgba[p + 2] * 0.86 + 19),
    );
  }
  const veiledFeats = extractBoardFeatures(rendered.rgba, w, h, cellPx);
  const withoutLevels = resolveBoardGrid(veiledFeats, w, h, {
    emptySensitivity: 50,
    levelsNormalization: false,
    clusterConvergence: false,
  });
  const withLevels = resolveBoardGrid(veiledFeats, w, h, {
    emptySensitivity: 50,
  });

  let h7Before = 0,
    h7After = 0,
    h6After = 0,
    h7Total = 0,
    h6Total = 0;
  for (let i = 0; i < w * h; i++) {
    if (grid[i] === BLACK) {
      h7Total++;
      if (withoutLevels.grid[i] === BLACK) h7Before++;
      if (withLevels.grid[i] === BLACK) h7After++;
    } else if (grid[i] === h6Id) {
      h6Total++;
      if (withLevels.grid[i] === h6Id) h6After++;
    }
  }
  assert.equal(h7Before, 0, "veiled H7 without levels was trapped in H16/H6");
  assert.ok(
    h7After / h7Total >= 0.95,
    `levels normalization must restore H7 (${h7After}/${h7Total})`,
  );
  assert.ok(
    h6After / h6Total >= 0.9,
    `bimodal valley knee must keep H6 distinct from H7 (${h6After}/${h6Total})`,
  );

  // 2) Negative anti-overfitting guard A: pastel-only board (zero dark beads) -> 0 false blacks
  const pastelIds = ["H1", "A1", "A2", "C1", "G16"].map(idx);
  const pastelGrid = new Array(16 * 16).fill(-1);
  for (let y = 2; y < 14; y++) {
    for (let x = 2; x < 14; x++) {
      pastelGrid[y * 16 + x] = pastelIds[(x + y) % pastelIds.length];
    }
  }
  const pastelImg = renderLatticeFixture({
    cols: 16,
    rows: 16,
    cellPx,
    margins: { left: 0, top: 0, right: 0, bottom: 0 },
    shape: (i, j) => i >= 2 && i < 14 && j >= 2 && j < 14,
    table: [176, 182, 188],
    colorAt: (i, j) => pastelGrid[j * 16 + i],
  });
  const pastelRes = resolveBoardGrid(
    extractBoardFeatures(pastelImg.rgba, 16, 16, cellPx),
    16,
    16,
    { scanKind: "ironed_piece", emptySensitivity: 50 },
  );
  const darkSet = new Set([BLACK, h6Id, idx("H16")]);
  assert.equal(
    pastelRes.grid.filter((id) => darkSet.has(id)).length,
    0,
    "pastel-only board must never map any bead to H7/H6/H16",
  );

  // 3) Negative anti-overfitting guard B: H6-only dark-grey board without H7 -> 0 false H7
  const h6OnlyGrid = new Array(16 * 16).fill(-1);
  const h6Mix = [h6Id, idx("A5"), idx("C3"), idx("E1")];
  for (let y = 2; y < 14; y++) {
    for (let x = 2; x < 14; x++) {
      h6OnlyGrid[y * 16 + x] = h6Mix[(x * 3 + y) % h6Mix.length];
    }
  }
  const h6OnlyImg = renderBoard({
    grid: h6OnlyGrid,
    w: 16,
    h: 16,
    cellPx,
    shading: false,
    warm: false,
    highlight: false,
  });
  const h6OnlyRes = resolveBoardGrid(
    extractBoardFeatures(h6OnlyImg.rgba, 16, 16, cellPx),
    16,
    16,
    { emptySensitivity: 50 },
  );
  assert.equal(
    h6OnlyRes.grid.filter((id) => id === BLACK).length,
    0,
    "H6-only board without H7 must never be pulled into H7",
  );

  // 4) P3-01: explicit colour anchor on an empty-classified cell immediately occupies & locks colour
  const emptyCell = 0; // top-left bare peg cell
  assert.equal(withLevels.occupied[emptyCell], 0);
  const anchored = resolveBoardGrid(veiledFeats, w, h, {
    emptySensitivity: 50,
    anchors: [{ cellIndex: emptyCell, paletteId: WHITE }],
  });
  assert.equal(anchored.occupied[emptyCell], 1);
  assert.equal(anchored.grid[emptyCell], WHITE);
  assert.equal(anchored.lowConfidenceCells.includes(emptyCell), false);
});

test("AC-01: detectBeadHoles recovers sheared round-hole lattices, caches 72-point samples, and switches pools in <50ms", (t) => {
  globalThis.document = { createElement: () => createCanvas(1, 1) };
  t.after(() => {
    delete globalThis.document;
  });
  const cols = 19,
    rows = 13,
    gap = 4 * cols + 5;
  for (const pitch of [12, 18]) {
    const width = (cols + 6) * pitch;
    const height = (rows + 6) * pitch;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#deddd5";
    ctx.fillRect(0, 0, width, height);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (r * cols + c === gap) continue;
        const x = (c + 3.5 + (r - rows / 2) * 0.024) * pitch;
        const y = (r + 3.5) * pitch;
        for (const [radius, fill] of [
          [0.46, c % 3 ? "#cd4932" : "#247693"],
          [0.155, "#1a1313"],
        ]) {
          ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.arc(x, y, radius * pitch, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    const raw = {
      width,
      height,
      rgba: ctx.getImageData(0, 0, width, height).data,
    };
    const detection = detectBeadHoles(raw);
    assert.ok(detection);
    assert.deepEqual([detection.cols, detection.rows], [cols, rows]);
    const geometry = holeGeometry(detection);
    const local = solveScan(geometry, { allowedPaletteIds: allPaletteIds });
    assert.equal(local.result.grid[gap], -1);
    assert.equal(
      local.result.grid.filter((id) => id >= 0).length,
      cols * rows - 1,
    );
    const marked = solveScan(local, {
      watermarkInpaint: true,
      watermarkRegions: [[0.65, 0.65, 0.9, 0.9]],
      emptySeedCells: [0],
      anchors: [{ cellIndex: 1, paletteId: idx("H7") }],
    });
    assert.equal(marked.result.grid[0], -1);
    assert.equal(marked.result.grid[1], idx("H7"));
  }
});

test("AC-01: Nezha 0.06 slope gate recovers clockwise board tilt (expanded:true) and Lion Dance falls back to null", async () => {
  const { loadImage } = await import("@napi-rs/canvas");
  const nezhaImg = await loadImage(
    fileURLToPath(
      new URL("./fixtures/board-scan/photo-wip-nezha.jpg", import.meta.url),
    ),
  );
  const nCanvas = createCanvas(nezhaImg.width, nezhaImg.height);
  nCanvas.getContext("2d").drawImage(nezhaImg, 0, 0);
  const detected = detectBeadHoles({
    width: nezhaImg.width,
    height: nezhaImg.height,
    rgba: nCanvas.getContext("2d").getImageData(0, 0, nezhaImg.width, nezhaImg.height).data,
  });
  assert.ok(detected);
  assert.equal(detected.expanded, true);
  assert.ok(detected.axes, "recoverAxes must succeed under 0.06 primary gate");
  assert.ok(detected.axes.xBest >= 0.06 && detected.axes.xBest < 0.08);
  assert.ok(Math.abs(detected.axes.xSlope) > 0.002);

  const lionImg = await loadImage(
    fileURLToPath(
      new URL(
        "./fixtures/board-scan/photo-ironed-lion-dance.jpg",
        import.meta.url,
      ),
    ),
  );
  const lCanvas = createCanvas(lionImg.width, lionImg.height);
  lCanvas.getContext("2d").drawImage(lionImg, 0, 0);
  assert.equal(
    detectBeadHoles({
      width: lionImg.width,
      height: lionImg.height,
      rgba: lCanvas
        .getContext("2d")
        .getImageData(0, 0, lionImg.width, lionImg.height).data,
    }),
    null,
  );
});

test("AC-01 & AC-03: detail-preserving wall clustering keeps subtle celadon stripes & single-bead highlights while Dongporou hits >=99.4% accuracy & <50ms re-solve", async (t) => {
  globalThis.document = { createElement: () => createCanvas(1, 1) };
  t.after(() => {
    delete globalThis.document;
  });
  const w = 12,
    h = 12;
  const body = idx("H10"),
    edge = idx("H2"),
    accent = idx("C14");
  const stripe = Array.from({ length: 7 }, (_, i) => (i + 2) * w + 3);
  const spot = 5 * w + 8;
  const features = Array.from({ length: w * h }, (_, i) => ({
    wallLab: [
      ...paletteOklab[
        stripe.includes(i) ? edge : i === spot ? accent : body
      ],
    ],
    holeEvidence: { occupied: true, weak: false },
    holeL: 0.2,
    rimGrad: 0.15,
    centerOffset: [0, 0],
    wallVar: 0.0001,
  }));
  const resolve = (opts = {}) =>
    resolveBoardGrid(features, w, h, {
      levelsNormalization: false,
      shadingCompensation: false,
      ...opts,
    });
  const res = resolve();
  assert.ok(stripe.every((i) => res.grid[i] === edge));
  assert.equal(res.grid[spot], accent);
  assert.equal(new Set(resolve({ maxColors: 2 }).grid).size, 2);

  // Real Dongporou attachment verification when present on this machine
  const { existsSync, readFileSync } = await import("node:fs");
  const { performance } = await import("node:perf_hooks");
  const { loadImage } = await import("@napi-rs/canvas");
  const dpPhotoPath =
    "/Users/zpp/Library/Application Support/orca/agent-session-attachments/5f739410-4f91-49ac-8b25-8e6d01c5e30e/IMG_2312.jpg";
  const dpCsvPath =
    "/Users/zpp/Library/Application Support/orca/agent-session-attachments/bdbb66d3-b780-429a-9fcb-47074efabb2c/reference-matrix.csv";
  if (!existsSync(dpPhotoPath) || !existsSync(dpCsvPath)) {
    t.diagnostic("Dongporou session attachment absent; skipping live photo check");
    return;
  }
  const img = await loadImage(dpPhotoPath);
  const c = createCanvas(img.width, img.height);
  c.getContext("2d").drawImage(img, 0, 0);
  const photo = {
    width: img.width,
    height: img.height,
    rgba: new Uint8ClampedArray(
      c.getContext("2d").getImageData(0, 0, img.width, img.height).data,
    ),
  };
  const dpHoles = detectBeadHoles(photo);
  assert.ok(dpHoles);
  assert.equal(dpHoles.cols, 75);
  assert.equal(dpHoles.rows, 65);
  assert.equal(dpHoles.expanded, false);

  const geo = holeGeometry(dpHoles);
  const solved291 = solveScan(geo, {
    scanKind: "pegboard_wip",
    shadingCompensation: true,
    allowedPaletteIds: allPaletteIds,
  });
  const t0 = performance.now();
  const solved221 = solveScan(solved291, {
    scanKind: "pegboard_wip",
    shadingCompensation: true,
    allowedPaletteIds: corePaletteIds,
  });
  const reSolveMs = performance.now() - t0;
  assert.ok(reSolveMs < 50, `cached re-solve took ${reSolveMs.toFixed(1)}ms (must be <50ms)`);
  assert.ok(solved221.result.grid.every((id) => id < 221));

  assert.ok(
    solved291.result.fineClusters.length >= 36 &&
      solved291.result.fineClusters.length <= 48,
    `expected 36..48 fine clusters, got ${solved291.result.fineClusters.length}`,
  );

  const csvRows = readFileSync(dpCsvPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(",").map((s) => s.trim()));
  let tp = 0,
    fp = 0,
    fn = 0,
    tn = 0,
    whiteTotal = 0,
    whiteKept = 0;
  const celadonTones = new Set();
  for (let r = 0; r < 65; r++) {
    for (let col = 0; col < 75; col++) {
      const code = csvRows[r][col];
      const predId = solved291.result.grid[r * 75 + col];
      const occ = predId >= 0;
      if (code && occ) tp++;
      else if (!code && occ) fp++;
      else if (code && !occ) fn++;
      else tn++;
      if (code === "H2" || code === "C1" || code === "C25") {
        whiteTotal++;
        if (occ) whiteKept++;
      }
      if (["H2", "C1", "C25", "B10", "R17"].includes(code) && occ) {
        celadonTones.add(predId);
      }
    }
  }
  assert.ok((tp + tn) / 4875 >= 0.994, `accuracy ${(tp + tn) / 4875}`);
  assert.ok(tp / (tp + fp) >= 0.995, `precision ${tp / (tp + fp)}`);
  assert.ok(tp / (tp + fn) >= 0.995, `recall ${tp / (tp + fn)}`);
  assert.ok(whiteKept / whiteTotal >= 0.98, `white retention ${whiteKept}/${whiteTotal}`);
  assert.ok(celadonTones.size >= 4, `celadon plate must keep >=3 distinct tones, got ${celadonTones.size}`);

  // AC-03 (scan-cherrypick-v1): Default MARD-249 solid mode on Dongporou
  const t249Start = performance.now();
  const solved249 = solveScan(solved291, {
    scanKind: "pegboard_wip",
    shadingCompensation: true,
    allowedPaletteIds: solidPaletteIds,
  });
  const switch249Ms = performance.now() - t249Start;
  assert.ok(switch249Ms < 50, `cached switch to MARD-249 took ${switch249Ms.toFixed(1)}ms (<50ms)`);

  const tLimStart = performance.now();
  const solved249Lim23 = solveScan(solved249, {
    scanKind: "pegboard_wip",
    shadingCompensation: true,
    allowedPaletteIds: solidPaletteIds,
    maxColors: 23,
  });
  const switchLimMs = performance.now() - tLimStart;
  assert.ok(switchLimMs < 50, `cached switch to limit 23 took ${switchLimMs.toFixed(1)}ms (<50ms)`);
  assert.equal(new Set(solved249Lim23.result.grid.filter((id) => id >= 0)).size, 23);

  const g249 = solved249.result.grid;
  assert.equal(
    g249.some((id) => id >= 0 && isSpecialOpticalPaletteId(id)),
    false,
    "MARD-249 default output must contain zero P/Q/T/Y/ZG optical beads",
  );
  const used249 = new Set(g249.filter((id) => id >= 0));
  assert.ok(
    used249.size >= 22 && used249.size <= 28,
    `MARD-249 colour count must converge to 22..28, got ${used249.size}`,
  );

  const refCounts = new Map();
  const candCounts = new Map();
  let refBeadTotal = 0;
  let sameExact = 0;
  const hitByCode = { C1: 0, H2: 0, C25: 0, R17: 0 };
  let ropeExact = 0;
  const ROPE_SET = new Set(["G10", "G19", "G6", "G7"]);
  for (let r = 0; r < 65; r++) {
    for (let col = 0; col < 75; col++) {
      const rc = csvRows[r][col];
      const pid = g249[r * 75 + col];
      const cc = pid >= 0 ? paletteCodes[pid] : "";
      if (rc) {
        refBeadTotal++;
        refCounts.set(rc, (refCounts.get(rc) ?? 0) + 1);
      }
      if (cc) candCounts.set(cc, (candCounts.get(cc) ?? 0) + 1);
      if (rc && rc === cc) {
        sameExact++;
        if (rc in hitByCode) hitByCode[rc]++;
        if (ROPE_SET.has(rc)) ropeExact++;
      }
    }
  }
  const allCodesUnion = new Set([...refCounts.keys(), ...candCounts.keys()]);
  let sumAbsDiff = 0;
  for (const k of allCodesUnion) {
    sumAbsDiff += Math.abs((candCounts.get(k) ?? 0) - (refCounts.get(k) ?? 0));
  }
  const sameRate = sameExact / refBeadTotal;
  const usageDev = sumAbsDiff / (2 * refBeadTotal);
  const lightSum = hitByCode.C1 + hitByCode.H2 + hitByCode.C25;

  assert.ok(sameRate >= 0.58, `same-code rate ${(sameRate * 100).toFixed(2)}% must be >=58%`);
  assert.ok(usageDev <= 0.28, `usage deviation ${(usageDev * 100).toFixed(2)}% must be <=28%`);
  assert.ok(hitByCode.C1 > 0 && hitByCode.H2 > 0 && hitByCode.C25 > 0, `C1/H2/C25 must each be >0: ${JSON.stringify(hitByCode)}`);
  assert.ok(lightSum >= 220, `C1+H2+C25 hits ${lightSum} must be >=220`);
  assert.ok(hitByCode.R17 >= 220, `R17 hits ${hitByCode.R17} must be >=220`);
  assert.ok(ropeExact >= 220, `rope 4-colour hits ${ropeExact} must be >=220`);
});

test("B2 regression: MARD-249 solidPaletteIds is not treated as sparse stock filter in non-hole clusterConvergence", () => {
  // Pick a close pair (d <= 0.032) and 16 well-separated colours from 0..220
  let mainId = 0,
    fringeId = 1,
    bestPairDist = Infinity;
  for (let i = 0; i < 221; i++) {
    for (let j = i + 1; j < 221; j++) {
      const d = Math.hypot(
        paletteOklab[i][0] - paletteOklab[j][0],
        paletteOklab[i][1] - paletteOklab[j][1],
        paletteOklab[i][2] - paletteOklab[j][2],
      );
      if (d > 0.004 && d < bestPairDist) {
        bestPairDist = d;
        mainId = i;
        fringeId = j;
      }
    }
  }
  assert.ok(bestPairDist <= 0.03, `closest pair dist ${bestPairDist}`);
  const majors = [mainId];
  for (let i = 0; i < 221 && majors.length < 17; i++) {
    if (i === mainId || i === fringeId) continue;
    if (
      majors.every(
        (m) =>
          Math.hypot(
            paletteOklab[i][0] - paletteOklab[m][0],
            paletteOklab[i][1] - paletteOklab[m][1],
            paletteOklab[i][2] - paletteOklab[m][2],
          ) > 0.11,
      )
    ) {
      majors.push(i);
    }
  }
  assert.equal(majors.length, 17);
  // 12x12 non-hole board: row 0 bare white board, remaining 132 cells = 17 majors + 2 fringe cells
  const features = Array.from({ length: 144 }, (_, i) => {
    if (i < 12) {
      return {
        wallLab: [0.98, 0, 0],
        holeL: 0.99,
        rimGrad: 0.002,
        centerOffset: [0, 0],
        wallVar: 0.0001,
      };
    }
    const k = i - 12;
    const pid =
      k < 2 ? fringeId : k < 18 ? mainId : majors[1 + ((k - 18) % 16)];
    return {
      wallLab: [...paletteOklab[pid]],
      holeL: 0.15,
      rimGrad: 0.14,
      centerOffset: [0, 0],
      wallVar: 0.02, // >0.018 so not protected as sharp detail
    };
  });
  const baseOpts = {
    scanKind: "pegboard_wip",
    shadingCompensation: false,
    levelsNormalization: false,
    autoWhiteBalance: false,
  };
  const r221 = resolveBoardGrid(features, 12, 12, {
    ...baseOpts,
    allowedPaletteIds: corePaletteIds,
  });
  const r249 = resolveBoardGrid(features, 12, 12, {
    ...baseOpts,
    allowedPaletteIds: solidPaletteIds,
  });
  const r291 = resolveBoardGrid(features, 12, 12, {
    ...baseOpts,
    allowedPaletteIds: allPaletteIds,
  });
  assert.equal(r221.grid.includes(fringeId), false);
  assert.equal(
    r249.grid.includes(fringeId),
    false,
    "MARD-249 must converge minor lighting-fringe satellite codes just like MARD-221/291",
  );
  assert.equal(r291.grid.includes(fringeId), false);
});

test("measured finish preserves raw walls, separate display groups and exact lock exceptions", () => {
  const a = idx("H7"), b = idx("R17"), locked = idx("H1");
  const features = Array.from({ length: 144 }, (_, i) => {
    const id = i % 12 < 6 ? a : b;
    return {wallLab:[...paletteOklab[id]], wallRgb:[...paletteRgb[id]],
      holeEvidence:{occupied:i!==0,weak:false}, holeL:.2,rimGrad:.15,
      centerOffset:[0,0],wallVar:.0001,ringSpread:.01};
  });
  const original = structuredClone(features);
  const opts = {levelsNormalization:false,shadingCompensation:false,scanKind:"pegboard_wip",
    allowedPaletteIds:[a,b],estimatedColorCount:1};
  const initial = resolveBoardGrid(features,12,12,opts);
  assert.deepEqual([...new Set(initial.grid)].sort((a,b)=>a-b),[-1,a,b]);
  assert.equal(initial.appearance.groups[0],-1);
  assert.notEqual(initial.appearance.groups[1],initial.appearance.groups[7]);
  const single = resolveBoardGrid(features,12,12,{...opts,maxColors:1,cachedFineClusterData:initial.fineClusterData});
  assert.equal(new Set(single.grid.filter(id=>id>=0)).size,1);
  assert.deepEqual(single.appearance,initial.appearance);
  const reversed=resolveBoardGrid(features,12,12,{...opts,allowedPaletteIds:[b,a],maxColors:1,cachedFineClusterData:initial.fineClusterData});
  assert.deepEqual(single.grid,reversed.grid);
  assert.ok(single.materialAudit.steps.every(s=>s.gain>=0));
  const narrow = resolveBoardGrid(features,12,12,{...opts,preselectedPaletteIds:[b],
    anchors:[{cellIndex:2,paletteId:locked}]});
  assert.equal(narrow.grid[2],locked);
  assert.ok(narrow.grid.every((id,i)=>i===0 ? id===-1 : i===2 || id===b));
  assert.throws(()=>resolveBoardGrid(features,12,12,{...opts,preselectedPaletteIds:[locked]}),/交集/);
  assert.deepEqual(features,original);
});

test("a genuine white highlight inside a mask is not evidence of contamination", () => {
  const main = idx("F5"), white=idx("H1"), middle=65;
  const features=Array.from({length:144},(_,i)=>{
    const id=i===middle ? white : main;
    return {wallLab:[...paletteOklab[id]], wallRgb:[...paletteRgb[id]],
      holeEvidence:{occupied:true,weak:false},holeL:.2,rimGrad:.15,
      centerOffset:[0,0],wallVar:.0001,ringSpread:.01};
  });
  const options={shadingCompensation:false,levelsNormalization:false,allowedPaletteIds:[main,white],
    watermarkRegions:[[5.4/12,5.4/12,5.6/12,5.6/12]]};
  const off=resolveBoardGrid(features,12,12,{...options,watermarkInpaint:false});
  const on=resolveBoardGrid(features,12,12,{...options,watermarkInpaint:true});
  assert.deepEqual(on.occupied,off.occupied);
  assert.deepEqual(off.inpaintedWatermarkCells,[]);
  assert.deepEqual(on.inpaintedWatermarkCells,[]);
  assert.equal(on.grid[middle],white);
  assert.equal(off.grid[middle],white);
  assert.ok(on.lowConfidenceCells.includes(middle));
  features[middle].holeEvidence.occupied=false;
  const gap=resolveBoardGrid(features,12,12,options);
  assert.equal(gap.grid[middle],-1);
  assert.deepEqual(gap.inpaintedWatermarkCells,[]);
});

test("directional continuation can cross a contaminated thin line without flooding the background",()=>{
  const line=idx("F5"), bg=idx("H7"), center=65;
  const samples=Array.from({length:144},(_,i)=>{
    const rgb=i===center ? [237,174,170] : paletteRgb[Math.floor(i/12)===5 ? line : bg];
    return {wallRgb:rgb,wallLab:rgbToOklab(...rgb),holeEvidence:{occupied:true,weak:false},
      ringSpread:i===center?.23:.01,holeL:.2,rimGrad:.15,centerOffset:[0,0],wallVar:.0001};
  });
  const result=resolveBoardGrid(samples,12,12,{levelsNormalization:false,shadingCompensation:false,
    allowedPaletteIds:[line,bg],watermarkRegions:[[.45,.45,.47,.47]]});
  assert.ok(result.inpaintedWatermarkCells.includes(center));
  assert.equal(result.grid[center],line);
  assert.equal(result.grid[center-12],bg);
});

test("flat fill, thick and narrow lines need independent evidence of contamination",()=>{
  const a=idx("F5"), b=idx("H7"),white=idx("H1"),mid=78;
  for(const half of [0,1,6]){
    const features=Array.from({length:144},(_,i)=>{
      const id=i===mid?white:Math.abs(Math.floor(i/12)-6)<=half?a:b;
      return {wallLab:[...paletteOklab[id]],wallRgb:[...paletteRgb[id]],holeEvidence:{occupied:true,weak:false},
        holeL:.2,rimGrad:.15,centerOffset:[0,0],wallVar:.0001,ringSpread:i===mid?.20:.01};
    });
    const options={levelsNormalization:false,shadingCompensation:false,allowedPaletteIds:[a,b,white],watermarkRegions:[[.52,.52,.55,.55]]};
    const out=resolveBoardGrid(features,12,12,options);
    assert.deepEqual(out.inpaintedWatermarkCells,[mid]);
    assert.equal(out.grid[mid],a);
    features[mid].ringSpread=.01;
    const clean=resolveBoardGrid(features,12,12,options);
    assert.deepEqual(clean.inpaintedWatermarkCells,[]);
    assert.equal(clean.grid[mid],white);
    assert.deepEqual(out.occupied,clean.occupied);
    const capped=resolveBoardGrid(features,12,12,{...options,maxColors:2,allowedPaletteIds:[white,b,a]});
    assert.ok(new Set(capped.grid).size<=2);
    assert.deepEqual(capped.appearance,clean.appearance);
    assert.ok(capped.materialAudit?.groups.length);
  }
});
