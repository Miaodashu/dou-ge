import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
const {
  outputFiles: [{ text: code }],
} = await build({
  entryPoints: ["src/algorithm/size-advice.ts"],
  bundle: true,
  write: false,
  format: "esm",
});
const { sizeTrials, chartComparison, chooseSize } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const palette = ["#0b0b0b", "#ffffff", "#e1ae61"];
const chart = (w, h, fn) => ({
  w,
  h,
  grid: Array.from({ length: w * h }, (_, i) => fn(i % w, Math.floor(i / w))),
});
const compare = chartComparison(palette);
const scored = (get, ...charts) =>
  charts.map((chart) => ({ ...chart, metrics: get(chart) }));
test("size options keep orientation and do not propose illegal rectangular pendants", () => {
  const p = sizeTrials({ w: 18, h: 31 }, true);
  assert.ok(p.sizes.length >= 2);
  assert.ok(
    p.sizes.every(
      ({ w, h }) =>
        w >= 16 && h <= 36 && w < h && Math.abs(w / h - 18 / 31) <= 1 / h,
    ),
  );
  const extreme = sizeTrials({ w: 36, h: 16 }, true);
  assert.deepEqual(extreme.sizes, [{ w: 36, h: 16 }]);
  assert.equal(sizeTrials({ w: 128, h: 128 }, false).reference.w, 112);
});
test("solid artwork recommends the smallest equivalent chart", () => {
  const get = compare(chart(48, 48, () => 1));
  const choices = chooseSize(
    scored(
      get,
      chart(16, 16, () => 1),
      chart(24, 24, () => 1),
      chart(36, 36, () => 1),
    ),
  );
  assert.equal(choices.recommended.w, 16);
  assert.equal(choices.meetsFloor, true);
  assert.equal(choices.recommended.metrics.details, null);
});
test("compact chart losing a distinct accent is not called equivalent", () => {
  const ref = chart(48, 48, (x, y) =>
    x >= 22 && x < 26 && y >= 12 && y < 36 ? 0 : 1,
  );
  const get = compare(ref);
  const flat = chart(16, 16, () => 1),
    intact = chart(24, 24, (x, y) =>
      x >= 11 && x < 13 && y >= 6 && y < 18 ? 0 : 1,
    );
  const choices = chooseSize(scored(get, flat, intact));
  assert.equal(choices.recommended.w, 24);
  assert.equal(choices.detail.w, 24);
  assert.equal(choices.compact.w, 16);
  assert.equal(choices.recommended.metrics.details, 1);
});
test("blank references and weak candidates never display a passing recommendation", () => {
  assert.equal(compare(chart(4, 4, () => -1)), null);
  const get = compare(chart(48, 48, (x, y) => (x < 24 && y < 24 ? 1 : -1)));
  const guesses = scored(
    get,
    chart(16, 16, () => -1),
    chart(20, 20, () => 1),
  );
  assert.equal(chooseSize(guesses).meetsFloor, false);
  assert.equal(chooseSize(guesses).recommended.metrics.silhouette, 0.25);
});

function lobes(w, join) {
  return chart(w, w, (col, row) => {
    const x = ((col + 0.5) * 48) / w,
      y = ((row + 0.5) * 48) / w;
    return (y >= 6 && y < 42 && (x < 18 || x >= 24)) ||
      (join && x >= 18 && x < 24 && y >= 21 && y < 27)
      ? 0
      : -1;
  });
}
test("single-piece recommendation rules out a visually similar chart with a lost bridge", () => {
  const trials = scored(
    compare(lobes(48, true)),
    lobes(16, false),
    lobes(24, true),
  );
  assert.equal(chooseSize(trials).recommended.w, 16);
  const choices = chooseSize(trials, { singlePiece: true });
  assert.equal(choices.recommended.w, 24);
  assert.equal(choices.compact.w, 16);
  assert.equal(choices.meetsFloor, true);
});
test("intentional two-piece designs keep their visual recommendation unless single-piece is requested", () => {
  const trials = scored(
    compare(lobes(48, false)),
    lobes(16, false),
    lobes(24, false),
  );
  const multipart = chooseSize(trials);
  assert.equal(multipart.recommended.w, 16);
  assert.equal(multipart.meetsFloor, true);
  const single = chooseSize(trials, { singlePiece: true });
  assert.equal(single.recommended, null);
  assert.equal(single.meetsFloor, false);
  assert.equal(single.compact.w, 16);
});
test("single-piece eligibility counts a loose bead and preserves the visual floor", () => {
  const ref = lobes(48, true);
  const detached = lobes(16, true);
  detached.grid[0] = 0;
  const lowQuality = chart(24, 24, (x, y) => (x < 4 && y < 4 ? 0 : -1));
  const choices = chooseSize(scored(compare(ref), detached, lowQuality), {
    singlePiece: true,
  });
  assert.equal(choices.recommended.w, 24);
  assert.equal(choices.meetsFloor, false);
  assert.equal(choices.compact.w, 16);
});
