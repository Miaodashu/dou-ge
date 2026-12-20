// Reproducible output comparison on the existing synthetic regression corpus.
// This is not a visual preference test, and it does not score real samples.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import assert from "node:assert/strict";
import { loadImage, createCanvas } from "@napi-rs/canvas";
import { drawFrame } from "../src/render/frame.mjs";
import { CAPS, FLAGS, SIZES, validateManifest } from "./quality.mjs";
import { workerFile } from "./check-transparency.mjs";
const [oldPath, manifest, newPath = workerFile()] = process.argv.slice(2);
if (!oldPath || !manifest) {
  throw Error(
    "Usage: node scripts/compare-workers.mjs before.js synthetic-samples.json [after.js]",
  );
}
const doc = JSON.parse(readFileSync(manifest, "utf8"));
assert.equal(
  doc.synthetic,
  true,
  "This comparison is restricted to the synthetic corpus",
);
const { samples, gaps } = validateManifest(doc, dirname(resolve(manifest)));
assert.ok(samples.length && !gaps.length);
const workers = [oldPath, newPath].map((path) => {
  const self = {
    postMessage(result) {
      this.output = result;
    },
  };
  new Function("self", readFileSync(path, "utf8"))(self);
  return self;
});
const modes = [6, 7, 8];
const result = {
  samples: samples.length,
  conditions: 0,
  modes: modes.map((mode) => ({
    mode,
    identicalCases: 0,
    changedCells: 0,
    changedOccupancy: 0,
  })),
};
function sample(im, w, h, unit) {
  const c = createCanvas(w * unit, h * unit);
  drawFrame(c, im, FLAGS.frame);
  return c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
}
for (const f of samples) {
  const im = await loadImage(f.path);
  for (const [w, h] of SIZES) {
    const pixels = sample(im, w, h, 6),
      detail = sample(im, w, h, 16);
    for (const [i, max] of CAPS.entries()) {
      for (const worker of workers) {
        worker.output = undefined;
        worker.onmessage({
          data: { ...FLAGS, w, h, max, pixels, detail, reuse: i > 0 },
        });
      }
      result.conditions++;
      for (const summary of result.modes) {
        const [a, b] = workers.map((worker) => worker.output?.[summary.mode]);
        assert.ok(a?.length === w * h && b?.length === w * h);
        for (const grid of [a, b])
          assert.ok(new Set(grid.filter((v) => v >= 0)).size <= max);
        let changed = 0;
        for (let i = 0; i < a.length; i++)
          if (a[i] !== b[i]) {
            changed++;
            if (a[i] < 0 !== b[i] < 0) summary.changedOccupancy++;
          }
        summary.changedCells += changed;
        if (!changed) summary.identicalCases++;
      }
    }
  }
}
console.log(JSON.stringify(result, null, 2));
