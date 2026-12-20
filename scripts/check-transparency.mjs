import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const fixtures = [
  {
    name: "透明孔周围保留白色饰边并移除外部白底",
    dimensions: [9, 9],
    remove: true,
    blanks: [
      [4, 4],
      [0, 0],
    ],
    white: [
      [4, 3],
      [3, 4],
      [5, 4],
      [4, 5],
    ],
    body: [
      [4, 2],
      [2, 4],
    ],
    color(x, y) {
      const radius = Math.max(Math.abs(x - 4), Math.abs(y - 4));
      if (!radius) return [255, 255, 255, 0];
      return radius === 2 ? [28, 27, 26, 255] : [255, 255, 255, 255];
    },
  },
  {
    name: "重绘保留色块内部的透明孔",
    dimensions: [7, 7],
    remove: false,
    blanks: [
      [3, 3],
      [0, 0],
    ],
    body: [
      [3, 2],
      [2, 3],
    ],
    color(x, y) {
      if (x === 0 || y === 0 || x === 6 || y === 6 || (x === 3 && y === 3))
        return [255, 0, 0, 0];
      return [105, 66, 242, 255];
    },
  },
  {
    name: "透明外边通向边缘白底，仍可移除",
    dimensions: [7, 5],
    remove: true,
    blanks: [
      [0, 2],
      [1, 2],
      [5, 2],
    ],
    body: [
      [3, 1],
      [3, 2],
    ],
    color(x, y) {
      if (x === 0 || x === 6) return [15, 190, 17, 0];
      if (x >= 2 && x <= 4 && y >= 1 && y <= 3) return [162, 50, 62, 255];
      return [255, 255, 255, 255];
    },
  },
];

export function workerFile() {
  const dist = fileURLToPath(new URL("../dist/assets", import.meta.url));
  return resolve(
    dist,
    readdirSync(dist).find((f) => /^engine-.*\.js$/.test(f)),
  );
}
export function runWorker(path, fixture, fn) {
  const self = {
    postMessage(result) {
      this.result = result;
    },
  };
  new Function("self", readFileSync(path, "utf8"))(self);
  const {
    dimensions: [w, h],
    color,
    remove,
  } = fixture;
  function sample(s) {
    const out = new Uint8ClampedArray(w * h * s * s * 4);
    for (let y = 0; y < h * s; y++)
      for (let x = 0; x < w * s; x++) {
        out.set(
          color(Math.floor(x / s), Math.floor(y / s), x % s, y % s, s),
          4 * (y * w * s + x),
        );
      }
    return out;
  }
  self.onmessage({
    data: {
      w,
      h,
      max: 6,
      ink: 65,
      remove,
      detail: sample(16),
      pixels: sample(6),
    },
  });
  fn?.(self);
  return self.result;
}

const shippedModes = [6, 7, 8];
export function counts(path) {
  return fixtures.map((f) => {
    const out = runWorker(path, f);
    const pixel = (g, [x, y]) => g[y * f.dimensions[0] + x];
    return {
      fixture: f.name,
      wrongBlanks: shippedModes.reduce(
        (sum, i) =>
          sum + f.blanks.filter((pos) => pixel(out[i], pos) !== -1).length,
        0,
      ),
      lostWhite: shippedModes.reduce(
        (sum, i) =>
          sum + (f.white ?? []).filter((pos) => pixel(out[i], pos) < 0).length,
        0,
      ),
      lostBody: shippedModes.reduce(
        (sum, i) => sum + f.body.filter((pos) => pixel(out[i], pos) < 0).length,
        0,
      ),
    };
  });
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const [oldPath, newPath = workerFile()] = process.argv.slice(2);
  if (!oldPath)
    throw Error(
      "Usage: node scripts/check-transparency.mjs <baseline worker.js> [candidate worker.js]",
    );
  const before = counts(oldPath),
    after = counts(newPath);
  console.log(
    JSON.stringify(
      { before, after, changed: !isDeepStrictEqual(before, after) },
      null,
      2,
    ),
  );
}
