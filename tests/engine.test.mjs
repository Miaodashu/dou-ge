import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
const self = {
  postMessage(v) {
    this.result = v;
  },
};
const path =
  "dist/assets/" +
  readdirSync("dist/assets").find((s) => s.startsWith("engine-"));
vm.runInNewContext(readFileSync(path, "utf8"), { self });
function run(w, h, max, fn) {
  const pixels = new Uint8ClampedArray(w * h * 144);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(fn(i / 4), i);
  self.onmessage({ data: { w, h, max, pixels, ink: 65 } });
  return self.result;
}
test("transparent padding is not white", () => {
  for (const g of run(2, 1, 12, (i) => [255, 255, 255, i % 12 < 6 ? 255 : 0])) {
    assert.ok(g[0] >= 0);
    assert.equal(g[1], -1);
  }
});
test("off-centre dark stroke survives only in line mode vs majority and center", () => {
  const [center, , main, line] = run(1, 1, 12, (i) =>
    i % 6 < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255],
  );
  assert.equal(center[0], main[0]);
  assert.notEqual(main[0], line[0]);
});
test("all modes respect the chosen dimensions, code range and cap", () => {
  for (const [w, h] of [
    [30, 30],
    [19, 24],
    [128, 128],
  ]) {
    const grids = run(w, h, 9, (i) => [
      i % 256,
      Math.floor(i / 90) % 256,
      70,
      255,
    ]);
    assert.equal(grids.length, 4);
    for (const g of grids) {
      assert.equal(g.length, w * h);
      assert.ok(new Set(g).size <= 9);
      assert.ok(g.every((x) => x >= 0 && x < 221));
    }
  }
});
function comic(size, remove, fn, max = 12) {
  const detail = new Uint8ClampedArray(size * size * 1024);
  for (let i = 0; i < detail.length / 4; i++) {
    const rgb = fn(i % (size * 16), Math.floor(i / (size * 16)));
    detail.set([...rgb, 255], i * 4);
  }
  self.onmessage({
    data: {
      detail,
      remove,
      pixels: new Uint8ClampedArray(size * size * 144),
      w: size,
      h: size,
      ink: 65,
      max,
    },
  });
  return self.result[3];
}
test("cartoon mask keeps enclosed whites, warm skin and pale clothing", () => {
  const white = [252, 252, 252];
  const g = comic(5, true, (x, y) => {
    const d = Math.max(Math.abs((x >> 4) - 2), Math.abs((y >> 4) - 2));
    return d === 1 ? [21, 21, 21] : white;
  });
  assert.equal(g[0], -1);
  assert.ok(g[12] >= 0 && g[12] !== g[11]);
  assert.ok(comic(5, false, () => white).every((x) => x >= 0));
  for (const color of [
    [252, 243, 232],
    [237, 237, 237],
  ])
    assert.ok(comic(5, true, () => color).every((x) => x >= 0));
});
test("thin mixed shades form a continuous stroke with limited palette", () => {
  const g = comic(
    5,
    true,
    (x, y) =>
      x === 39 || x === 40 ? [y % 65, y % 65, y % 65] : [252, 252, 252],
    2,
  );
  assert.equal(g.filter((x) => x >= 0).length, 5);
  for (let y = 0; y < 5; y++) assert.ok(g[y * 5 + 2] >= 0);
  assert.ok(new Set(g.filter((x) => x >= 0)).size <= 2);
});
test("contrast and ridge passes keep blanks, palette cap and a continuous fine line", () => {
  comic(
    7,
    true,
    (x, y) =>
      x === 55 || x === 56
        ? [10, 10, 10]
        : x < 16
          ? [255, 255, 255]
          : [255, 235, 211],
    2,
  );
  assert.equal(self.result.length, 9);
  for (const g of self.result.slice(4)) {
    assert.equal(g.length, 49);
    assert.ok(new Set(g.filter((x) => x >= 0)).size <= 2);
    for (let y = 0; y < 7; y++) assert.equal(g[y * 7], -1);
  }
  const f = self.result[5];
  for (let y = 0; y < 7; y++) assert.notEqual(f[y * 7 + 3], f[y * 7 + 4]);
});
test("three designs preserve the same frame and produce different results for outlined artwork", () => {
  comic(9, true, (x, y) =>
    x < 16 || x >= 128 || y < 16 || y >= 128
      ? [255, 255, 255]
      : x === 71 || x === 72
        ? [5, 5, 5]
        : [254, 190, 100],
  );
  const designs = self.result.slice(6);
  assert.equal(designs.length, 3);
  for (const g of designs) {
    assert.equal(g.length, 81);
    assert.equal(g[0], -1);
    assert.ok(g[40] >= 0);
  }
  assert.equal(new Set(designs.map((g) => g.join())).size, 3);
});
test("changing color cap reuses samples with exactly the full output", () => {
  const w = 30,
    h = 30,
    detail = new Uint8ClampedArray(w * h * 1024);
  for (let i = 0; i < detail.length; i += 4)
    detail.set([(i >> 6) % 256, (i >> 9) % 256, (i >> 7) % 256, 255], i);
  const data = {
    pixels: new Uint8ClampedArray(w * h * 144),
    w,
    h,
    detail,
    ink: 65,
    remove: true,
    max: 12,
  };
  self.onmessage({ data });
  for (const max of [4, 18, 8]) {
    self.onmessage({ data: { reuse: true, w, h, max } });
    const fast = self.result;
    self.onmessage({ data: { ...data, max } });
    assert.deepEqual(fast, self.result);
  }
});
test("ink and refinement caches equal cold computation, including after replacement", () => {
  const w = 17,
    h = 23;
  const detail = new Uint8ClampedArray(w * h * 1024),
    pixels = new Uint8ClampedArray(w * h * 144);
  for (const array of [detail, pixels])
    for (let j = 0; j < array.length; j += 4) {
      const tone = j % 43 < 6 ? 15 : j % 7 < 4 ? 252 : 180;
      array.set([tone, tone, tone, 255], j);
    }
  const input = { w, h, detail, pixels, remove: true, max: 12, ink: 65 };
  self.onmessage({ data: input });
  for (const options of [
    { ink: 5 },
    { ink: 98, outline: false },
    { ink: 98, outline: false, shadows: false },
    { ink: 65, shadows: true, max: 6 },
  ]) {
    self.onmessage({ data: { w, h, max: 12, reuse: true, ...options } });
    const cached = self.result;
    self.onmessage({ data: { ...input, ...options } });
    assert.deepEqual(cached, self.result);
  }
});
test("shadow simplification removes isolated neutral speckles and leaves eyes alone", () => {
  comic(11, true, (x, y) => {
    const a = x >> 4,
      b = y >> 4;
    if (a === 4 && b === 6) return [180, 180, 180];
    if (a === 5 && b === 3) return [255, 255, 255];
    if (Math.max(Math.abs(a - 5), Math.abs(b - 3)) === 1) return [12, 12, 12];
    return [239, 237, 238];
  });
  const grid = self.result[7];
  assert.equal(grid[70], grid[71]);
  assert.notEqual(grid[38], grid[37]);
  self.onmessage({
    data: { reuse: true, w: 11, h: 11, max: 12, ink: 65, shadows: false },
  });
  assert.notEqual(self.result[7][70], self.result[7][71]);
});
test("local refinement preserves holes, highlights, palette and other modes and can be undone", () => {
  const w = 13;
  comic(w, true, (x, y) => {
    const a = x >> 4,
      b = y >> 4;
    if (a < 2 || b < 2 || a > 10 || b > 10 || (a === 6 && b === 6))
      return [255, 255, 255];
    if (b === 3) return [1, 1, 1];
    return [44, 44, 44];
  });
  const before = self.result;
  const data = { reuse: true, w, h: w, max: 12, ink: 65 };
  self.onmessage({ data: { ...data, local: true } });
  const after = self.result;
  assert.notDeepEqual(before[7], after[7]);
  const used = new Set(before[7]);
  for (const [i, id] of after[7].entries()) {
    assert.equal(id < 0, before[7][i] < 0);
    assert.ok(used.has(id));
  }
  assert.equal(after[7][6 * w + 6], before[7][6 * w + 6]);
  for (let i = 0; i < before.length; i++)
    if (i !== 7) assert.deepEqual(before[i], after[i]);
  self.onmessage({ data });
  assert.deepEqual(self.result, before);
});

test("pendant uses a separate bounded grid and never changes normal modes on reuse", () => {
  const w = 20,
    h = 16,
    max = 8,
    ink = 65;
  const detail = new Uint8ClampedArray(w * h * 1024);
  for (let j = 0; j < detail.length; j += 4) {
    const x = (j / 4) % (w * 16),
      y = Math.floor(j / 4 / (w * 16));
    const dark = (x - 128) ** 2 + (y - 110) ** 2 < 120;
    detail.set(
      x < 30 ? [0, 0, 0, 0] : dark ? [10, 10, 10, 255] : [255, 220, 190, 255],
      j,
    );
  }
  const input = {
    w,
    h,
    max,
    ink,
    detail,
    pixels: new Uint8ClampedArray(w * h * 144),
  };
  self.onmessage({ data: input });
  const normal = self.result;
  self.onmessage({ data: { ...input, mini: true } });
  const after = self.result;
  assert.equal(after.length, 10);
  assert.deepEqual(after.slice(0, 9), normal);
  assert.equal(after[9].length, w * h);
  assert(
    new Set([...after[9], ...normal[7]].filter((x) => x >= 0)).size <= max,
  );
  assert(after[9].every((x, i) => x < 0 === normal[7][i] < 0));
  assert(after[9].includes(-1));
  assert(new Set(after[9].filter((x) => x >= 0)).size >= 2);
  self.onmessage({ data: { w, h, max, ink, reuse: true, mini: true } });
  assert.deepEqual(self.result, after);
  self.onmessage({ data: { w, h, max, ink, reuse: true } });
  assert.deepEqual(self.result, normal);
});

test("a narrow ink feature touching a larger dark region survives on a light field", () => {
  const w = 16,
    h = 16,
    detail = new Uint8ClampedArray(w * h * 1024);
  for (let y = 0; y < h * 16; y++)
    for (let x = 0; x < w * 16; x++) {
      const dark = y < 112 || (x >= 118 && x < 123 && y < 121);
      detail.set(
        dark ? [8, 8, 8, 255] : [255, 255, 255, 255],
        (y * w * 16 + x) * 4,
      );
    }
  self.onmessage({
    data: {
      w,
      h,
      max: 8,
      ink: 65,
      remove: false,
      mini: true,
      detail,
      pixels: new Uint8ClampedArray(w * h * 144),
    },
  });
  const grid = self.result[9];
  assert.equal(grid[7 * w + 7], grid[0]);
  assert.equal(grid[7 * w + 6], grid.at(-1));
  assert.notEqual(grid[7 * w + 7], grid.at(-1));
});
