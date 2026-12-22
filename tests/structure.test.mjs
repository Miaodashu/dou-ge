import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './structure';export * from './pendant';export * from './pendant-print'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { structure, connectShort, focusFrame, pendantPrint } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

// Rows of "X"/"." become a grid of `value`/ -1 with the row length as width.
const read = (rows, value = 0) => {
  const w = rows[0].length;
  return structure(
    rows
      .join("")
      .split("")
      .map((c) => (c === "X" ? value : -1)),
    w,
  );
};

// Brute-force oracle: label blocks, remove one cell, count the pieces of its
// own block that keep two or more cells.
const oracle = (grid, w) => {
  const n = grid.length;
  const label = new Int32Array(n).fill(-1);
  let count = 0;
  for (let start = 0; start < n; start++) {
    if (label[start] >= 0 || grid[start] < 0) continue;
    const stack = [start];
    label[start] = count;
    while (stack.length) {
      const i = stack.pop();
      const x = i % w;
      for (const j of [
        x > 0 ? i - 1 : -1,
        x + 1 < w ? i + 1 : -1,
        i - w,
        i + w,
      ])
        if (j >= 0 && j < n && label[j] < 0 && grid[j] >= 0) {
          label[j] = count;
          stack.push(j);
        }
    }
    count++;
  }
  const weak = [];
  for (let cut = 0; cut < n; cut++) {
    if (grid[cut] < 0) continue;
    const seen = new Set([cut]);
    let big = 0;
    for (let start = 0; start < n; start++) {
      if (seen.has(start) || label[start] !== label[cut]) continue;
      const stack = [start];
      seen.add(start);
      let size = 0;
      while (stack.length) {
        const i = stack.pop();
        size++;
        const x = i % w;
        for (const j of [
          x > 0 ? i - 1 : -1,
          x + 1 < w ? i + 1 : -1,
          i - w,
          i + w,
        ])
          if (j >= 0 && j < n && !seen.has(j) && label[j] === label[cut]) {
            seen.add(j);
            stack.push(j);
          }
      }
      if (size >= 2) big++;
    }
    if (big >= 2) weak.push(cut);
  }
  return weak;
};

test("degenerate input returns the documented empty shape", () => {
  assert.deepEqual(structure([], 5), { parts: [], weak: [] });
  assert.deepEqual(read(["...", "..."]), { parts: [], weak: [] });
  assert.deepEqual(structure([0], 4), { parts: [], weak: [] });
  assert.deepEqual(structure([0], 0), { parts: [], weak: [] });
});

test("parts use four neighbours, treat every value but -1 as occupied and sort stably", () => {
  assert.deepEqual(read(["XX..", "....", "..XX"]).parts, [
    [0, 1],
    [10, 11],
  ]);
  assert.deepEqual(read(["XXX..", "XXX..", "...XX"]).parts, [
    [0, 1, 2, 5, 6, 7],
    [13, 14],
  ]);
  assert.deepEqual(read([".X.", "X.X", ".X."]).parts, [[1], [3], [5], [7]]);
  assert.deepEqual(read(["XX.", "X.X"], 7).parts, [[0, 1, 3], [5]]);
  // Diagonal touching must not merge.
  assert.deepEqual(read(["X.", ".X"]).parts, [[0], [3]]);
});

test("solid blocks and rings have no weak joint, a long thin run does", () => {
  assert.deepEqual(read(["XX", "XX"]), { parts: [[0, 1, 2, 3]], weak: [] });
  assert.deepEqual(read(["XXX", "XXX", "XXX"]).weak, []);
  assert.deepEqual(read(["XXX", "X.X", "XXX"]).weak, []);
  assert.deepEqual(read(["XXXXX"]).weak, [2]);
  assert.deepEqual(read(["XXXX"]).weak, []);
  assert.deepEqual(read(["XX"]).weak, []);
  // Vertical single line inside a 2-wide, 5-tall grid: only the middle joint.
  assert.deepEqual(read(["X.", "X.", "X.", "X.", "X."]).weak, [4]);
});

test("a cross is weak only at its centre", () => {
  const rows = ["..X..", "..X..", "XXXXX", "..X..", "..X.."];
  const s = read(rows);
  assert.deepEqual(s.parts, [[2, 7, 10, 11, 12, 13, 14, 17, 22]]);
  assert.deepEqual(s.weak, [12]);
});

test("weak joints match the plain remove-and-count definition on awkward shapes", () => {
  const cases = [
    ["..X..", "..X..", "XXXXX", "..X..", "..X.."],
    ["XX.XX", "XXXXX", "XX.XX"],
    ["XXXX", "..X."],
    ["XX.XX", "XXXXX"],
    ["XXX.X", "X...X", "X.X.X"],
    [".XX.", "XXXX", "XX..", ".X.."],
  ];
  for (const rows of cases) {
    const w = rows[0].length;
    const grid = rows
      .join("")
      .split("")
      .map((c) => (c === "X" ? 2 : -1));
    const s = structure(grid, w);
    assert.deepEqual(s.weak, oracle(grid, w), rows.join("/"));
    assert.deepEqual(
      s.weak,
      [...s.weak].sort((a, b) => a - b),
    );
  }
});

test("parts cover every occupied cell exactly once and stay ordered", () => {
  const grid = Array.from({ length: 12 * 12 }, (_, i) =>
    i % 7 === 3 ? -1 : i % 5,
  );
  const s = structure(grid, 12);
  const flat = s.parts.flat().sort((a, b) => a - b);
  const occupied = grid.flatMap((v, i) => (v < 0 ? [] : [i]));
  assert.deepEqual(flat, occupied);
  for (let i = 1; i < s.parts.length; i++) {
    assert.ok(
      s.parts[i - 1].length > s.parts[i].length ||
        (s.parts[i - 1].length === s.parts[i].length &&
          s.parts[i - 1][0] < s.parts[i][0]),
    );
  }
});

test("largest supported grid stays one part, caps oversize input and never mutates", () => {
  const w = 36,
    grid = Array(w * w).fill(0),
    before = grid.slice();
  const s = structure(grid, w);
  assert.equal(s.parts.length, 1);
  assert.equal(s.parts[0].length, w * w);
  assert.equal(s.parts[0][0], 0);
  assert.equal(s.parts[0][w * w - 1], w * w - 1);
  assert.deepEqual(s.weak, []);
  assert.deepEqual(grid, before);
  assert.equal(structure(Array(w * 40).fill(0), w).parts[0].length, w * w);
});

test("portrait boards keep all lower rows and compute cuts per part", () => {
  assert.deepEqual(read(["X.", "X.", "X.", "X.", "X."]), {
    parts: [[0, 2, 4, 6, 8]],
    weak: [4],
  });
  let seed = 3;
  for (let i = 0; i < 70; i++) {
    const w = 3 + (i % 7);
    const grid = Array.from({ length: w * (3 + (i % 5)) }, () =>
      (seed = (seed * 16807) % 2147483647) % 3 ? 1 : -1,
    );
    assert.deepEqual(structure(grid, w).weak, oracle(grid, w));
  }
});
test("short connections preserve original colours, locks and wide gaps", () => {
  const g = [3, -1, -1, 2, -1, -1, -1, 3];
  assert.deepEqual(connectShort(g, 8, []), [3, 3, 3, 2, -1, -1, -1, 3]);
  assert.deepEqual(connectShort(g, 8, [1]), g);
  assert.deepEqual(g, [3, -1, -1, 2, -1, -1, -1, 3]);
  const crop = focusFrame(
    [0, 1, -1, -1, 1, 0, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1],
    4,
    4,
    1,
  );
  assert(crop.zoom > 1 && crop.x < 0.5 && crop.y < 0.5);
});

test("printable pendant pairs exact grids, marks both risks, and rejects invalid input", () => {
  const base = Array(16 * 16).fill(-1);
  for (let i = 0; i < 5; i++) base[i] = 0;
  base[22] = 0;
  const candidate = base.slice();
  candidate[22] = -1;
  const report = pendantPrint(base, candidate, 16, 16, ["#123abc"]);
  assert.match(report, /基线（精细像素化）/);
  assert.match(report, /候选（小挂件）/);
  assert.equal((report.match(/viewBox="0 0 16 16"/g) ?? []).length, 2);
  assert.match(report, /分离豆：R2C7/);
  assert.match(report, /细连接：R1C3/);
  assert.match(report, /分离豆：无/);
  assert.match(report, /不是 1:1 模板/);
  assert.throws(() =>
    pendantPrint(base, candidate.slice(1), 16, 16, ["#123abc"]),
  );
});

test("print identifies white beads separately from empty white cells", () => {
  const grid = Array(16 * 16).fill(-1);
  grid[0] = 0;
  const report = pendantPrint(grid, grid, 16, 16, ["#FFFFFF"]);
  assert.match(report, /小方框，区别于留空/);
  assert.equal((report.match(/width="\.52" height="\.52"/g) ?? []).length, 2);
  assert.match(report, /x="0\.24" y="0\.24"/);
  assert.doesNotMatch(report, /x="1\.24" y="0\.24"/);
});

test("two-argument calls keep the historical w > 36 contract", () => {
  const grid = Array(52 * 52).fill(1);
  const legacy = structure(grid, 52);
  assert.deepEqual(legacy, { parts: [], weak: [] });
  const wide = structure(grid, 52, 128);
  assert.equal(wide.parts.length, 1);
  assert.equal(wide.parts[0].length, 52 * 52);
  assert.equal(wide.weak.length, 0);
});

test("structure never clips rows when maxDim allows the board", () => {
  const w = 52,
    h = 52;
  const grid = Array(w * h).fill(-1);
  grid[0] = 1;
  grid[w * h - 1] = 1;
  const s = structure(grid, w, 128);
  assert.equal(s.parts.length, 2);
  assert.deepEqual(
    s.parts.map((p) => p.length),
    [1, 1],
  );
  assert.deepEqual(s.parts[0], [0]);
  assert.deepEqual(s.parts[1], [w * h - 1]);
});

test("deep serpentine chains do not overflow the stack", () => {
  // A 128-wide board filled as one snaking path: 16,384 cells in a single
  // four-connected component, far deeper than the default recursion limit.
  const w = 128,
    h = 128;
  const grid = Array(w * h).fill(-1);
  let n = 0;
  for (let y = 0; y < h; y++) {
    if (y % 2 === 0)
      for (let x = 0; x < w; x++) grid[y * w + x] = (n++ % 5) + 1;
    else for (let x = w - 1; x >= 0; x--) grid[y * w + x] = (n++ % 5) + 1;
  }
  assert.equal(n, w * h);
  const started = performance.now();
  const s = structure(grid, w, 128);
  const elapsed = performance.now() - started;
  assert.equal(s.parts.length, 1);
  assert.equal(s.parts[0].length, w * h);
  assert.equal(s.weak.length, 0);
  assert.ok(elapsed < 5000, `took ${elapsed.toFixed(1)}ms`);
});

test("articulation points stay exact on a large board", () => {
  // Two blocks joined through a one-cell gate. Cutting the gate separates the
  // halves, and each gate shoulder is the only way out of its own side, so all
  // three cells are articulation points of the combined component.
  const w = 81,
    h = 40;
  const grid = Array(w * h).fill(-1);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) if (x !== 40) grid[y * w + x] = 1;
  grid[20 * w + 40] = 1;
  const s = structure(grid, w, 128);
  assert.equal(s.parts.length, 1);
  assert.deepEqual(s.weak, [20 * w + 39, 20 * w + 40, 20 * w + 41]);
});

test("maxDim is ignored when it is not a positive integer", () => {
  const grid = Array(40 * 40).fill(1);
  assert.deepEqual(structure(grid, 40, 0), { parts: [], weak: [] });
  assert.deepEqual(structure(grid, 40, -1), { parts: [], weak: [] });
  assert.equal(structure(grid, 40, 64).parts.length, 1);
});
