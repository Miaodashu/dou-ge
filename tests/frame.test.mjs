import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { drawFrame } from "../src/render/frame.mjs";
test("all four corners survive full fit, including arbitrary angles", () => {
  for (const [w, h] of [
    [120, 60],
    [60, 120],
  ]) {
    const source = createCanvas(w, h),
      ctx = source.getContext("2d");
    const colors = ["#ff0000", "#00ff00", "#0000ff", "#ff00ff"];
    colors.forEach((color, i) => {
      ctx.fillStyle = color;
      ctx.fillRect(i % 2 ? w - 12 : 0, i >= 2 ? h - 12 : 0, 12, 12);
    });
    for (const [x, y] of [
      [200, 100],
      [100, 200],
      [155, 155],
    ]) {
      const canvas = createCanvas(x, y);
      for (const angle of [0, 90, -90, 180, -180, 19, -67, 45]) {
        const over = drawFrame(canvas, source, {
          angle,
          zoom: 1,
          x: 0.5,
          y: 0.5,
        });
        assert.ok(over.every((n) => n < 1e-6));
        const pixels = canvas.getContext("2d").getImageData(0, 0, x, y).data;
        const seen = new Set();
        for (let k = 0; k < pixels.length; k += 4)
          if (pixels[k + 3] === 255)
            seen.add((pixels[k] << 16) + (pixels[k + 1] << 8) + pixels[k + 2]);
        for (const color of colors)
          assert.ok(seen.has(parseInt(color.slice(1), 16)));
      }
    }
  }
});
test("clockwise and counterclockwise are distinct, old records retain orientation", () => {
  const source = createCanvas(100, 50),
    ctx = source.getContext("2d");
  ctx.fillStyle = "red";
  ctx.fillRect(0, 0, 50, 50);
  const c = createCanvas(50, 100);
  for (const angle of [90, -90, undefined]) {
    drawFrame(c, source, { angle, x: 0.5, y: 0.5, zoom: 1 });
    const alpha = (y) => c.getContext("2d").getImageData(10, y, 1, 1).data[3];
    assert.equal(alpha(10), angle === 90 ? 255 : 0);
    assert.equal(alpha(90), angle === -90 ? 255 : 0);
    if (!angle) assert.equal(alpha(50), 255);
  }
});
