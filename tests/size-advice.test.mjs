import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { transform } from "esbuild";
const { code } = await transform(
  readFileSync("src/algorithm/size-advice.ts", "utf8"),
  { loader: "ts", format: "esm" },
);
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
