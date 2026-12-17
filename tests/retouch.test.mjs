import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './retouch'; export * from './smart'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { retouch, selection, sample, suggest, scale, pairs } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const codes = Object.keys(JSON.parse(readFileSync(new URL("../src/assets/palette.json", import.meta.url))));
const [ink, shade, skin, white] = ["H7", "H16", "G1", "H1"].map((key) =>
  codes.indexOf(key),
);
test("nudge uses snapshot, clips to reverse drag selection and leaves exterior empty", () => {
  const grid = [-1, skin, ink, skin, -1, ink, white, ink, skin, skin];
  const area = selection(3, 1, 5);
  const after = retouch(grid, 5, area, { kind: "五官微移", dx: 1, dy: 0 });
  assert.deepEqual(after, [-1, skin, skin, ink, -1, ...grid.slice(5)]);
  assert.equal(grid[2], ink);
});
test("clean isolated near-colors, preserve highlights, holes, strokes and edits", () => {
  const grid = Array(25).fill(ink),
    area = selection(0, 24, 5),
    op = { kind: "净化杂色", strength: 55 };
  const clean = (g, protect) => retouch(g, 5, area, op, protect);
  const dot = grid.with(12, shade);
  assert.deepEqual(clean(dot), grid);
  assert.deepEqual(clean(dot, grid), dot);
  for (const g of [
    grid.with(12, white),
    dot.with(13, -1),
    dot.with(7, shade).with(17, shade),
  ])
    assert.deepEqual(clean(g), g);
});
test("borrow and replace respect region and manual locks", () => {
  const grid = [skin, ink, ink, skin],
    area = selection(1, 2, 4);
  assert.deepEqual(
    retouch(
      grid,
      4,
      area,
      { kind: "借用方案", source: [ink, -1, white, ink] },
      grid.with(2, skin),
    ),
    [skin, -1, ink, skin],
  );
  assert.deepEqual(
    retouch(grid, 4, selection(2, 3, 4), {
      kind: "局部换色",
      from: ink,
      to: shade,
    }),
    [skin, ink, shade, skin],
  );
});
test("original guides a displaced dark feature and no shift happens without evidence", () => {
  const w = 7,
    g = Array(49).fill(skin);
  g[23] = ink;
  const data = new Uint8ClampedArray(w * w * scale * scale * 4).fill(255);
  for (let j = 0; j < scale; j++)
    for (let i = 0; i < scale; i++)
      data.set(
        [0, 0, 0, 255],
        4 * ((3 * scale + j) * w * scale + 3 * scale + i),
      );
  const ref = sample(data, w, w);
  const moves = suggest(g, w, ref, 55).filter((p) => p.kind === "五官校正");
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].changes, [
    [24, ink],
    [23, skin],
  ]);
  assert.deepEqual(suggest(g, w, undefined, 55), []);
  assert.equal(g[23], ink);
});
test("only bridge an ink-supported gap, never an empty cell or highlight", () => {
  const g = Array(25).fill(skin);
  g[11] = g[13] = ink;
  const ref = g.map((x, i) => ({
    coverage: 1,
    ink: x === ink || i === 12 ? 1 : 0,
    light: 0,
    mean: [0, 0, 0],
  }));
  const bridge = (grid) =>
    suggest(grid, 5, ref, 55).filter((p) => p.kind === "修补断线");
  assert.deepEqual(bridge(g)[0].changes, [[12, ink]]);
  assert.equal(bridge(g.with(12, -1)).length, 0);
  ref[12].light = 1;
  assert.equal(bridge(g).length, 0);
});
test("neutral dark merge is suggested separately without changing drawing", () => {
  const a = codes.indexOf("G17"),
    b = codes.indexOf("H5"),
    g = [a, a, a, b];
  assert.deepEqual(
    pairs(g, 2).map((p) => [p.from, p.to]),
    [[a, b]],
  );
  assert.equal(g[0], a);
});
test("color cast correction depends on reference chroma, not just palette codes", () => {
  const a = codes.indexOf("G17"),
    b = codes.indexOf("H5"),
    g = [a, a, a, b];
  const ref = g.map(() => ({
    coverage: 1,
    ink: 1,
    light: 0,
    mean: [75, 74, 72],
  }));
  ref[1].mean = [118, 85, 78];
  const fixes = suggest(g, 2, ref, 55).filter((p) => p.kind === "暗部偏色");
  assert.deepEqual(
    fixes.flatMap((p) => p.changes),
    [
      [0, b],
      [2, b],
    ],
  );
});
