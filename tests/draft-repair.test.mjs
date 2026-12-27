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
const {
  repairScannedGrid,
  craftScore,
  buildSuspectMask,
  diffGridCells,
  paletteCodes,
  paletteOklab,
} = await import(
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

test("AC-03: buildSuspectMask marks low-confidence, watermarks, pinholes, strays + 1-cell ring, and exempts manual seeds/anchors", () => {
  const w = 12,
    h = 12;
  const grid = new Array(w * h).fill(-1);
  // Solid high-confidence block in [1..6, 1..6]
  rect(grid, w, 1, 1, 6, 6, BLACK);
  // Interior 1-cell hole at (3, 3) -> 8 occupied neighbours
  grid[3 * w + 3] = -1;
  // Floating stray bead at (10, 10)
  grid[10 * w + 10] = RED;

  const manualEmpty = 3 * w + 2; // adjacent to hole (3,3), would be dilated without exemption
  const manualAnchor = 10 * w + 9; // adjacent to stray (10,10), would be dilated without exemption

  const res = buildSuspectMask({
    grid,
    w,
    h,
    lowConfidenceCells: [1 * w + 1],
    watermarkRegions: [[0.75, 0.0, 1.0, 0.25]], // cols 9..11, rows 0..2
    emptySeeds: [manualEmpty],
    anchors: [{ cellIndex: manualAnchor, paletteId: BLACK }],
    bufferRadius: 1,
  });

  // Core + 1-cell buffer marked
  assert.equal(res.mask[3 * w + 3], 1, "interior pinhole must be suspect");
  assert.equal(res.mask[3 * w + 4], 1, "1-cell buffer around pinhole must be suspect");
  assert.equal(res.mask[10 * w + 10], 1, "isolated stray must be suspect");
  assert.equal(res.mask[1 * w + 1], 1, "low-confidence cell must be suspect");
  assert.equal(res.mask[0 * w + 10], 1, "watermark box cell must be suspect");

  // Deep high-confidence interior cell (5, 5) has distance >= 2 from all defects -> locked 0
  assert.equal(res.mask[5 * w + 5], 0, "clean interior high-confidence cell must stay locked");

  // Manual calibration cells must be strictly exempted (0) even inside dilation ring
  assert.equal(res.mask[manualEmpty], 0, "manual emptySeed must stay 0");
  assert.equal(res.mask[manualAnchor], 0, "manual colour anchor must stay 0");
});

test("AC-03 & AC-04: local_guarded locks all non-suspect cells on image redraw & VLM patch, and rejects off-pose hallucinations", async () => {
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
  const { gridFromRepairedImages, applyGridPatches, paletteRgb } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const cols = 10,
    rows = 10;
  const F5 = idx("F5");
  const baseGrid = new Array(cols * rows).fill(-1);
  rect(baseGrid, cols, 0, 0, 9, 9, BLACK);
  // Carve four corners so fill < 96%
  baseGrid[0] = -1;
  baseGrid[9] = -1;
  baseGrid[90] = -1;
  baseGrid[99] = -1;
  // Wash out two suspect eye cells at (4,4) and (5,4)
  const eyeL = 4 * cols + 4;
  const eyeR = 4 * cols + 5;
  const mask = new Uint8Array(cols * rows);
  mask[eyeL] = 1;
  mask[eyeR] = 1;

  // Model returns mostly matching BLACK body, plus F5 on eyes AND attempts to
  // overwrite locked cell (2,2) with YELLOW!
  const lockedTarget = 2 * cols + 2;
  const modelGrid = baseGrid.slice();
  modelGrid[eyeL] = F5;
  modelGrid[eyeR] = F5;
  modelGrid[lockedTarget] = YELLOW;

  const restore = installMockModel({ grid: modelGrid, paletteRgb });
  try {
    const guarded = await gridFromRepairedImages(["mock://guarded"], {
      warped: "",
      cols,
      rows,
      grid: baseGrid,
      suspectMask: mask,
      repairScope: "local_guarded",
    });
    assert.equal(guarded.fellBack, false, guarded.reason);
    assert.equal(guarded.grid[eyeL], F5, "suspect cell should be updated");
    assert.equal(guarded.grid[eyeR], F5, "suspect cell should be updated");
    assert.equal(
      guarded.grid[lockedTarget],
      BLACK,
      "locked high-confidence cell must stay 100% unchanged",
    );
    assert.deepEqual(guarded.changedCells, [eyeL, eyeR]);
    for (const c of guarded.changedCells) {
      assert.equal(mask[c], 1, "changedCells must be a strict subset of suspectMask");
    }
  } finally {
    restore();
  }

  // Negative check: completely off-pose hallucinated model draw (all RED -> 0% anchor match with BLACK)
  const hallucinatedGrid = baseGrid.map((v) => (v >= 0 ? RED : -1));
  const restoreBad = installMockModel({ grid: hallucinatedGrid, paletteRgb });
  try {
    const rejected = await gridFromRepairedImages(["mock://hallucinated"], {
      warped: "",
      cols,
      rows,
      grid: baseGrid,
      suspectMask: mask,
      repairScope: "local_guarded",
    });
    assert.equal(rejected.fellBack, true);
    assert.deepEqual(rejected.grid, baseGrid, "hallucinated draw must not touch draft");
    assert.deepEqual(rejected.changedCells, []);
  } finally {
    restoreBad();
  }

  // VLM Grid Patch (`applyGridPatches`) respects suspectMask, 1-based bounds, and allowedPaletteIds
  const patchRes = applyGridPatches(
    [
      { col: 5, row: 5, mardCode: "F5" }, // 1-based (5,5) -> index 4*10+4 = eyeL (suspect)
      { col: 3, row: 3, mardCode: "A5" }, // 1-based (3,3) -> locked cell -> skippedLocked
      { col: 0, row: 1, mardCode: "F5" }, // out of bounds -> skippedInvalid
      { col: 6, row: 5, mardCode: "ZZ99" }, // invalid code -> skippedInvalid
    ],
    {
      cols,
      rows,
      grid: baseGrid,
      allowedPaletteIds: [BLACK, F5],
      suspectMask: mask,
      repairScope: "local_guarded",
    },
  );
  assert.equal(patchRes.fellBack, false);
  assert.equal(patchRes.appliedCount, 1);
  assert.equal(patchRes.skippedLocked, 1);
  assert.equal(patchRes.skippedInvalid, 2);
  assert.equal(patchRes.grid[eyeL], F5);
  assert.equal(patchRes.grid[lockedTarget], BLACK);
  assert.deepEqual(patchRes.changedCells, [eyeL]);
});

test("AC-05: centered 12x12 subject on a 24x24 pegboard aligns back to [6..17, 6..17] without white-margin stretch, and localRepair honours allowedPaletteIds", async () => {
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
  const { gridFromRepairedImages, localRepair, paletteRgb } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  const cols = 24,
    rows = 24;
  const F5 = idx("F5");
  const A4 = idx("A4");
  const allowed = [BLACK, F5, A4];

  // Local scan has a 12x12 character at [6..17, 6..17] surrounded by legitimate empty pegs,
  // plus an out-of-pool stray colour RED inside the figure.
  const refGrid = new Array(cols * rows).fill(-1);
  for (let y = 6; y <= 17; y++) {
    for (let x = 6; x <= 17; x++) {
      refGrid[y * cols + x] = (x + y) % 2 === 0 ? BLACK : F5;
    }
  }
  refGrid[10 * cols + 10] = RED; // out-of-pool colour
  refGrid[11 * cols + 11] = -1; // interior hole

  // 1. localRepair maps out-of-pool RED into allowed `{H7, F5, A4}` and fills the interior hole
  const localOut = localRepair({
    warped: "",
    cols,
    rows,
    grid: refGrid,
    allowedPaletteIds: allowed,
  });
  const usedLocal = new Set(localOut.grid.filter((v) => v >= 0));
  for (const id of usedLocal) {
    assert.ok(allowed.includes(id), `localRepair leaked disallowed colour ${id}`);
  }
  assert.ok(localOut.grid[11 * cols + 11] >= 0, "interior hole should be filled");
  assert.ok(localOut.changedCells.length >= 2);

  // 2. Diffusion model returns a 512x512 white canvas where the 12x12 subject is drawn
  // with arbitrary model margins [80..416, 96..432] (shifted & scaled!).
  // Without subject-box alignment, autoTrimWhiteMargin would stretch those 12x12 beads to 24x24!
  const expectedModelSubject = new Array(cols * rows).fill(-1);
  for (let y = 6; y <= 17; y++) {
    for (let x = 6; x <= 17; x++) {
      expectedModelSubject[y * cols + x] = (x + y) % 2 === 0 ? BLACK : A4;
    }
  }
  const W = 512,
    H = 512;
  const xStart = 80,
    yStart = 96,
    boxSpan = 336; // 28px per cell for 12 cells
  const bitmap = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let sy = 0; sy < 12; sy++) {
    for (let sx = 0; sx < 12; sx++) {
      const id = expectedModelSubject[(6 + sy) * cols + (6 + sx)];
      // Sprinkle a slightly drifted red-ish pixel if needed — sampler must clamp to `allowed`
      const [r, g, b] = paletteRgb[id];
      const px0 = xStart + sx * 28 + 3;
      const py0 = yStart + sy * 28 + 3;
      for (let py = py0; py < py0 + 22; py++) {
        for (let px = px0; px < px0 + 22; px++) {
          const o = (py * W + px) * 4;
          bitmap[o] = r;
          bitmap[o + 1] = g;
          bitmap[o + 2] = b;
          bitmap[o + 3] = 255;
        }
      }
    }
  }

  const restore = installMockModel({ width: W, height: H, bitmap, paletteRgb });
  try {
    const out = await gridFromRepairedImages(["mock://centered-12x12"], {
      warped: "",
      cols,
      rows,
      grid: refGrid,
      allowedPaletteIds: allowed,
      repairScope: "full_redraw",
      baselineScore: 0,
    });
    assert.equal(out.fellBack, false, out.reason);
    // Every cell outside [6..17, 6..17] must remain empty (-1), and [6..17, 6..17] must match!
    assert.deepEqual(diffGridCells(out.grid, expectedModelSubject), []);
    for (const id of out.grid) {
      if (id >= 0) assert.ok(allowed.includes(id));
    }
  } finally {
    restore();
  }
});

test("scan-guard AC-02, AC-03, AC-04 & AC-05: enforceProtectedCells across all passes/modes, stray-proof subject box, stratified sampling, ruler spacing, and 12-colour budget projection", async () => {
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
    computeSubjectGridBox,
    computeRulerTicks,
    detectLockedPaletteConflicts,
    gridFromRepairedImages,
    localRepair,
    applyGridPatches,
    projectGridToPaletteBudget,
    sampleSuspectCellsStratified,
    repairScannedGrid: repairGridFull,
    paletteRgb,
  } = await import(
    "data:text/javascript;base64," +
      Buffer.from(repairFiles[0].contents).toString("base64")
  );

  // 1. AC-03: 9x9 protection invariant across localRepair, repairScannedGrid,
  //    gridFromRepairedImages, and applyGridPatches in BOTH local_guarded & full_redraw!
  const cols = 9,
    rows = 9;
  const A12 = idx("A12");
  const F15 = idx("F15");
  const A4 = idx("A4");
  const base9 = new Array(cols * rows).fill(-1);
  rect(base9, cols, 1, 1, 7, 7, A12);

  // Manual empty at (3,3) surrounded by 8 occupied neighbours (classic pinhole trap!)
  const manualEmptyIdx = 3 * cols + 3;
  base9[manualEmptyIdx] = -1;
  // Manual H7 colour anchor at (2,2), while allowedPaletteIds = [F15, A4] excludes H7!
  const manualAnchorIdx = 2 * cols + 2;
  base9[manualAnchorIdx] = BLACK;

  // Locked non-suspect cell at (6,6), suspect cell at (4,4)
  const lockedCleanIdx = 6 * cols + 6;
  const suspectTargetIdx = 4 * cols + 4;
  base9[lockedCleanIdx] = YELLOW;
  const mask9 = new Uint8Array(cols * rows);
  mask9[suspectTargetIdx] = 1;

  const manualEmptyCells = [manualEmptyIdx];
  const manualAnchors = [{ cellIndex: manualAnchorIdx, paletteId: BLACK }];
  const restrictiveAllowed = [F15, A4];

  const conflicts = detectLockedPaletteConflicts(
    manualAnchors,
    restrictiveAllowed,
  );
  assert.equal(conflicts.count, 1);
  assert.deepEqual(conflicts.codes, ["H7"]);

  for (const scope of ["local_guarded", "full_redraw"]) {
    // 1a. repairScannedGrid with strict 1-colour cap + fillNeighbours: 5
    const repDirect = repairGridFull(base9, cols, rows, paletteOklab, {
      maxColors: 1,
      strictMaxColors: true,
      fillNeighbours: 5,
      suspectMask: mask9,
      repairScope: scope,
      manualEmptyCells,
      manualAnchors,
    });
    assert.equal(
      repDirect.grid[manualEmptyIdx],
      -1,
      `repairScannedGrid (${scope}) must never fill manual empty cell`,
    );
    assert.equal(
      repDirect.grid[manualAnchorIdx],
      BLACK,
      `repairScannedGrid (${scope}) must never fold manual H7 anchor`,
    );
    if (scope === "local_guarded") {
      for (let i = 0; i < cols * rows; i++) {
        if (mask9[i] === 0) {
          assert.equal(
            repDirect.grid[i],
            base9[i],
            `repairScannedGrid local_guarded leaked on cell ${i}`,
          );
        }
      }
    }

    // 1b. localRepair with restrictive allowedPaletteIds [F15, A4] & maxColors: 1
    const locOut = localRepair({
      warped: "",
      cols,
      rows,
      grid: base9,
      allowedPaletteIds: restrictiveAllowed,
      maxColors: 1,
      suspectMask: mask9,
      repairScope: scope,
      manualEmptyCells,
      manualAnchors,
    });
    assert.equal(
      locOut.grid[manualEmptyIdx],
      -1,
      `localRepair (${scope}) must keep manual empty -1`,
    );
    assert.equal(
      locOut.grid[manualAnchorIdx],
      BLACK,
      `localRepair (${scope}) must never remap locked H7 into F15/A4`,
    );
    assert.equal(locOut.lockedConflicts?.count, 1);
    if (scope === "local_guarded") {
      assert.equal(
        locOut.grid[lockedCleanIdx],
        YELLOW,
        "localRepair local_guarded must not remap locked non-suspect cell",
      );
      for (let i = 0; i < cols * rows; i++) {
        if (mask9[i] === 0) assert.equal(locOut.grid[i], base9[i]);
      }
    }

    // 1c. gridFromRepairedImages attempting to fill (3,3) with A12 and overwrite (2,2) with F15
    const modelAttempt = base9.map((v, idxCell) => {
      if (idxCell === manualEmptyIdx) return A12;
      if (idxCell === manualAnchorIdx) return F15;
      if (idxCell === suspectTargetIdx) return A4;
      return v >= 0 ? F15 : -1;
    });
    const restore = installMockModel({ grid: modelAttempt, paletteRgb });
    try {
      const aiOut = await gridFromRepairedImages(["mock://overwrite-attempt"], {
        warped: "",
        cols,
        rows,
        grid: base9,
        allowedPaletteIds: restrictiveAllowed,
        maxColors: 2,
        suspectMask: mask9,
        repairScope: scope,
        manualEmptyCells,
        manualAnchors,
        baselineScore: 0,
      });
      assert.equal(aiOut.grid[manualEmptyIdx], -1);
      assert.equal(aiOut.grid[manualAnchorIdx], BLACK);
      if (scope === "local_guarded") {
        for (let i = 0; i < cols * rows; i++) {
          if (mask9[i] === 0) assert.equal(aiOut.grid[i], base9[i]);
        }
      }
    } finally {
      restore();
    }

    // 1d. applyGridPatches attempting to overwrite manual locks & locked non-suspects
    const patchOut = applyGridPatches(
      [
        { col: 4, row: 4, mardCode: "F15" }, // (3,3) 0-based -> manualEmptyIdx -> must skip!
        { col: 3, row: 3, mardCode: "F15" }, // (2,2) 0-based -> manualAnchorIdx -> must skip!
        { col: 5, row: 5, mardCode: "A4" }, // (4,4) 0-based -> suspectTargetIdx -> should apply!
      ],
      {
        cols,
        rows,
        grid: base9,
        allowedPaletteIds: restrictiveAllowed,
        suspectMask: mask9,
        repairScope: scope,
        manualEmptyCells,
        manualAnchors,
      },
    );
    assert.equal(patchOut.grid[manualEmptyIdx], -1);
    assert.equal(patchOut.grid[manualAnchorIdx], BLACK);
    assert.equal(patchOut.grid[suspectTargetIdx], A4);
    assert.equal(patchOut.skippedLocked, 2);
  }

  // 2. AC-02: 24x24 centered [6..17, 6..17] subject with isolated edge noise at (0,0) & (23,23)
  const c24 = 24,
    r24 = 24;
  const noisyRef = new Array(c24 * r24).fill(-1);
  for (let y = 6; y <= 17; y++) {
    for (let x = 6; x <= 17; x++) {
      noisyRef[y * c24 + x] = (x + y) % 2 === 0 ? BLACK : F15;
    }
  }
  noisyRef[0] = YELLOW; // isolated corner glare noise!
  noisyRef[23 * c24 + 23] = YELLOW; // opposite corner glare noise!

  const cleanBox = computeSubjectGridBox(noisyRef, c24, r24, {
    ignoreIsolatedStrays: true,
  });
  assert.deepEqual(cleanBox, { minCol: 6, minRow: 6, maxCol: 17, maxRow: 17 });

  // 3. AC-04: Stratified 8x8 bucket sampling covers upper & lower halves evenly (>= 35% each)
  const bigCols = 40,
    bigRows = 60;
  const coreSuspects = [];
  const allSuspects = [];
  for (let y = 0; y < bigRows; y++) {
    for (let x = 0; x < bigCols; x += 3) {
      const idxCell = y * bigCols + x;
      allSuspects.push(idxCell);
      if (x % 6 === 0) coreSuspects.push(idxCell);
    }
  }
  assert.ok(allSuspects.length > 600);
  const sampled = sampleSuspectCellsStratified({
    coreCells: coreSuspects,
    suspectCells: allSuspects,
    cols: bigCols,
    rows: bigRows,
    limit: 240,
  });
  assert.equal(sampled.length, 240);
  assert.equal(new Set(sampled).size, 240);
  const lowerHalfCount = sampled.filter(
    (idxCell) => Math.floor(idxCell / bigCols) >= bigRows / 2,
  ).length;
  const upperHalfCount = sampled.length - lowerHalfCount;
  assert.ok(
    lowerHalfCount >= 240 * 0.35 && upperHalfCount >= 240 * 0.35,
    `expected balanced upper/lower coverage, got upper=${upperHalfCount} lower=${lowerHalfCount}`,
  );

  // Ruler tick spacing never overlaps on dense boards (e.g. 98 cols at 9px/cell)
  const ticks98 = computeRulerTicks(98, 9);
  assert.equal(ticks98[0], 1);
  assert.equal(ticks98.at(-1), 98);
  for (let k = 1; k < ticks98.length; k++) {
    assert.ok(
      (ticks98[k] - ticks98[k - 1]) * 9 >= 12,
      `ruler ticks ${ticks98[k - 1]} and ${ticks98[k]} sit too close`,
    );
  }

  // 4. AC-05: projectGridToPaletteBudget maps 13th colour into 12-colour budget while preserving manual anchors
  const base12 = Array.from({ length: 16 }, (_, i) => i % 12);
  const cand13 = base12.slice();
  cand13[14] = 25; // 13th colour
  cand13[15] = BLACK; // manual anchor
  const projected12 = projectGridToPaletteBudget(cand13, base12, 12, {
    cols: 4,
    rows: 4,
    manualAnchors: [{ cellIndex: 15, paletteId: BLACK }],
  });
  assert.equal(projected12[15], BLACK);
  assert.ok(new Set(projected12.filter((v) => v >= 0)).size <= 12);
});
