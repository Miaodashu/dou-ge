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
import { performance } from "node:perf_hooks";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  NEZHA_META,
  LION_META,
  parseNezhaSpec,
  parseLionDanceSpec,
  scoreBoardScan,
  ScanModule,
} from "../scripts/board-scan-eval.mjs";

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
  const rows = 98;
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
  const rows = 98;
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

  const a = scan(wip, 53, 98, "pegboard_wip");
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

test("AC-01: spec parsers recover 53x98 Nezha (3,377 beads, 13 colours) and 56x67 Lion Dance (2,800 beads, 11 colours) with zero legend discrepancy", async () => {
  const [spNezha, spLion] = await Promise.all([
    readFixture("spec-nezha.png"),
    readFixture("spec-lion-dance.jpg"),
  ]);

  const nezha = parseNezhaSpec(spNezha, { alignToPhotoQuad: true });
  assert.equal(nezha.cols, 53);
  assert.equal(nezha.rows, 98);
  assert.equal(nezha.totalBeads, 3377);
  assert.equal(nezha.colorCount, 13);
  assert.equal(
    nezha.exactLegendMatch,
    true,
    `Nezha legend mismatch: ${JSON.stringify(nezha.legendDiffs)}`,
  );

  const lion = parseLionDanceSpec(spLion);
  assert.equal(lion.cols, 56);
  assert.equal(lion.rows, 67);
  assert.equal(lion.totalBeads, 2800);
  assert.equal(lion.colorCount, 11);
  assert.equal(lion.countsByCode.H2, 8);
  assert.equal(lion.countsByCode.F10, 2);
  assert.equal(
    lion.exactLegendMatch,
    true,
    `Lion legend mismatch: ${JSON.stringify(lion.legendDiffs)}`,
  );
});

test("AC-03, AC-04 & AC-05: real Nezha (53x98) and Lion Dance (56x67) meet occupancy, black/white levels, white-balance gate, palette convergence, and latency bounds", async () => {
  const [spNezha, spLion, phNezha, phLion] = await Promise.all([
    readFixture(NEZHA_META.spec),
    readFixture(LION_META.spec),
    readFixture(NEZHA_META.photo),
    readFixture(LION_META.photo),
  ]);
  const gtNezha = parseNezhaSpec(spNezha, { alignToPhotoQuad: true }).grid;
  const gtLion = parseLionDanceSpec(spLion).grid;

  const geoNezha = ScanModule.scanGeometry({
    pixels: phNezha,
    corners: NEZHA_META.corners,
    targetCols: NEZHA_META.cols,
    targetRows: NEZHA_META.rows,
    cal: ScanModule.ZERO_CALIBRATION,
    getOrthoBase: () => null,
    options: { scanKind: NEZHA_META.kind, emptySensitivity: 50 },
  });

  const tNezha = performance.now();
  const resNezha = ScanModule.resolveBoardGrid(
    geoNezha.features,
    NEZHA_META.cols,
    NEZHA_META.rows,
    { scanKind: NEZHA_META.kind, emptySensitivity: 50 },
  );
  const nezhaMs = performance.now() - tNezha;
  const mNezha = scoreBoardScan(
    resNezha,
    gtNezha,
    NEZHA_META.cols,
    NEZHA_META.rows,
  );
  assert.ok(mNezha.recall >= 0.965, `Nezha recall ${mNezha.recall}`);
  assert.ok(mNezha.precision >= 0.91, `Nezha precision ${mNezha.precision}`);
  assert.ok(mNezha.colorExact >= 0.27, `Nezha colorExact ${mNezha.colorExact}`);
  assert.ok(mNezha.colorClose >= 0.37, `Nezha colorClose ${mNezha.colorClose}`);
  assert.ok(mNezha.colorsPred <= 55, `Nezha colorsPred ${mNezha.colorsPred}`);
  assert.ok(nezhaMs < 50, `Nezha resolveBoardGrid took ${nezhaMs.toFixed(1)}ms`);
  const h7ToH16Entry = mNezha.topConfusions.find((s) =>
    s.startsWith("H7->H16:"),
  );
  const h7ToH16 = h7ToH16Entry ? Number(h7ToH16Entry.split(":")[1]) : 0;
  assert.ok(h7ToH16 <= 240, `Nezha H7->H16=${h7ToH16} must stay <= 240`);

  // Explicit autoWhiteBalance: true must not collapse Nezha accuracy
  const resNezhaWb = ScanModule.resolveBoardGrid(
    geoNezha.features,
    NEZHA_META.cols,
    NEZHA_META.rows,
    {
      scanKind: NEZHA_META.kind,
      emptySensitivity: 50,
      autoWhiteBalance: true,
    },
  );
  const mNezhaWb = scoreBoardScan(
    resNezhaWb,
    gtNezha,
    NEZHA_META.cols,
    NEZHA_META.rows,
  );
  assert.ok(
    mNezhaWb.colorExact >= 0.26,
    `Nezha wbTrue colorExact ${mNezhaWb.colorExact}`,
  );

  // Stock/oracle 13-colour ceiling diagnostic
  const nezhaOracleIds = Object.keys(NEZHA_META.legend).map((c) =>
    ScanModule.paletteCodes.indexOf(c),
  );
  const mNezhaOra = scoreBoardScan(
    ScanModule.resolveBoardGrid(
      geoNezha.features,
      NEZHA_META.cols,
      NEZHA_META.rows,
      {
        scanKind: NEZHA_META.kind,
        emptySensitivity: 50,
        allowedPaletteIds: nezhaOracleIds,
      },
    ),
    gtNezha,
    NEZHA_META.cols,
    NEZHA_META.rows,
  );
  assert.ok(
    mNezhaOra.colorExact >= 0.485,
    `Nezha 13-colour exact ${mNezhaOra.colorExact}`,
  );
  assert.ok(
    mNezhaOra.colorClose >= 0.54,
    `Nezha 13-colour close ${mNezhaOra.colorClose}`,
  );

  // Lion Dance (56x67, hand-held ironed piece)
  const geoLion = ScanModule.scanGeometry({
    pixels: phLion,
    corners: LION_META.corners,
    targetCols: LION_META.cols,
    targetRows: LION_META.rows,
    cal: ScanModule.ZERO_CALIBRATION,
    getOrthoBase: () => null,
    options: { scanKind: LION_META.kind, emptySensitivity: 50 },
  });
  const tLion = performance.now();
  const resLion = ScanModule.resolveBoardGrid(
    geoLion.features,
    LION_META.cols,
    LION_META.rows,
    { scanKind: LION_META.kind, emptySensitivity: 50 },
  );
  const lionMs = performance.now() - tLion;
  const mLion = scoreBoardScan(resLion, gtLion, LION_META.cols, LION_META.rows);
  assert.ok(mLion.fp <= 280, `Lion fp ${mLion.fp} must stay <= 280`);
  assert.ok(mLion.precision >= 0.9, `Lion precision ${mLion.precision}`);
  assert.ok(mLion.recall >= 0.92, `Lion recall ${mLion.recall}`);
  assert.ok(mLion.f1 >= 0.91, `Lion f1 ${mLion.f1}`);
  assert.ok(mLion.colorExact >= 0.14, `Lion colorExact ${mLion.colorExact}`);
  assert.ok(mLion.colorClose >= 0.32, `Lion colorClose ${mLion.colorClose}`);
  assert.ok(mLion.colorsPred <= 58, `Lion colorsPred ${mLion.colorsPred}`);
  assert.ok(lionMs < 50, `Lion resolveBoardGrid took ${lionMs.toFixed(1)}ms`);
  const h21ToC14 = mLion.topConfusions.find((s) => s.startsWith("H21->C14:"));
  assert.equal(h21ToC14, undefined, `Lion cream cyan-shift persisted: ${h21ToC14}`);

  // Outer-frame dark H7 border beads on top/left/right edges (excluding row 66
  // where the approximate reference quad overhangs ~0.8 cell onto bright palm skin
  // with wallLab[0] > 0.60) must never be stripped by the border background flood.
  let verifiedDarkBorderBeads = 0;
  for (let i = 0; i < LION_META.cols * LION_META.rows; i++) {
    const x = i % LION_META.cols;
    const y = Math.floor(i / LION_META.cols);
    if (
      (x === 0 ||
        x === LION_META.cols - 1 ||
        y === 0 ||
        y === LION_META.rows - 1) &&
      gtLion[i] >= 0 &&
      geoLion.features[i].wallLab[0] < 0.5
    ) {
      verifiedDarkBorderBeads++;
      assert.equal(
        resLion.occupied[i],
        1,
        `Lion border bead at (${x},${y}) must remain occupied`,
      );
    }
  }
  assert.ok(
    verifiedDarkBorderBeads >= 10,
    `Expected >= 10 dark border beads on Lion, got ${verifiedDarkBorderBeads}`,
  );

  // Stock/oracle 11-colour ceiling diagnostic
  const lionOracleIds = Object.keys(LION_META.legend).map((c) =>
    ScanModule.paletteCodes.indexOf(c),
  );
  const mLionOra = scoreBoardScan(
    ScanModule.resolveBoardGrid(
      geoLion.features,
      LION_META.cols,
      LION_META.rows,
      {
        scanKind: LION_META.kind,
        emptySensitivity: 50,
        allowedPaletteIds: lionOracleIds,
      },
    ),
    gtLion,
    LION_META.cols,
    LION_META.rows,
  );
  assert.ok(
    mLionOra.colorExact >= 0.45,
    `Lion 11-colour exact ${mLionOra.colorExact}`,
  );
  assert.ok(
    mLionOra.colorClose >= 0.47,
    `Lion 11-colour close ${mLionOra.colorClose}`,
  );
});
