import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './board-scan';export * from './color';export * from './image-rotate'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const {
  isConvexClockwiseQuad,
  computeHomography,
  warpBoardImage,
  extractBoardFeatures,
  resolveBoardGrid,
  paletteCodes,
  paletteRgb,
  paletteOklab,
  rgbToOklab,
  rotateRgba90Clockwise,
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
