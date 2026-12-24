// Auto-trim and five-axis buildability scoring.
//
// Two contracts are being pinned here, and both fail invisibly in production:
//
//   1. the frame math, which has to invert `drawFrame()` exactly -- an off-by-a-
//      little formula produces a chart shifted by a couple of cells, which looks
//      like "the converter is bad today" rather than a bug;
//   2. the score ordering, which now *drives decisions* (which candidate to keep,
//      whether to spend an AI call). A scoring function with the wrong weights is
//      worse than none, because it silently picks the wrong candidate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { drawFrame } from "../src/render/frame.mjs";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './craft-harness';export * from './color';export * from './structure'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { autoTrimSubjectFrame, evaluateCraftScore, pickBestCraftCandidate } =
  await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );

// A white canvas with a solid rectangle drawn somewhere inside it.
function scene(width, height, rect, fill = "#c0392b") {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = fill;
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  return canvas;
}

function rgbaOf(canvas) {
  const { width, height } = canvas;
  return canvas.getContext("2d").getImageData(0, 0, width, height).data;
}

// Where does the subject actually land after `frame` is applied by the real
// renderer? This is the assertion that matters: not "did we produce a Frame",
// but "does drawFrame place the subject where we claimed".
//
// The subject is detected as "anything meaningfully darker or more saturated
// than the white background", not as a specific hue -- the helper has to work
// for the red and blue fixtures alike.
function subjectPlacement(canvas, frame, targetW, targetH) {
  const out = createCanvas(targetW, targetH);
  const src = createCanvas(canvas.width, canvas.height);
  src.getContext("2d").drawImage(canvas, 0, 0);
  drawFrame(out, src, frame);
  const data = out.getContext("2d").getImageData(0, 0, targetW, targetH).data;
  let minX = targetW,
    minY = targetH,
    maxX = -1,
    maxY = -1;
  for (let y = 0; y < targetH; y++) {
    for (let x = 0; x < targetW; x++) {
      const i = (y * targetW + x) * 4;
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2],
        a = data[i + 3];
      if (a < 128) continue;
      // Distance from paper white: catches pale and saturated subjects alike.
      if (255 - r + (255 - g) + (255 - b) < 60) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return { minX, minY, maxX, maxY };
}

test("auto-trim centres an off-centre subject and keeps it whole", () => {
  // The real case: a small figure in the bottom-right of a big canvas, which is
  // what a 豆包 pseudo-pixel export or a sticker with wide margins looks like.
  const W = 400,
    H = 400;
  const rect = { x: 300, y: 280, w: 70, h: 70 };
  const canvas = scene(W, H, rect);
  const trim = autoTrimSubjectFrame(rgbaOf(canvas), W, H, 29, 29);

  assert.ok(trim.trimmed, "a 3% subject must trigger the trim");
  assert.ok(trim.occupancyBefore < 0.1, `occupancy ${trim.occupancyBefore}`);
  assert.ok(trim.frame.zoom > 1, `zoom ${trim.frame.zoom} should enlarge`);

  // Verify against the real renderer rather than the formula.
  const target = 29;
  const placed = subjectPlacement(canvas, trim.frame, target, target);
  const w = placed.maxX - placed.minX + 1;
  const h = placed.maxY - placed.minY + 1;
  // The subject must survive intact: at least ~80% of the canvas in its larger
  // axis (one cell of margin each side leaves 27/29 = 93%, so 80% is slack for
  // interpolation), and it must not be clipped at any edge.
  assert.ok(w >= target * 0.8, `subject width ${w} of ${target}`);
  assert.ok(h >= target * 0.8, `subject height ${h} of ${target}`);
  assert.ok(
    placed.minX >= 0 && placed.minY >= 0,
    "subject must not touch the edge",
  );
  assert.ok(
    placed.maxX < target && placed.maxY < target,
    "subject must be inside",
  );

  // And it must be centred: the two margins differ by at most a cell.
  const gapLeft = placed.minX;
  const gapRight = target - 1 - placed.maxX;
  const gapTop = placed.minY;
  const gapBottom = target - 1 - placed.maxY;
  assert.ok(
    Math.abs(gapLeft - gapRight) <= 1,
    `horizontal margins ${gapLeft} vs ${gapRight}`,
  );
  assert.ok(
    Math.abs(gapTop - gapBottom) <= 1,
    `vertical margins ${gapTop} vs ${gapBottom}`,
  );
});

test("auto-trim leaves a subject that already fills the canvas alone", () => {
  const W = 200,
    H = 200;
  const canvas = scene(W, H, { x: 6, y: 6, w: 188, h: 188 });
  const trim = autoTrimSubjectFrame(rgbaOf(canvas), W, H, 29, 29);
  assert.equal(trim.trimmed, false);
  assert.equal(trim.frame.zoom, 1);
  assert.equal(trim.frame.x, 0.5);
  assert.equal(trim.frame.y, 0.5);
});

test("a white highlight inside the figure does not shrink the bounding box", () => {
  // This is the failure mode of "scan all non-background pixels": an eye
  // highlight is the background colour but it is *inside* the silhouette, so a
  // size-based flood fill that starts from the frame must not reach it.
  const W = 120,
    H = 120;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#1b6ca8";
  ctx.fillRect(30, 30, 60, 60);
  // A big white patch wholly enclosed by the subject.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(50, 50, 20, 20);

  const trim = autoTrimSubjectFrame(rgbaOf(canvas), W, H, 24, 24);
  assert.ok(trim.trimmed, "should trim a 25% subject");
  const placed = subjectPlacement(canvas, trim.frame, 24, 24);
  // The blue frame still spans nearly the whole canvas; the enclosed white hole
  // did not cut it in half. (Measured on the rendered result, so antialiasing at
  // the hole edge counts as subject -- which is why the threshold is 18 and not
  // the hole-free 22.)
  const w = placed.maxX - placed.minX + 1;
  assert.ok(w >= 18, `blue subject width ${w} collapsed`);
});

test("zoom is clamped and never below 1", () => {
  const W = 300,
    H = 300;
  // A single 2px speck must not produce zoom 500.
  const canvas = scene(W, H, { x: 150, y: 150, w: 2, h: 2 });
  const trim = autoTrimSubjectFrame(rgbaOf(canvas), W, H, 16, 16);
  assert.ok(trim.frame.zoom <= 10, `zoom ${trim.frame.zoom} over the cap`);
  assert.ok(trim.frame.zoom >= 1, `zoom ${trim.frame.zoom} below the floor`);
  for (const v of [trim.frame.x, trim.frame.y])
    assert.ok(v >= 0 && v <= 1, `frame coordinate ${v} out of [0,1]`);
});

// --- CraftScore -----------------------------------------------------------

const code = (paletteCodes, id) => {
  const i = paletteCodes.indexOf(id);
  assert.ok(i >= 0, `missing palette code ${id}`);
  return i;
};

const chunks = ["H7", "H1", "A1", "B5", "C3", "D6"];

// A solid, single-piece square: the best case for a pendant.
function solidGrid(w, h, id) {
  return Array(w * h).fill(id);
}

// Build the palette index table once.
const { paletteCodes } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      buildSync({
        stdin: {
          contents: "export * from './color'",
          resolveDir: fileURLToPath(
            new URL("../src/algorithm", import.meta.url),
          ),
        },
        bundle: true,
        write: false,
        format: "esm",
      }).outputFiles[0].contents,
    ).toString("base64")
);
const BLACK = code(paletteCodes, "H7");
const WHITE = code(paletteCodes, "H1");
const RED = code(paletteCodes, "A1");

test("a buildable pendant scores near the top, a full-bleed block does not", () => {
  const w = 24,
    h = 24;
  // A solid square fills the frame edge to edge, which is structurally perfect
  // but a bad chart: no margin, and no background left to read the silhouette
  // against. Both facts have to show up, which is the point of scoring five axes
  // instead of one.
  const solid = evaluateCraftScore(solidGrid(w, h, BLACK), w, h, {
    isPendant: true,
    removeBg: true,
  });
  assert.equal(solid.partsCount, 1);
  assert.equal(solid.weakBridges, 0);
  assert.equal(solid.connectivity, 25);
  assert.equal(solid.colorPurity, 15);
  assert.equal(
    solid.borderCleanliness,
    0,
    "a full-bleed subject dirties the border",
  );
  assert.equal(solid.subjectOccupancy, 0, "100% fill leaves no outline");

  // The same canvas with a realistic subject shape -- a round blob with a margin
  // -- is the intended chart and scores at the top. A *square* subject cannot
  // reach the occupancy band at any size: an axis-aligned square with a one-cell
  // margin is always ~85% fill, which is why the fixture is round.
  const blob = solidGrid(w, h, -1);
  const r = (w - 3) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - (w - 1) / 2,
        dy = y - (h - 1) / 2;
      if ((dx * dx) / (r * r) + (dy * dy) / (r * r) <= 1)
        blob[y * w + x] = BLACK;
    }
  }
  const good = evaluateCraftScore(blob, w, h, {
    isPendant: true,
    removeBg: true,
  });
  assert.equal(good.partsCount, 1);
  assert.equal(good.borderCleanliness, 25);
  assert.equal(good.subjectOccupancy, 20);
  assert.ok(good.total >= 90, `total ${good.total}`);
});

test("detached pieces and lone beads both cost points", () => {
  const w = 24,
    h = 24;
  // Body: rows 0..11, all 24 columns. Island: rows 14..17, cols 2..5. The rows
  // between are empty, so the island is genuinely detached.
  const island = (g) => {
    for (let y = 14; y <= 17; y++)
      for (let x = 2; x <= 5; x++) g[y * w + x] = BLACK;
    return g;
  };
  const body = solidGrid(w, h, -1);
  for (let y = 0; y <= 11; y++)
    for (let x = 0; x < w; x++) body[y * w + x] = BLACK;

  const whole = island(body.slice());
  const split = island(body);
  const detached = evaluateCraftScore(split, w, h, {
    isPendant: true,
    removeBg: false,
  });
  assert.ok(detached.partsCount >= 2, `parts ${detached.partsCount}`);
  assert.ok(
    detached.connectivity <= 13,
    `connectivity must drop for a detached piece: ${detached.connectivity}`,
  );

  // Attaching the island by a one-cell bridge restores the single part but
  // leaves a weak bridge, which is the other failure this axis exists for.
  const bridged = island(body.slice());
  for (let y = 12; y <= 13; y++) bridged[y * w + 3] = BLACK;
  const weak = evaluateCraftScore(bridged, w, h, {
    isPendant: true,
    removeBg: false,
  });
  assert.equal(weak.partsCount, 1, `parts ${weak.partsCount}`);
  assert.ok(weak.weakBridges >= 1, `weak ${weak.weakBridges}`);
  assert.ok(weak.connectivity < 25, `connectivity ${weak.connectivity}`);
});

test("border cleanliness only applies when the background was removed", () => {
  const w = 20,
    h = 20;
  // A subject that touches the frame everywhere.
  const touching = solidGrid(w, h, BLACK);
  const strict = evaluateCraftScore(touching, w, h, {
    isPendant: true,
    removeBg: true,
  });
  const lenient = evaluateCraftScore(touching, w, h, {
    isPendant: true,
    removeBg: false,
  });
  assert.equal(strict.borderCleanliness, 0);
  assert.equal(lenient.borderCleanliness, 25);
  assert.ok(strict.total < lenient.total);

  // A subject with a clean one-cell margin gets full marks.
  const inset = solidGrid(w, h, -1);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) inset[y * w + x] = BLACK;
  const clean = evaluateCraftScore(inset, w, h, {
    isPendant: true,
    removeBg: true,
  });
  assert.equal(clean.borderCleanliness, 25);
});

test("confetti is penalised, a deliberate accent is not", () => {
  const w = 24,
    h = 24;
  const flat = solidGrid(w, h, BLACK);
  const clean = evaluateCraftScore(flat, w, h, {
    isPendant: true,
    removeBg: true,
  });

  // Sprinkle 12 lone white beads into the black field: each has no white
  // neighbour, so each is a mis-sampled seam.
  const noisy = flat.slice();
  for (let k = 0; k < 12; k++) noisy[(3 + k) * w + (2 + k * 2)] = WHITE;
  const dirty = evaluateCraftScore(noisy, w, h, {
    isPendant: true,
    removeBg: true,
  });
  assert.ok(dirty.confettiCount > 0, "confetti must be detected");
  assert.ok(
    dirty.colorPurity < clean.colorPurity,
    `purity must drop: ${dirty.colorPurity} vs ${clean.colorPurity}`,
  );

  // A contiguous accent region is not confetti even though it is a rare colour.
  const accent = flat.slice();
  for (let y = 8; y < 12; y++)
    for (let x = 8; x < 12; x++) accent[y * w + x] = RED;
  const accented = evaluateCraftScore(accent, w, h, {
    isPendant: true,
    removeBg: true,
  });
  assert.equal(accented.confettiCount, 0);
  assert.equal(accented.colorPurity, 15);
});

test("feature survival tracks the reference chart's rare colours", () => {
  const w = 20,
    h = 20;
  const reference = solidGrid(w, h, BLACK);
  // The eyes: two rare white cells.
  reference[9 * w + 7] = WHITE;
  reference[9 * w + 12] = WHITE;

  const kept = reference.slice();
  const keptScore = evaluateCraftScore(kept, w, h, {
    isPendant: true,
    removeBg: true,
    referenceChart: { w, h, grid: reference },
  });
  assert.equal(keptScore.featureSurvival, 15);

  // A quantiser that folds the rare colour away loses the eyes.
  const lost = solidGrid(w, h, BLACK);
  const lostScore = evaluateCraftScore(lost, w, h, {
    isPendant: true,
    removeBg: true,
    referenceChart: { w, h, grid: reference },
  });
  assert.equal(lostScore.featureSurvival, 0);
  assert.ok(lostScore.total < keptScore.total);
});

test("a large board is scored as a whole, not refused", () => {
  // `structure` returns no parts above its maxDim unless asked; the default 36
  // would have scored a 96-wide board as one perfect piece without looking.
  const w = 96,
    h = 96;
  const g = solidGrid(w, h, BLACK);
  const s = evaluateCraftScore(g, w, h, { isPendant: false, removeBg: true });
  assert.equal(s.partsCount, 1, "a solid 96x96 board is one piece");
  assert.ok(s.connectivity > 20);

  // Two separated regions on a big board are allowed, but not free.
  const two = g.slice();
  for (let x = 40; x < 56; x++) for (let y = 0; y < h; y++) two[y * w + x] = -1;
  const split = evaluateCraftScore(two, w, h, {
    isPendant: false,
    removeBg: true,
  });
  assert.ok(split.partsCount >= 2, `parts ${split.partsCount}`);
  assert.ok(split.connectivity < s.connectivity);
});

test("degenerate input scores zero instead of throwing", () => {
  const empty = evaluateCraftScore(Array(100).fill(-1), 10, 10, {
    isPendant: true,
    removeBg: true,
  });
  assert.equal(empty.total, 0);
  const short = evaluateCraftScore([BLACK], 10, 10, {
    isPendant: true,
    removeBg: true,
  });
  assert.ok(short.total >= 0 && short.total <= 100);
});

test("pickBestCraftCandidate returns the highest scoring entry", () => {
  const mk = (label, score) => ({
    label,
    cfg: {},
    modeIndex: 7,
    grid: [],
    score: { total: score },
  });
  const best = pickBestCraftCandidate([mk("a", 52), mk("b", 81), mk("c", 74)]);
  assert.equal(best.label, "b");
  // Ties go to the first listed, which the caller treats as the safe default.
  assert.equal(
    pickBestCraftCandidate([mk("first", 70), mk("second", 70)]).label,
    "first",
  );
  assert.throws(() => pickBestCraftCandidate([]));
});

test("offline harness eval CLI writes a report and refuses unsafe reruns", () => {
  const dir = mkdtempSync(join(tmpdir(), "douge-eval-cli-"));
  try {
    const script = fileURLToPath(
      new URL("../scripts/ai-harness-eval.mjs", import.meta.url),
    );
    const run = (args) =>
      spawnSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        timeout: 120_000,
      });
    const out = join(dir, "out");
    const ok = run([out]);
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    const summaryPath = join(out, "summary.json");
    const reportPath = join(out, "ai-benchmark-report.html");
    assert.ok(existsSync(summaryPath), "summary.json must be written");
    assert.ok(existsSync(reportPath), "report HTML must be written");
    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.equal(summary.network, false);
    assert.ok(summary.samples.length >= 6, `only ${summary.samples.length} samples`);
    assert.ok(
      summary.averages.washTotal > summary.averages.plainTotal,
      `wash ${summary.averages.washTotal} must beat plain ${summary.averages.plainTotal}`,
    );
    const html = readFileSync(reportPath, "utf8");
    assert.match(html, /<html/);
    assert.ok(!/https?:\/\//.test(html), "report must be self-contained");
    for (const row of summary.samples) {
      assert.ok(row.plain && row.wash);
      assert.equal(typeof row.elapsedMs, "number");
      assert.equal(typeof row.wash.partsCount, "number");
    }

    const overwrite = run([out]);
    assert.notEqual(overwrite.status, 0, "must refuse to overwrite reports");
    assert.match(overwrite.stderr + overwrite.stdout, /拒绝覆盖|已存在/);

    const manifest = join(dir, "remote.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        samples: [{ id: "R1", path: "https://example.com/a.png" }],
      }),
    );
    const remote = run([join(dir, "out2"), "--manifest", manifest]);
    assert.notEqual(remote.status, 0, "remote manifest paths must be refused");
    assert.match(remote.stderr + remote.stdout, /拒绝远程|本地路径/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
