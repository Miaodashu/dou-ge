// Regression tests over the real photographs in tests/fixtures/board-scan.
//
// The synthetic suite in board-scan.test.mjs proves the maths. This file proves
// the pipeline survives actual camera output, which is where the synthetic cases
// were structurally unable to help: they always hand the scanner a perfect quad,
// so nothing exercised the quad-finding or the pitch-finding paths.
//
// Scope note: board-corner detection is asserted. Lattice pitch detection is only
// asserted when the caller supplies the bead counts, because the free-running
// pitch estimate is still experimental (see the STATUS note in board-scan.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage, ImageData } from "@napi-rs/canvas";

const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './board-scan';export * from './color'",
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
  detectBoardLattice,
  paletteRgb,
  paletteOklab,
  rgbToOklab,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const FIXTURES = new URL("./fixtures/board-scan/", import.meta.url);

async function readFixture(name) {
  const img = await loadImage(fileURLToPath(new URL(name, FIXTURES)));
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

// The bead boards in these photos are the largest bright, low-chroma surface.
// This helper only locates the board; it is deliberately written independently of
// the production code so a bug in one does not hide a bug in the other.
function findBoardQuad(img) {
  const { rgba, width, height } = img;
  const n = width * height;
  const lums = new Float32Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    lums[i] =
      (rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114) / 255;
  }
  const sorted = Float32Array.from(lums).sort();
  const median = sorted[Math.floor(n / 2)];
  const bins = new Float64Array(64);
  for (let i = 0; i < n; i++) {
    bins[Math.min(63, Math.max(0, Math.floor(lums[i] * 64)))]++;
  }
  let bin = -1;
  let best = -1;
  for (let b = 0; b < 64; b++) {
    if ((b + 0.5) / 64 < Math.max(0.35, median)) continue;
    if (bins[b] > best) {
      best = bins[b];
      bin = b;
    }
  }
  const ref = (bin + 0.5) / 64;
  const a = [];
  const b2 = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(lums[y * width + x] - ref) > 0.06) continue;
      a.push({ v: x + y, x, y });
      b2.push({ v: x - y, x, y });
    }
  }
  a.sort((p, q) => p.v - q.v);
  b2.sort((p, q) => p.v - q.v);
  const pick = (arr, f) => arr[Math.round(f * (arr.length - 1))];
  const tl = pick(a, 0.002);
  const br = pick(a, 0.998);
  const tr = pick(b2, 0.998);
  const bl = pick(b2, 0.002);
  return [
    { x: tl.x, y: tl.y },
    { x: tr.x, y: tr.y },
    { x: br.x, y: br.y },
    { x: bl.x, y: bl.y },
  ];
}

test("detectBoardLattice finds a plausible board quad on real photos", async () => {
  // Only flat-lay photos of a board are asserted here. The ironed-piece photo is
  // specifically NOT included: the piece is held in a hand that covers part of the
  // board, so the surface mask is fragmented and the detected quad comes out with
  // an aspect of 0.36 against a true 0.84. That is a real limitation of corner
  // detection on a hand-held object, and it is exactly the case the interactive UI
  // is meant to handle -- the user drags the four corners. Recording it here keeps
  // the limitation visible instead of papering over it with a loose bound.
  const cases = [
    { file: "photo-wip-nezha.jpg", minAspect: 0.55, maxAspect: 0.95 },
    { file: "photo-render-opera-a.jpg", minAspect: 0.45, maxAspect: 1.0 },
    { file: "photo-render-opera-b.jpg", minAspect: 0.45, maxAspect: 1.0 },
  ];
  for (const cs of cases) {
    const img = await readFixture(cs.file);
    const lat = detectBoardLattice(img.rgba, img.width, img.height, {});
    assert.ok(lat.quad, `${cs.file}: no quad detected`);
    assert.ok(
      isConvexClockwiseQuad(lat.quad),
      `${cs.file}: quad is not convex clockwise`,
    );
    const top = Math.hypot(
      lat.quad[1].x - lat.quad[0].x,
      lat.quad[1].y - lat.quad[0].y,
    );
    const left = Math.hypot(
      lat.quad[3].x - lat.quad[0].x,
      lat.quad[3].y - lat.quad[0].y,
    );
    const aspect = top / Math.max(1, left);
    assert.ok(
      aspect >= cs.minAspect && aspect <= cs.maxAspect,
      `${cs.file}: board aspect ${aspect.toFixed(3)} outside [${cs.minAspect}, ${cs.maxAspect}]`,
    );
    // The quad must cover most of the frame on a top-down board photo, otherwise
    // it latched onto a small bright patch.
    const area =
      Math.abs(
        lat.quad[0].x * lat.quad[1].y -
          lat.quad[1].x * lat.quad[0].y +
          (lat.quad[1].x * lat.quad[2].y - lat.quad[2].x * lat.quad[1].y) +
          (lat.quad[2].x * lat.quad[3].y - lat.quad[3].x * lat.quad[2].y) +
          (lat.quad[3].x * lat.quad[0].y - lat.quad[0].x * lat.quad[3].y),
      ) / 2;
    const coverage = area / (img.width * img.height);
    assert.ok(
      coverage > 0.25,
      `${cs.file}: quad covers only ${(coverage * 100).toFixed(1)}% of the frame`,
    );
  }
});

test("rectifying a real photo preserves the board as a bounded image", async () => {
  const img = await readFixture("photo-wip-nezha.jpg");
  const quad = findBoardQuad(img);
  assert.ok(isConvexClockwiseQuad(quad));
  const cols = 53;
  const rows = 78;
  const H = computeHomography(cols, rows, quad);
  const warped = warpBoardImage(
    img.rgba,
    img.width,
    img.height,
    cols,
    rows,
    H,
    16,
  );

  assert.equal(warped.width, cols * 16);
  assert.equal(warped.height, rows * 16);
  // The warp must fill the buffer, not leave transparent holes.
  let opaque = 0;
  const total = warped.width * warped.height;
  for (let i = 3; i < warped.rgba.length; i += 4)
    if (warped.rgba[i] > 200) opaque++;
  assert.ok(
    opaque / total > 0.98,
    `warp left ${((1 - opaque / total) * 100).toFixed(1)}% of the buffer unfilled`,
  );
  // And it must carry real colour variety: a flat buffer means the quad pointed
  // at one uniform surface.
  const seen = new Set();
  for (let i = 0; i < warped.rgba.length; i += 4 * 97) {
    seen.add(
      `${warped.rgba[i] >> 4},${warped.rgba[i + 1] >> 4},${warped.rgba[i + 2] >> 4}`,
    );
  }
  assert.ok(
    seen.size > 12,
    `rectified board has only ${seen.size} distinct colours`,
  );
});

test("a real bead board scans into a full grid without crashing", async () => {
  const img = await readFixture("photo-wip-nezha.jpg");
  const quad = findBoardQuad(img);
  const cols = 53;
  const rows = 78;
  const H = computeHomography(cols, rows, quad);
  const cellPx = 16;
  const warped = warpBoardImage(
    img.rgba,
    img.width,
    img.height,
    cols,
    rows,
    H,
    cellPx,
  );
  const features = extractBoardFeatures(warped.rgba, cols, rows, cellPx);

  // Every feature must be finite; a NaN here silently poisons the palette lookup.
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    assert.ok(Number.isFinite(f.wallLab[0]), `cell ${i} wall L is not finite`);
    assert.ok(Number.isFinite(f.holeL), `cell ${i} hole L is not finite`);
    assert.ok(Number.isFinite(f.rimGrad), `cell ${i} rimGrad is not finite`);
    assert.ok(
      f.wallLab[0] >= 0 && f.wallLab[0] <= 1,
      `cell ${i} wall L out of range`,
    );
  }

  const result = resolveBoardGrid(features, cols, rows, {
    scanKind: "pegboard_wip",
    emptySensitivity: 50,
  });
  assert.equal(result.grid.length, cols * rows);
  assert.equal(result.occupied.length, cols * rows);
  assert.ok(Number.isFinite(result.estimatedBoardLab[0]));

  // Sanity band on occupancy: this is a work-in-progress piece that fills roughly
  // half the board. A wildly different number means the occupancy split or the
  // geometry collapsed; the band is wide on purpose so it does not encode the
  // current implementation's exact behaviour.
  let occupied = 0;
  for (let i = 0; i < result.occupied.length; i++)
    occupied += result.occupied[i];
  const frac = occupied / (cols * rows);
  assert.ok(
    frac > 0.2 && frac < 0.8,
    `occupancy ${(frac * 100).toFixed(1)}% outside the plausible band for a WIP board`,
  );
});

test("an ironed piece scans with a different occupancy profile than a WIP board", async () => {
  // The two scan kinds must not collapse to the same behaviour. An ironed piece
  // has no bare pegs inside it, so its occupancy is judged purely on colour and
  // rim, and the two photos here are also different subjects.
  const wip = await readFixture("photo-wip-nezha.jpg");
  const ironed = await readFixture("photo-ironed-lion-dance.jpg");

  const scan = (img, cols, rows, kind) => {
    const quad = findBoardQuad(img);
    const H = computeHomography(cols, rows, quad);
    const cellPx = 16;
    const warped = warpBoardImage(
      img.rgba,
      img.width,
      img.height,
      cols,
      rows,
      H,
      cellPx,
    );
    const features = extractBoardFeatures(warped.rgba, cols, rows, cellPx);
    return resolveBoardGrid(features, cols, rows, {
      scanKind: kind,
      emptySensitivity: 50,
    });
  };

  const a = scan(wip, 53, 78, "pegboard_wip");
  const b = scan(ironed, 56, 67, "ironed_piece");
  const count = (r) => {
    let n = 0;
    for (let i = 0; i < r.occupied.length; i++) n += r.occupied[i];
    return n;
  };
  assert.ok(count(a) > 0, "WIP scan produced no beads at all");
  assert.ok(count(b) > 0, "ironed scan produced no beads at all");
  // A fused piece held in the hand has a much tighter footprint relative to its
  // bounding rectangle than a board-filling design; if both came out near 100%
  // the background is being read as beads.
  assert.ok(
    count(b) / b.occupied.length < 0.98,
    "ironed scan marked essentially every cell as a bead; background is leaking in",
  );
});

test("spec sheets ship alongside the photos so future work can score accuracy", async () => {
  // These files are the answer keys for the two photographed works. Asserting
  // their presence keeps a future refactor from silently dropping them.
  for (const name of ["spec-nezha.png", "spec-lion-dance.jpg"]) {
    const img = await readFixture(name);
    assert.ok(img.width > 200 && img.height > 200, `${name} looks truncated`);
    // A spec sheet is mostly white with a small number of saturated chips.
    let white = 0;
    const n = img.width * img.height;
    for (let i = 0, o = 0; i < n; i++, o += 4) {
      const r = img.rgba[o];
      const g = img.rgba[o + 1];
      const b = img.rgba[o + 2];
      const l = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
      const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
      if (l > 0.9 && sat < 0.1) white++;
    }
    const frac = white / n;
    assert.ok(
      frac > 0.3,
      `${name}: only ${(frac * 100).toFixed(1)}% of the sheet is white; is this really a spec?`,
    );
  }
});
