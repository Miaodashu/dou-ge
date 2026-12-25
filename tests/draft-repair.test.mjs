// Structural repair of a scanned draft.
//
// These tests encode the two failure modes that actually showed up on the real
// 哪吒 fixture, both of which are easy to reintroduce:
//   1. folding colours strictly by population erases deliberate accents (the
//      yellow sash covers ~30 cells while noise shades cover a handful each);
//   2. a fill rule with no budget smears across open board and invents a figure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './draft-repair';export * from './color';export * from './structure'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { repairScannedGrid, craftScore, paletteCodes, paletteOklab } =
  await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );

const idx = (code) => {
  const i = paletteCodes.indexOf(code);
  assert.ok(i >= 0, `missing palette code ${code}`);
  return i;
};

const BLACK = idx("H7");
const RED = idx("F15");
// Stand-ins for "perceptually close but distinct" plastics.
const YELLOW = idx("A5");
const YELLOW_NEAR = idx("A20");

// Build a solid rectangle of one colour.
function rect(grid, w, x0, y0, x1, y1, id) {
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) grid[y * w + x] = id;
}

test("a rare but distinct accent colour survives colour folding", () => {
  const w = 21,
    h = 21;
  const grid = new Array(w * h).fill(-1);
  rect(grid, w, 3, 3, 17, 17, BLACK);
  // A small accent band: 30 cells, deliberately much rarer than the noise below.
  rect(grid, w, 8, 8, 12, 13, YELLOW);

  // Sprinkle one- and two-cell specks of a *near duplicate* of the body colour.
  // These are the classifier-noise shapes that folding is meant to remove.
  const speck = idx("H16");
  const specks = [
    [5, 5],
    [15, 5],
    [5, 15],
    [15, 15],
    [10, 5],
  ];
  for (const [x, y] of specks) grid[y * w + x] = speck;

  const before = new Set(grid.filter((v) => v >= 0)).size;
  const rep = repairScannedGrid(grid, w, h, paletteOklab, { maxColors: 2 });

  assert.ok(
    rep.grid.includes(YELLOW),
    "the 30-cell accent must survive: folding by population alone erases it",
  );
  assert.ok(
    rep.colorsAfter < before,
    `near-duplicate specks should fold away (${before} -> ${rep.colorsAfter})`,
  );
});

test("near-identical shades merge while distinct hues stay apart", () => {
  const w = 15,
    h = 15;
  const grid = new Array(w * h).fill(-1);
  rect(grid, w, 2, 2, 12, 12, BLACK);
  // A5 and A20 are ~0.038 apart in Oklab: the same plastic, measured twice.
  rect(grid, w, 4, 4, 6, 6, YELLOW);
  rect(grid, w, 8, 4, 10, 6, YELLOW_NEAR);

  const rep = repairScannedGrid(grid, w, h, paletteOklab, { maxColors: 1 });
  const kept = new Set(rep.grid.filter((v) => v >= 0));
  assert.ok(
    kept.has(YELLOW) || kept.has(YELLOW_NEAR),
    "one of the two close shades must remain",
  );
  assert.ok(
    !(kept.has(YELLOW) && kept.has(YELLOW_NEAR)),
    "the two close shades must not both survive when the budget is one colour",
  );
});

test("an isolated speck of noise inside the figure is filled from its neighbours", () => {
  const w = 19,
    h = 19;
  const grid = new Array(w * h).fill(-1);
  rect(grid, w, 3, 3, 15, 15, BLACK);
  // A single missed bead deep inside the figure -- the exact shape the peg/bead
  // classifier leaves behind on a translucent board.
  grid[9 * w + 9] = -1;

  const rep = repairScannedGrid(grid, w, h, paletteOklab, {
    fillNeighbours: 5,
  });
  assert.equal(rep.filled, 1, "exactly the one interior hole should be filled");
  assert.equal(
    rep.grid[9 * w + 9],
    BLACK,
    "the hole takes its neighbours' colour",
  );
});

test("open board is never filled: a silhouette edge is not a hole", () => {
  const w = 19,
    h = 19;
  const grid = new Array(w * h).fill(-1);
  rect(grid, w, 3, 3, 9, 15, BLACK);

  const rep = repairScannedGrid(grid, w, h, paletteOklab, {
    fillNeighbours: 5,
  });
  // Every cell to the right of the figure has at most 3 bead neighbours, so the
  // rule must not grow the figure sideways.
  for (let y = 0; y < h; y++) {
    for (let x = 11; x < w; x++) {
      assert.equal(rep.grid[y * w + x], -1, `cell ${x},${y} must stay empty`);
    }
  }
});

test("the change budget stops a wrong threshold from smearing the board", () => {
  const w = 31,
    h = 31;
  // Checkerboard-ish sparse draft: half the cells empty, so almost every empty
  // cell has >= 5 bead neighbours. Without a budget this fills the whole board.
  const grid = new Array(w * h).fill(-1);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      if ((x + y) % 3 !== 0) grid[y * w + x] = BLACK;
    }
  }
  const beadsBefore = grid.filter((v) => v >= 0).length;
  const rep = repairScannedGrid(grid, w, h, paletteOklab, {
    fillNeighbours: 4,
    maxChangeRatio: 0.1,
  });
  assert.ok(
    rep.filled <= Math.max(24, Math.round(beadsBefore * 0.1)),
    `filled ${rep.filled} exceeded the budget for ${beadsBefore} beads`,
  );
});

test("craftScore ranks a clean chart above a sprawling one", () => {
  const w = 25,
    h = 25;
  const clean = new Array(w * h).fill(-1);
  rect(clean, w, 4, 4, 20, 20, BLACK);

  const sprawl = new Array(w * h).fill(-1);
  // One centre block plus a detached island, plus a scatter of single beads.
  rect(sprawl, w, 4, 4, 12, 12, BLACK);
  rect(sprawl, w, 17, 17, 21, 21, BLACK);
  for (let k = 0; k < 8; k++) sprawl[(2 + k * 2) * w + 23] = RED;

  const a = craftScore(clean, w, h);
  const b = craftScore(sprawl, w, h);
  assert.ok(
    a.total > b.total,
    `clean chart should outscore the sprawl (${a.total} vs ${b.total})`,
  );
  assert.equal(a.parts, 1, "a single solid block is one part");
  assert.ok(b.parts > 1, "a detached island must be reported as a second part");
});

// --- The three contracts added after the old scorer graded a bead lattice 87 ----
//
// These are regression tests for a measurement, not for a preference. Each one
// fails on the implementation that shipped before this session, and each was
// written because a number on screen disagreed with the picture next to it.

test("a chart made only of disconnected single beads is unbuildable, not merely low-scoring", () => {
  const w = 30,
    h = 30;
  const grid = new Array(w * h).fill(-1);
  for (let y = 2; y < h - 2; y += 3)
    for (let x = 2; x < w - 2; x += 3) grid[y * w + x] = BLACK;

  const s = craftScore(grid, w, h);
  // The old scorer reported parts:1, strays:0 and 87/100 here, because it only
  // counted components of >= 4 cells -- and the board is entirely 1-cell parts.
  assert.ok(s.parts > 20, `expected many components, got ${s.parts}`);
  assert.equal(s.strays, s.parts, "every component here is a stray");
  assert.ok(s.mainShare < 0.1, `no main figure exists (share ${s.mainShare})`);
  // The contract: below the 86 threshold assist.ts and wash.ts use, so neither
  // will call this "good enough to build".
  assert.ok(
    s.total < 60,
    `a bead lattice must not look buildable (got ${s.total})`,
  );
});

test("ordinary classifier speckle does not condemn a usable draft", () => {
  const w = 40,
    h = 40;
  const grid = new Array(w * h).fill(-1);
  rect(grid, w, 6, 6, 33, 33, BLACK);
  // 2.4% speckle, the rate the real 哪吒 scan actually shows. This is the case a
  // flat per-bead penalty got wrong: it charged the full cap and pushed a
  // repairable draft into "barely worth repairing".
  let placed = 0;
  for (let y = 2; y < h - 1 && placed < 26; y += 5)
    for (let x = 2; x < w - 1 && placed < 26; x += 5) {
      grid[y * w + x] = RED;
      placed++;
    }

  const s = craftScore(grid, w, h);
  assert.ok(
    s.mainShare > 0.9,
    `the figure should dominate (share ${s.mainShare})`,
  );
  // 90, not 80: the flat-penalty version scored 85 here, which lands on the wrong
  // side of the 86 "good enough" line. Asserting 80 would pass on the very
  // implementation this test exists to reject.
  assert.ok(
    s.total >= 90,
    `speckle alone must not sink a good figure (got ${s.total})`,
  );
});

test("removing a stray bead moves the score, even on a small chart", () => {
  // The resolution bug, pinned. Two beads out of ~250 is a 0.8% share; a cheap
  // slope rounded that to zero and the repair button reported "96 -> 96", which
  // a user reads as "the button did nothing".
  const w = 24,
    h = 24;
  const withSpecks = new Array(w * h).fill(-1);
  rect(withSpecks, w, 3, 3, 18, 18, BLACK);
  withSpecks[2 * w + 21] = RED;
  withSpecks[21 * w + 2] = RED;
  const clean = withSpecks.slice();
  clean[2 * w + 21] = -1;
  clean[21 * w + 2] = -1;

  const dirty = craftScore(withSpecks, w, h);
  const tidy = craftScore(clean, w, h);
  assert.equal(dirty.strays, 2);
  assert.equal(tidy.strays, 0);
  assert.ok(
    tidy.total > dirty.total,
    `clearing 2 strays must be visible (${dirty.total} -> ${tidy.total})`,
  );
});

test("AI repair keeps the local grid when the model score does not beat the baseline", async () => {
  const { outputFiles: repairFiles } = buildSync({
    stdin: {
      contents:
        "export * from './scan-repair-ai';export * from '../algorithm/color';export * from '../algorithm/draft-repair'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const {
    gridFromRepairedImages,
    localRepair,
    paletteRgb,
  } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const w = 8,
    h = 8,
    side = 12;
  // A 7x7 block, so the local grid is distinguishable from the model's 8x8.
  const inputGrid = new Array(w * h).fill(-1);
  rect(inputGrid, w, 0, 0, 6, 6, BLACK);
  const modelGrid = new Array(w * h).fill(BLACK);

  const imageMap = new Map();
  const url = "mock://worse-model-result";
  imageMap.set(url, modelGrid);

  const originalImage = globalThis.Image;
  const originalDocument = globalThis.document;
  globalThis.Image = class {
    set src(v) {
      this._src = v;
      this._grid = imageMap.get(v);
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  };
  globalThis.document = {
    createElement(tag) {
      if (tag !== "canvas") return {};
      const canvas = { width: 0, height: 0 };
      let drawn = null;
      canvas.getContext = () => ({
        imageSmoothingEnabled: false,
        drawImage(img, x, y, cw, ch) {
          drawn = { img, cw, ch };
        },
        getImageData() {
          const cols = drawn.cw / side;
          const rows = drawn.ch / side;
          const data = new Uint8ClampedArray(drawn.cw * drawn.ch * 4).fill(255);
          for (let gy = 0; gy < rows; gy++) {
            for (let gx = 0; gx < cols; gx++) {
              const id = drawn.img._grid[gy * cols + gx];
              if (id < 0) continue;
              const [r, g, b] = paletteRgb[id];
              for (let dy = -3; dy <= 3; dy++) {
                for (let dx = -3; dx <= 3; dx++) {
                  const px = gx * side + side / 2 + dx;
                  const py = gy * side + side / 2 + dy;
                  const o = (py * drawn.cw + px) * 4;
                  data[o] = r;
                  data[o + 1] = g;
                  data[o + 2] = b;
                  data[o + 3] = 255;
                }
              }
            }
          }
          return { data };
        },
      });
      return canvas;
    },
  };

  try {
    const outcome = await gridFromRepairedImages([url], {
      warped: "",
      cols: w,
      rows: h,
      grid: inputGrid,
      // Force the model below the local baseline: this is the case that used
      // to return the worse model grid while only setting `fellBack`.
      baselineScore: 999,
    });
    const local = localRepair({ warped: "", cols: w, rows: h, grid: inputGrid });
    assert.equal(outcome.fellBack, true);
    assert.equal(outcome.image, "");
    assert.deepEqual(
      outcome.grid,
      local.grid,
      "a worse model result must not replace the local grid",
    );
    assert.notDeepEqual(outcome.grid, modelGrid);
  } finally {
    globalThis.Image = originalImage;
    globalThis.document = originalDocument;
  }
});

test("AI repair falls back to local repair even when the model beats the raw draft", async () => {
  const { outputFiles: repairFiles } = buildSync({
    stdin: {
      contents:
        "export * from './scan-repair-ai';export * from '../algorithm/color';export * from '../algorithm/draft-repair'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const {
    gridFromRepairedImages,
    localRepair,
    paletteOklab,
    paletteRgb,
  } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const w = 16,
    h = 16,
    side = 12;
  const dist = (a, b) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const base = [];
  for (
    let i = 0;
    i < paletteOklab.length && base.length < 16;
    i++
  ) {
    if (base.every((j) => dist(paletteOklab[i], paletteOklab[j]) >= 0.075))
      base.push(i);
  }
  assert.equal(base.length, 16, "expected 16 well-separated palette colours");
  const used = new Set(base);
  const dupes = [];
  for (let i = 0; i < paletteOklab.length && dupes.length < 5; i++) {
    if (used.has(i)) continue;
    if (base.some((b) => dist(paletteOklab[i], paletteOklab[b]) < 0.05)) {
      dupes.push(i);
      used.add(i);
    }
  }
  assert.equal(dupes.length, 5, "expected 5 near-duplicate palette colours");
  const far = [...base];
  for (
    let i = 0;
    i < paletteOklab.length && far.length < 18;
    i++
  ) {
    if (far.includes(i)) continue;
    if (far.every((j) => dist(paletteOklab[i], paletteOklab[j]) >= 0.075))
      far.push(i);
  }
  assert.equal(far.length, 18, "expected 18 well-separated palette colours");

  // 21 colours (16 base + 5 near duplicates), contiguous so local repair only
  // folds the near duplicates: raw draft < local repair.
  const inputGrid = new Array(w * h).fill(-1);
  for (let k = 0; k < 128; k++) inputGrid[k] = base[k % 16];
  for (let k = 0; k < 5; k++) inputGrid[128 + k] = dupes[k];

  // 18 distinct colours, contiguous and dense: better than the raw draft but
  // worse than the 16-colour local repair.
  const modelGrid = new Array(w * h).fill(-1);
  for (let k = 0; k < 160; k++) modelGrid[k] = far[k % 18];

  const before = craftScore(inputGrid, w, h);
  const local = localRepair({ warped: "", cols: w, rows: h, grid: inputGrid });
  const modelScore = craftScore(modelGrid, w, h).total;
  assert.ok(
    modelScore > before.total,
    `model score ${modelScore} must beat raw draft ${before.total}`,
  );
  assert.ok(
    modelScore < local.scoreAfter,
    `model score ${modelScore} must stay below local repair ${local.scoreAfter}`,
  );

  const url = "mock://middling-model-result";
  const imageMap = new Map([[url, modelGrid]]);
  const originalImage = globalThis.Image;
  const originalDocument = globalThis.document;
  globalThis.Image = class {
    set src(v) {
      this._src = v;
      this._grid = imageMap.get(v);
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  };
  globalThis.document = {
    createElement(tag) {
      if (tag !== "canvas") return {};
      const canvas = { width: 0, height: 0 };
      let drawn = null;
      canvas.getContext = () => ({
        imageSmoothingEnabled: false,
        drawImage(img, x, y, cw, ch) {
          drawn = { img, cw, ch };
        },
        getImageData() {
          const cols = drawn.cw / side;
          const rows = drawn.ch / side;
          const data = new Uint8ClampedArray(drawn.cw * drawn.ch * 4).fill(255);
          for (let gy = 0; gy < rows; gy++) {
            for (let gx = 0; gx < cols; gx++) {
              const id = drawn.img._grid[gy * cols + gx];
              if (id < 0) continue;
              const [r, g, b] = paletteRgb[id];
              for (let dy = -3; dy <= 3; dy++) {
                for (let dx = -3; dx <= 3; dx++) {
                  const px = gx * side + side / 2 + dx;
                  const py = gy * side + side / 2 + dy;
                  const o = (py * drawn.cw + px) * 4;
                  data[o] = r;
                  data[o + 1] = g;
                  data[o + 2] = b;
                  data[o + 3] = 255;
                }
              }
            }
          }
          return { data };
        },
      });
      return canvas;
    },
  };

  try {
    const outcome = await gridFromRepairedImages([url], {
      warped: "",
      cols: w,
      rows: h,
      grid: inputGrid,
    });
    assert.equal(outcome.fellBack, true);
    assert.equal(outcome.image, "");
    assert.deepEqual(
      outcome.grid,
      local.grid,
      "the model must not replace a higher-scoring local repair",
    );
    assert.notDeepEqual(outcome.grid, modelGrid);
  } finally {
    globalThis.Image = originalImage;
    globalThis.document = originalDocument;
  }
});

test("autoTrimWhiteMargin strips arbitrary white borders and keeps full-bleed images intact", async () => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: "export * from './scan-repair-ai'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const { autoTrimWhiteMargin } = await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );

  const W = 48,
    H = 40,
    x0 = 7,
    y0 = 5,
    x1 = 40,
    y1 = 33;
  const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const o = (y * W + x) * 4;
      rgba[o] = 200;
      rgba[o + 1] = 30;
      rgba[o + 2] = 40;
      rgba[o + 3] = 255;
    }
  }
  const trimmed = autoTrimWhiteMargin(rgba, W, H);
  assert.equal(trimmed.trimmed, true);
  assert.deepEqual(trimmed.bounds, {
    x: x0,
    y: y0,
    width: x1 - x0 + 1,
    height: y1 - y0 + 1,
  });
  assert.equal(trimmed.width, x1 - x0 + 1);
  assert.equal(trimmed.height, y1 - y0 + 1);
  assert.equal(trimmed.rgba[0], 200);

  // Full-bleed input (no extra white margin) must keep its original size.
  const full = new Uint8ClampedArray(8 * 8 * 4).fill(120);
  const kept = autoTrimWhiteMargin(full, 8, 8);
  assert.equal(kept.trimmed, false);
  assert.equal(kept.width, 8);
  assert.equal(kept.height, 8);

  // A fully white image must not crash or invent a crop.
  const blank = new Uint8ClampedArray(8 * 8 * 4).fill(255);
  const blankOut = autoTrimWhiteMargin(blank, 8, 8);
  assert.equal(blankOut.trimmed, false);
  assert.equal(blankOut.width, 8);
});

test("gridFromRepairedImages auto-trims a white-margin model image before sampling", async () => {
  const { outputFiles: repairFiles } = buildSync({
    stdin: {
      contents:
        "export * from './scan-repair-ai';export * from '../algorithm/color';export * from '../algorithm/draft-repair'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const { gridFromRepairedImages, paletteRgb } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const cols = 8,
    rows = 8,
    margin = 18;
  const quad = [BLACK, RED, YELLOW, idx("C3")];
  const modelGrid = new Array(cols * rows).fill(-1);
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      // Cut the four single-cell corners so the chart is non-degenerate
      // (<96% fill) while still reaching every edge (so trimming cannot mistake
      // it for padding). A 2x2 corner would create a 5-neighbour concave cell
      // that `repairScannedGrid(fillNeighbours: 5)` fills back in; a single
      // corner cell has only 3 occupied neighbours and survives untouched.
      if (
        (gx === 0 || gx === cols - 1) &&
        (gy === 0 || gy === rows - 1)
      ) {
        continue;
      }
      const q = (gy < rows / 2 ? 0 : 2) + (gx < cols / 2 ? 0 : 1);
      modelGrid[gy * cols + gx] = quad[q];
    }
  }
  // The local draft is broken (almost empty), which is the case the old
  // `[0.34x, 2.2x]` gate wrongly rejected.
  const inputGrid = new Array(cols * rows).fill(-1);

  const url = "mock://padded-model-result";
  const imageMap = new Map([[url, modelGrid]]);
  const originalImage = globalThis.Image;
  const originalDocument = globalThis.document;
  globalThis.Image = class {
    set src(v) {
      this._src = v;
      this._grid = imageMap.get(v);
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  };
  globalThis.document = {
    createElement(tag) {
      if (tag !== "canvas") return {};
      const canvas = { width: 0, height: 0 };
      let drawn = null;
      canvas.getContext = () => ({
        imageSmoothingEnabled: false,
        drawImage(img, x, y, cw, ch) {
          drawn = { img, cw, ch };
        },
        getImageData() {
          const data = new Uint8ClampedArray(drawn.cw * drawn.ch * 4).fill(
            255,
          );
          const innerW = drawn.cw - margin * 2;
          const innerH = drawn.ch - margin * 2;
          for (let gy = 0; gy < rows; gy++) {
            for (let gx = 0; gx < cols; gx++) {
              const id = drawn.img._grid[gy * cols + gx];
              if (id < 0) continue;
              const [r, g, b] = paletteRgb[id];
              const cx = margin + ((gx + 0.5) * innerW) / cols;
              const cy = margin + ((gy + 0.5) * innerH) / rows;
              for (let dy = -3; dy <= 3; dy++) {
                for (let dx = -3; dx <= 3; dx++) {
                  const px = Math.round(cx + dx);
                  const py = Math.round(cy + dy);
                  if (px < 0 || py < 0 || px >= drawn.cw || py >= drawn.ch)
                    continue;
                  const o = (py * drawn.cw + px) * 4;
                  data[o] = r;
                  data[o + 1] = g;
                  data[o + 2] = b;
                  data[o + 3] = 255;
                }
              }
            }
          }
          return { data };
        },
      });
      return canvas;
    },
  };

  try {
    const outcome = await gridFromRepairedImages([url], {
      warped: "",
      cols,
      rows,
      grid: inputGrid,
    });
    assert.equal(outcome.fellBack, false, outcome.reason);
    assert.equal(outcome.grid.length, cols * rows);
    for (let i = 0; i < cols * rows; i++) {
      assert.equal(
        outcome.grid[i],
        modelGrid[i],
        `cell ${i} shifted after trimming the white margin`,
      );
    }
  } finally {
    globalThis.Image = originalImage;
    globalThis.document = originalDocument;
  }
});

// Shared mock for the two new counterexample tests. When `bitmap` is given the
// mock canvas returns that prebuilt RGBA buffer at its natural dimensions;
// otherwise it draws a per-cell square at `side` pixel pitch.
function installMockModel({ side = 12, grid, width, height, bitmap, paletteRgb }) {
  const originalImage = globalThis.Image;
  const originalDocument = globalThis.document;
  globalThis.Image = class {
    constructor() {
      if (width && height) {
        this.naturalWidth = width;
        this.naturalHeight = height;
        this.width = width;
        this.height = height;
      }
    }
    set src(v) {
      this._src = v;
      queueMicrotask(() => this.onload?.());
    }
    get src() {
      return this._src;
    }
  };
  globalThis.document = {
    createElement(tag) {
      if (tag !== "canvas") return {};
      const canvas = { width: 0, height: 0 };
      let drawn = null;
      canvas.getContext = () => ({
        imageSmoothingEnabled: false,
        drawImage(img, x, y, cw, ch) {
          drawn = { img, cw, ch };
          canvas.width = cw;
          canvas.height = ch;
        },
        getImageData() {
          if (bitmap) return { data: bitmap };
          const cols = Math.round(drawn.cw / side);
          const rowsN = Math.round(drawn.ch / side);
          const out = new Uint8ClampedArray(drawn.cw * drawn.ch * 4).fill(255);
          for (let gy = 0; gy < rowsN; gy++) {
            for (let gx = 0; gx < cols; gx++) {
              const id = grid[gy * cols + gx];
              if (id < 0) continue;
              const [r, g, b] = paletteRgb[id];
              for (let dy = -3; dy <= 3; dy++) {
                for (let dx = -3; dx <= 3; dx++) {
                  const px = gx * side + side / 2 + dx;
                  const py = gy * side + side / 2 + dy;
                  if (px < 0 || py < 0 || px >= drawn.cw || py >= drawn.ch)
                    continue;
                  const o = (py * drawn.cw + px) * 4;
                  out[o] = r;
                  out[o + 1] = g;
                  out[o + 2] = b;
                  out[o + 3] = 255;
                }
              }
            }
          }
          return { data: out };
        },
      });
      return canvas;
    },
  };
  return () => {
    globalThis.Image = originalImage;
    globalThis.document = originalDocument;
  };
}

test("a full-frame phantom local draft does not veto a clean centered model subject", async () => {
  const { outputFiles: repairFiles } = buildSync({
    stdin: {
      contents:
        "export * from './scan-repair-ai';export * from '../algorithm/color';export * from '../algorithm/draft-repair'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const { gridFromRepairedImages, paletteRgb } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const w = 11;
  const h = 11;
  // Background overflow: every cell classified as a phantom bead (100% fill,
  // craft score near 100). This is the misread cutting mat case.
  const inputGrid = new Array(w * h).fill(YELLOW);

  // Clean AI chart: a convex horizontal band across the full width (x=0..10,
  // y=3..6 = 44 beads, 36% fill), two colours. A convex band has no 5-neighbour
  // concave cells, so `repairScannedGrid` leaves it exactly as drawn, and its
  // 1:1 aspect matches the 11x11 grid so whitespace trimming cannot crop it.
  const F5 = idx("F5");
  const modelGrid = new Array(w * h).fill(-1);
  const set = (x, y) => {
    modelGrid[y * w + x] = (x + y) % 2 === 0 ? BLACK : F5;
  };
  for (let y = 3; y <= 6; y++) for (let x = 0; x < w; x++) set(x, y);
  const expectedBeads = modelGrid.filter((v) => v >= 0).length;
  assert.equal(expectedBeads, 44);

  const restore = installMockModel({ grid: modelGrid, paletteRgb });
  try {
    const outcome = await gridFromRepairedImages(["mock://clean-subject"], {
      warped: "",
      cols: w,
      rows: h,
      grid: inputGrid,
    });
    assert.equal(outcome.fellBack, false, outcome.reason);
    const beads = outcome.grid.filter((v) => v >= 0).length;
    assert.equal(beads, expectedBeads);
    assert.equal(new Set(outcome.grid.filter((v) => v >= 0)).size, 2);
  } finally {
    restore();
  }
});

test("a 20x10 chart centered inside a 1024 squared canvas trims top/bottom whitespace and samples exactly", async () => {
  const { outputFiles: repairFiles } = buildSync({
    stdin: {
      contents:
        "export * from './scan-repair-ai';export * from '../algorithm/color';export * from '../algorithm/draft-repair'",
      resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
    },
    bundle: true,
    write: false,
    format: "esm",
  });
  const { gridFromRepairedImages, paletteRgb } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const cols = 20;
  const rows = 10;
  const F5 = idx("F5");
  const modelGrid = new Array(cols * rows).fill(-1);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      // Bevel the four corners by 45 degrees (x+y<3 etc.): a convex octagon has
      // no 5-neighbour concave cell so `repairScannedGrid` cannot fill it back
      // in, while staying under the 96% plausibility ceiling and reaching all
      // four edges so trimming keeps the full 20x10 lattice.
      if (
        x + y < 3 ||
        cols - 1 - x + y < 3 ||
        x + (rows - 1 - y) < 3 ||
        cols - 1 - x + (rows - 1 - y) < 3
      )
        continue;
      modelGrid[y * cols + x] = (x * 3 + y * 5) % 2 === 0 ? BLACK : F5;
    }
  }

  const W = 1024;
  const H = 1024;
  const bandTop = 256;
  const bandHeight = 512;
  const bitmap = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    bitmap[o] = 255;
    bitmap[o + 1] = 255;
    bitmap[o + 2] = 255;
    bitmap[o + 3] = 255;
  }
  for (let y = bandTop; y < bandTop + bandHeight; y++) {
    for (let x = 0; x < W; x++) {
      const gx = Math.min(cols - 1, Math.floor((x / W) * cols));
      const gy = Math.min(
        rows - 1,
        Math.floor(((y - bandTop) / bandHeight) * rows),
      );
      const id = modelGrid[gy * cols + gx];
      if (id < 0) continue;
      const [r, g, b] = paletteRgb[id];
      const o = (y * W + x) * 4;
      bitmap[o] = r;
      bitmap[o + 1] = g;
      bitmap[o + 2] = b;
      bitmap[o + 3] = 255;
    }
  }

  const restore = installMockModel({
    width: W,
    height: H,
    bitmap,
    paletteRgb,
  });
  try {
    const outcome = await gridFromRepairedImages(["mock://wide-padded"], {
      warped: "",
      cols,
      rows,
      grid: new Array(cols * rows).fill(-1),
    });
    assert.equal(outcome.fellBack, false, outcome.reason);
    for (let i = 0; i < cols * rows; i++) {
      assert.equal(
        outcome.grid[i],
        modelGrid[i],
        `cell ${i} shifted after trimming the top/bottom white bands`,
      );
    }
  } finally {
    restore();
  }
});
