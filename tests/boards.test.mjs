import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
  entryPoints: ["src/storage/boards.ts"],
  bundle: true,
  write: false,
  format: "esm",
});
const { boards, retain, adjust } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

test("boards split row-major with clipped edge boards", () => {
  const w = 3,
    h = 3,
    b = boards(w, h, 2, 2);
  assert.equal(b.length, 4);
  assert.deepEqual(b[0], [0, 1, 3, 4]);
  assert.deepEqual(b[1], [2, 5]);
  assert.deepEqual(b[2], [6, 7]);
  assert.deepEqual(b[3], [8]);
  const seen = b.flat().sort((x, y) => x - y);
  assert.deepEqual(seen, [...Array(w * h).keys()]);
});

test("boards tile exactly for non-dividing sizes", () => {
  for (const [w, h, bw, bh] of [
    [7, 5, 3, 2],
    [10, 1, 4, 4],
    [1, 9, 1, 2],
  ]) {
    const all = boards(w, h, bw, bh).flat();
    assert.equal(all.length, w * h);
    assert.deepEqual(
      all.slice().sort((x, y) => x - y),
      [...Array(w * h).keys()],
    );
  }
  assert.deepEqual(boards(2, 2, 2, 2), [[0, 1, 2, 3]]);
  assert.throws(() => boards(0, 2, 1, 1));
  assert.throws(() => boards(2, 2, 0, 1));
  assert.throws(() => boards(2, 2, 1.5, 1));
});

test("retain keeps only unchanged non-empty completions", () => {
  const before = [1, 2, -1, 3, 2, 0];
  const after = [1, 5, -1, -1, 2, 0];
  assert.deepEqual(retain([0, 1, 2, 3, 4, 5], before, after), [0, 4, 5]);
  assert.deepEqual(retain([], before, after), []);
  assert.deepEqual(retain([2, 3], before, after), []);
  assert.deepEqual(retain([0, -1, 99], before, after), [0]);
});

test("adjust applies deltas without mutating inputs", () => {
  const stock = { A: 5, B: 0 };
  const delta = { A: -2, B: 3, C: 1 };
  const out = adjust(stock, delta);
  assert.deepEqual(out, { A: 3, B: 3, C: 1 });
  assert.deepEqual(stock, { A: 5, B: 0 });
  assert.deepEqual(delta, { A: -2, B: 3, C: 1 });
  out.A = 99;
  assert.equal(stock.A, 5);
});

test("adjust rejects negative results and non-integers", () => {
  assert.throws(() => adjust({ A: 1 }, { A: -2 }), RangeError);
  assert.throws(() => adjust({ A: 1 }, { A: 0.5 }), RangeError);
  assert.throws(() => adjust({ A: 1.5 }, { A: 1 }), RangeError);
  assert.throws(
    () => adjust({}, { A: Number.MAX_SAFE_INTEGER + 2 }),
    RangeError,
  );
  assert.deepEqual(adjust({}, { A: 0 }), { A: 0 });
  assert.deepEqual(adjust({ A: 2 }, {}), { A: 2 });
});
