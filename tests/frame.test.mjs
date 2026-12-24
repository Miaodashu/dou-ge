import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { drawFrame } from "../src/render/frame.mjs";
const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './render'",
    resolveDir: fileURLToPath(new URL("../src/render", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { paint, codes, colors, nearWhite } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
function captureCanvas() {
  const canvas = createCanvas(1, 1);
  const real = canvas.getContext.bind(canvas);
  const texts = [];
  let wrapped;
  canvas.getContext = (type, options) => {
    const ctx = real(type, options);
    if (!wrapped) {
      wrapped = ctx;
      const fillText = ctx.fillText.bind(ctx);
      ctx.fillText = (text, x, y) => {
        texts.push(String(text));
        return fillText(text, x, y);
      };
    }
    return ctx;
  };
  return { canvas, texts };
}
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

test("print layout draws global rulers, seam hints and the board map", () => {
  const w = 4,
    h = 4;
  const g = new Array(w * h).fill(-1);
  g[0] = codes.indexOf("H7");
  const plain = captureCanvas();
  paint(plain.canvas, g, w, h, true, true, { offsetX: 29, offsetY: 29 });
  // Global coordinates, not page-local 1..4.
  for (const n of ["30", "31", "32", "33"])
    assert.ok(plain.texts.includes(n), `missing global ruler ${n}`);
  assert.ok(!plain.texts.includes("1"), "page-local ruler leaked through");
  // The board map is optional and only drawn when supplied.
  assert.ok(!plain.texts.includes("板位"));

  const withSeam = captureCanvas();
  paint(withSeam.canvas, g, w, h, true, true, {
    offsetX: 29,
    offsetY: 29,
    seam: { right: [codes.indexOf("F15")], bottom: [-1] },
    boardMap: { rows: 2, cols: 2, current: 1 },
  });
  assert.ok(
    withSeam.texts.some((t) => t.includes("接右板")),
    "seam strip must label the neighbouring board direction",
  );
  assert.ok(withSeam.texts.includes("板位"), "board map heading missing");
  assert.ok(
    withSeam.canvas.height > plain.canvas.height,
    "seam strips must reserve margin outside the grid",
  );
  // The finished PNG (print=false) never receives seam or ruler decorations.
  const finished = createCanvas(1, 1);
  paint(finished, g, w, h, false, false, {
    offsetX: 29,
    offsetY: 29,
    seam: { right: [codes.indexOf("F15")] },
    boardMap: { rows: 2, cols: 2, current: 1 },
  });
  assert.equal(finished.width, w * Math.ceil(750 / w));
});

test("near-white beads get an inner frame only on grid/print views, never in finished PNG", () => {
  const white = codes.indexOf("H1");
  assert.ok(nearWhite[white], "H1 must be classified as near-white");
  const g = [white];
  const finished = createCanvas(1, 1);
  paint(finished, g, 1, 1, false, false);
  const [r, gr, b] = colors[white]
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16));
  const pixels = finished
    .getContext("2d")
    .getImageData(0, 0, finished.width, finished.height).data;
  let off = 0;
  for (let i = 0; i < pixels.length; i += 4)
    if (pixels[i] !== r || pixels[i + 1] !== gr || pixels[i + 2] !== b) off++;
  assert.equal(off, 0, "finished PNG must be pure bead colour");

  const grid = createCanvas(1, 1);
  paint(grid, g, 1, 1, true, false);
  const size = grid.width;
  const gridPixels = grid
    .getContext("2d")
    .getImageData(0, 0, size, size).data;
  let framed = 0;
  for (let y = 10; y < size - 10; y++)
    for (let x = 10; x < size - 10; x++) {
      const i = (y * size + x) * 4;
      if (
        gridPixels[i] < r - 20 ||
        gridPixels[i + 1] < gr - 20 ||
        gridPixels[i + 2] < b - 20
      )
        framed++;
    }
  assert.ok(framed > 0, "grid view must draw an inner frame for H1");
});

function hasInk(data, width, height, x0, y0, x1, y1) {
  const xa = Math.max(0, Math.floor(x0));
  const ya = Math.max(0, Math.floor(y0));
  const xb = Math.min(width, Math.ceil(x1));
  const yb = Math.min(height, Math.ceil(y1));
  for (let y = ya; y < yb; y++)
    for (let x = xa; x < xb; x++) {
      const i = (y * width + x) * 4;
      if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250)
        return true;
    }
  return false;
}

test("narrow multi-board print keeps seam capsules out of the grid and footer regions unclipped", () => {
  const red = codes.indexOf("F15");
  const w = 6,
    h = 29,
    s = 32;
  const g = new Array(w * h).fill(red);
  const cap = captureCanvas();
  paint(cap.canvas, g, w, h, true, true, {
    offsetX: 24,
    offsetY: 29,
    seam: {
      left: new Array(h).fill(codes.indexOf("H7")),
      bottom: new Array(w).fill(red),
    },
    boardMap: { rows: 3, cols: 3, current: 2 },
  });
  const o = 44 + s;
  const bottomPad = s;
  const mapW = 40;
  const mapH = 40;
  const canvas = cap.canvas;
  const data = canvas.getContext("2d").getImageData(
    0,
    0,
    canvas.width,
    canvas.height,
  ).data;
  const [r, gr, b] = colors[red]
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16));
  const pixel = (x, y) => {
    const i = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (const [dx, dy] of [
        [4, 4],
        [s - 4, 4],
        [4, s - 4],
        [s - 4, s - 4],
      ]) {
        assert.deepEqual(
          pixel(o + x * s + dx, o + y * s + dy),
          [r, gr, b],
          `cell ${x},${y} polluted at ${dx},${dy}`,
        );
      }

  // Bottom seam strip, summary, board map and legend each carry ink.
  assert.ok(
    hasInk(
      data,
      canvas.width,
      canvas.height,
      o,
      o + h * s,
      o + w * s,
      o + h * s + s,
    ),
    "bottom seam strip must be drawn",
  );
  const summary =
    "MARD · " + w + " × " + h + "   1 色   " + w * h + " 颗    空格不放豆";
  const measure = canvas.getContext("2d");
  measure.font = "bold 18px sans-serif";
  const summaryWidth = Math.ceil(measure.measureText(summary).width);
  assert.ok(
    hasInk(
      data,
      canvas.width,
      canvas.height,
      o,
      o + h * s + bottomPad + 28,
      o + summaryWidth,
      o + h * s + bottomPad + 52,
    ),
    "summary text must be drawn",
  );
  const x0 = Math.max(w * s - mapW, summaryWidth + 52);
  const y0 = h * s + bottomPad + 24;
  assert.ok(
    hasInk(
      data,
      canvas.width,
      canvas.height,
      o + x0 - 34,
      o + y0,
      o + x0 + mapW,
      o + y0 + mapH,
    ),
    "board map must be drawn inside the canvas",
  );
  assert.ok(
    o + x0 + mapW <= canvas.width - o,
    "board map must not be clipped by the canvas width",
  );
  assert.ok(
    x0 - 34 >= summaryWidth + 18,
    "board map label must keep clear of the summary text",
  );
  const legendStartY = h * s + bottomPad + Math.max(80, 44 + mapH);
  assert.ok(
    hasInk(
      data,
      canvas.width,
      canvas.height,
      o,
      o + legendStartY - 12,
      o + 24,
      o + legendStartY + 12,
    ),
    "legend colour block must be drawn",
  );
  assert.ok(
    canvas.height >= o + legendStartY + 12,
    "legend must not be clipped by the canvas height",
  );
  assert.ok(
    o + w * s < canvas.width - o,
    "narrow sheet must widen to fit the footer map",
  );
});

test("1x1 extreme narrow board uses short seam arrows and keeps the grid clean", () => {
  const red = codes.indexOf("F15");
  const s = 32;
  const g = [red];
  const cap = captureCanvas();
  paint(cap.canvas, g, 1, 1, true, true, {
    offsetX: 0,
    offsetY: 0,
    seam: { top: [red], bottom: [red], left: [red], right: [red] },
    boardMap: { rows: 3, cols: 3, current: 0 },
  });
  const o = 44 + s;
  const canvas = cap.canvas;
  const data = canvas
    .getContext("2d")
    .getImageData(0, 0, canvas.width, canvas.height).data;
  const [r, gr, b] = colors[red]
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16));
  const pixel = (x, y) => {
    const i = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  for (const [dx, dy] of [
    [4, 4],
    [s - 4, 4],
    [4, s - 4],
    [s - 4, s - 4],
  ])
    assert.deepEqual(pixel(o + dx, o + dy), [r, gr, b]);
  for (const arrow of ["↑", "↓", "←", "→"])
    assert.ok(cap.texts.includes(arrow), `missing short arrow ${arrow}`);
  assert.ok(
    !cap.texts.some((t) => t.includes("接上板") || t.includes("接左板")),
    "1x1 strip must not try to fit a full seam phrase",
  );
  assert.ok(
    hasInk(data, canvas.width, canvas.height, o, o + s, o + s, o + s + s),
    "bottom seam strip must be drawn",
  );
  assert.ok(
    hasInk(data, canvas.width, canvas.height, o - s, o, o, o + s),
    "left seam strip must be drawn",
  );
});
