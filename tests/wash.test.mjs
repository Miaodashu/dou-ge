// The wash plan table and the picker.
//
// The thing worth testing here is not "does it compile" but the two decisions
// that make mode A trustworthy: that every plan actually differs in a way that
// changes the output, and that a tie keeps the safe default instead of flipping
// the user's result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { createCanvas, loadImage } from "@napi-rs/canvas";

const { outputFiles } = buildSync({
  stdin: {
    contents:
      "export * from './wash';export * from './craft-harness';export * from './color'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const {
  washPlans,
  scoreWashCandidate,
  pickWash,
  washSummary,
  washNeedsWork,
  WASH_GOOD_ENOUGH,
  paletteCodes,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const BLACK = (() => {
  const i = paletteCodes.indexOf("H7");
  assert.ok(i >= 0);
  return i;
})();

function circle(w, h, id, radiusScale = 0.42) {
  const g = Array(w * h).fill(-1);
  const r = (Math.min(w, h) - 2) * radiusScale;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - (w - 1) / 2,
        dy = y - (h - 1) / 2;
      if (dx * dx + dy * dy <= r * r) g[y * w + x] = id;
    }
  }
  return g;
}

test("the four plans cover the four input classes and stay distinct", () => {
  const plans = washPlans({ mini: false });
  assert.deepEqual(
    plans.map((p) => p.id),
    ["clean", "outline", "degrease", "merge"],
  );
  // `clean` is first because it is the tie-break winner; assert that rather than
  // trusting the array literal to stay in that order.
  assert.equal(plans[0].id, "clean");

  // Every plan must differ from every other in at least one meaningful field,
  // or the picker is choosing between identical conversions.
  for (let i = 0; i < plans.length; i++) {
    for (let j = i + 1; j < plans.length; j++) {
      const a = plans[i],
        b = plans[j];
      const differ =
        a.mode !== b.mode ||
        JSON.stringify(a.patch) !== JSON.stringify(b.patch);
      assert.ok(differ, `${a.id} and ${b.id} convert identically`);
    }
  }
  // All of them must remove the background: a washed chart is meant to be the
  // subject alone, and mode A's promise is "no halo".
  for (const p of plans)
    assert.equal(p.patch.remove, true, `${p.id} keeps the bg`);
  for (const p of plans)
    assert.ok(
      p.mode <= 8,
      `${p.id} uses mini-only mode ${p.mode} when mini=false`,
    );
  // And all of them need a note, because the UI shows it and an empty tooltip is
  // worse than none.
  for (const p of plans) assert.ok(p.note.length > 4, `${p.id} needs a note`);
});

test("the pendant plan merges harder than the large chart plan", () => {
  // A 24x24 pendant turned into 16 colours is mush; a 96x96 board at 8 colours
  // loses the subject. The same plan id has to resolve differently.
  const mini = washPlans({ mini: true }).find((p) => p.id === "merge");
  const large = washPlans({ mini: false }).find((p) => p.id === "merge");
  assert.ok(mini.patch.max <= 8, `pendant cap ${mini.patch.max}`);
  assert.ok(large.patch.max >= 12, `large cap ${large.patch.max}`);
  assert.ok(mini.patch.max < large.patch.max);
});

test("scoring a candidate uses the pendant flag and the background flag", () => {
  const w = 32,
    h = 32;
  const plan = washPlans({ mini: false })[0];

  // 1. `removeBg` reaches the border axis. Full-bleed so there is something to
  // penalise; a subject with a margin scores full marks either way and would
  // make this assertion vacuous.
  const full = Array(w * h).fill(BLACK);
  assert.equal(
    scoreWashCandidate(plan, full, w, h, { isPendant: true, removeBg: true })
      .score.borderCleanliness,
    0,
  );
  assert.equal(
    scoreWashCandidate(plan, full, w, h, { isPendant: false, removeBg: false })
      .score.borderCleanliness,
    25,
  );

  // 2. `isPendant` reaches the occupancy band. The bands differ only in their
  // upper bound, so the fixture has to sit between the two ceilings -- a subject
  // at 90% fill is over-generous for a pendant and perfectly normal for a board.
  const dense = Array(w * h).fill(-1);
  const rows = Math.round(h * 0.9);
  for (let y = 1; y < rows; y++)
    for (let x = 1; x < w - 1; x++) dense[y * w + x] = BLACK;
  const pendant = scoreWashCandidate(plan, dense, w, h, {
    isPendant: true,
    removeBg: true,
  });
  const board = scoreWashCandidate(plan, dense, w, h, {
    isPendant: false,
    removeBg: true,
  });
  assert.ok(
    board.score.subjectOccupancy > pendant.score.subjectOccupancy,
    `board ${board.score.subjectOccupancy} should beat pendant ${pendant.score.subjectOccupancy} at high fill`,
  );
});

test("a tie keeps the first plan so the result does not flip", () => {
  const w = 24,
    h = 24;
  const grid = circle(w, h, BLACK);
  const plans = washPlans({ mini: true });
  // Identical grids: every score is identical, so this is the exact tie case.
  const candidates = plans.map((p) =>
    scoreWashCandidate(p, grid.slice(), w, h, {
      isPendant: true,
      removeBg: true,
    }),
  );
  const chosen = pickWash(candidates);
  assert.equal(chosen.plan.id, "clean");
  // And specifically: not merely "some plan", but the first one listed.
  assert.equal(chosen, candidates[0]);
});

test("a better candidate does win, and the order does not decide it", () => {
  const w = 24,
    h = 24;
  const good = circle(w, h, BLACK);
  // A broken chart: the same circle plus a detached island.
  const broken = circle(w, h, BLACK);
  for (let y = 0; y < 3; y++)
    for (let x = 0; x < 3; x++) broken[y * w + x] = BLACK;
  const plans = washPlans({ mini: true });
  const candidates = plans.map((p, i) =>
    scoreWashCandidate(p, i === 3 ? good : broken, w, h, {
      isPendant: true,
      removeBg: true,
    }),
  );
  // The good grid is under the *last* plan, so a picker that just took the first
  // entry would fail here.
  assert.equal(pickWash(candidates).plan.id, "merge");
  assert.equal(pickWash([]), null);
});

test("the summary names what actually changed", () => {
  const base = {
    total: 60,
    partsCount: 4,
    weakBridges: 6,
    confettiCount: 20,
  };
  const better = {
    total: 88,
    partsCount: 2,
    weakBridges: 3,
    confettiCount: 8,
  };
  const text = washSummary(base, better);
  // Numbers the user can verify by looking, not just "improved".
  assert.match(text, /少 2 块浮豆/);
  assert.match(text, /少 3 处细连接/);
  assert.match(text, /少 12 颗杂豆/);
  assert.match(text, /60/);
  assert.match(text, /88/);

  // No improvement must be reported as such, never as a success.
  assert.match(washSummary(better, base), /没有找到更好的方案/);
  assert.match(washSummary(better, better), /没有找到更好的方案/);

  // A score gain with identical structure still reports the score.
  const sameStructure = { ...base, total: 75 };
  const gainText = washSummary(base, sameStructure);
  assert.match(gainText, /可拼性 60 → 75/);
  assert.ok(!/浮豆/.test(gainText), "must not invent a structural claim");
});

test("the good-enough threshold stops the button from being a slot machine", () => {
  assert.equal(washNeedsWork({ total: 10 }), true);
  assert.equal(washNeedsWork({ total: WASH_GOOD_ENOUGH - 1 }), true);
  assert.equal(washNeedsWork({ total: WASH_GOOD_ENOUGH }), false);
  assert.equal(washNeedsWork({ total: 99 }), false);
});

const runnerBundle = buildSync({
  stdin: {
    contents: "export * from './wash-runner'",
    resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
// The pipeline instantiates a Worker with `new URL("./engine.ts", import.meta.url)`,
// which needs a hierarchical module URL; import the bundle from a real temp file.
const runnerDir = mkdtempSync(join(tmpdir(), "douge-wash-"));
const runnerFile = join(runnerDir, "wash-runner.mjs");
writeFileSync(runnerFile, runnerBundle.outputFiles[0].contents);
const {
  limitEdge,
  chooseRestyleDialect,
  restylePipelineKey,
  runWashPipeline,
  applyWashCandidate,
} = await import(pathToFileURL(runnerFile).href);
rmSync(runnerDir, { recursive: true, force: true });

test("limitEdge bounds the long edge and rejects invalid dimensions", () => {
  assert.deepEqual(limitEdge(2048, 1024, 1024), { width: 1024, height: 512 });
  assert.deepEqual(limitEdge(500, 300, 1024), { width: 500, height: 300 });
  assert.deepEqual(limitEdge(1, 4000, 1024), { width: 1, height: 1024 });
  assert.throws(() => limitEdge(0, 100, 1024), /图片尺寸无效/);
  assert.throws(() => limitEdge(100, -1, 1024), /图片尺寸无效/);
});

test("chooseRestyleDialect only splits negatives when the vendor supports it", () => {
  assert.equal(chooseRestyleDialect(true), "split_negative");
  assert.equal(chooseRestyleDialect(false), "affirmative");
  assert.equal(chooseRestyleDialect(undefined), "affirmative");
});

test("restylePipelineKey changes with size, colors, and pendant mode", () => {
  assert.equal(restylePipelineKey(24, 10, true), "24-10-pendant");
  assert.equal(restylePipelineKey(32, 12, false), "32-12-board");
  assert.notEqual(
    restylePipelineKey(24, 10, true),
    restylePipelineKey(24, 10, false),
  );
});

// End-to-end guards for the real pipeline (P1-02 / P1-03). The engine runs in an
// in-memory "Worker" backed by the real bundled algorithm, and just enough canvas
// DOM exists to decode and run the pipeline without a browser.
const engineBundle = buildSync({
  stdin: {
    contents: "import './engine'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "iife",
});
const engineSelf = {
  postMessage(v) {
    this.result = v;
  },
};
vm.runInNewContext(engineBundle.outputFiles[0].text, { self: engineSelf });
class NodeImage {
  constructor() {
    this._loaded = null;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
  }
  set src(value) {
    this._src = value;
  }
  get src() {
    return this._src;
  }
  get width() {
    return this.naturalWidth;
  }
  get height() {
    return this.naturalHeight;
  }
  async decode() {
    const im = await loadImage(this._src);
    this._loaded = im;
    this.naturalWidth = im.width;
    this.naturalHeight = im.height;
  }
}
globalThis.document = {
  createElement(tag) {
    if (tag !== "canvas") throw Error("unsupported element " + tag);
    const canvas = createCanvas(1, 1);
    const getContext = canvas.getContext.bind(canvas);
    canvas.getContext = (type, options) => {
      const ctx = getContext(type, options);
      if (type === "2d" && !ctx.__dougePatched) {
        const drawImage = ctx.drawImage.bind(ctx);
        ctx.drawImage = (img, ...rest) =>
          drawImage(img && img._loaded ? img._loaded : img, ...rest);
        ctx.__dougePatched = true;
      }
      return ctx;
    };
    return canvas;
  },
};
globalThis.Image = NodeImage;
globalThis.Worker = class {
  constructor() {
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
  }
  postMessage(data) {
    engineSelf.postMessage = (result) => this.onmessage?.({ data: result });
    try {
      engineSelf.onmessage({ data });
    } catch (e) {
      this.onerror?.(e);
    }
  }
  terminate() {}
};

function sampleDataUrl() {
  const c = createCanvas(160, 160);
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 160, 160);
  g.fillStyle = "#2f6f9f";
  g.beginPath();
  g.ellipse(80, 80, 44, 48, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#f0c14b";
  g.beginPath();
  g.ellipse(80, 94, 22, 16, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#241c33";
  g.beginPath();
  g.ellipse(66, 70, 6, 8, 0, 0, Math.PI * 2);
  g.fill();
  g.beginPath();
  g.ellipse(94, 70, 6, 8, 0, 0, Math.PI * 2);
  g.fill();
  return c.toDataURL("image/png");
}

test("maxColors caps every candidate, including the merge plan (P1-03)", async () => {
  const src = sampleDataUrl();
  const result = await runWashPipeline({
    beforeSource: src,
    afterSource: src,
    size: 24,
    maxColors: 2,
    isPendant: true,
  });
  assert.equal(result.candidates.length, 4);
  for (const candidate of result.candidates) {
    assert.ok(
      candidate.cfg.max <= 2,
      `${candidate.plan.id} raised maxColors to ${candidate.cfg.max}`,
    );
    const used = new Set(candidate.grid.filter((n) => n >= 0)).size;
    assert.ok(
      used <= 2,
      `${candidate.plan.id} used ${used} colors despite maxColors=2`,
    );
  }
});

test("a pendant request above 36 cells still yields all four plans (P1-02)", async () => {
  const src = sampleDataUrl();
  const result = await runWashPipeline({
    beforeSource: src,
    afterSource: src,
    size: 52,
    maxColors: 10,
    isPendant: true,
  });
  assert.equal(result.candidates.length, 4);
  for (const candidate of result.candidates) {
    assert.equal(candidate.cfg.w, 52);
    assert.equal(candidate.cfg.mini, false);
  }
});

test("allowed restricts every candidate to stocked palette colours", async () => {
  const src = sampleDataUrl();
  const allowed = ["H7", "F15"]
    .map((code) => paletteCodes.indexOf(code))
    .filter((i) => i >= 0);
  assert.equal(allowed.length, 2);
  const result = await runWashPipeline({
    beforeSource: src,
    afterSource: src,
    size: 24,
    maxColors: 8,
    allowed,
    isPendant: true,
  });
  for (const candidate of result.candidates) {
    for (const id of candidate.grid) {
      if (id >= 0)
        assert.ok(
          allowed.includes(id),
          `${candidate.plan.id} used unstocked colour ${id}`,
        );
    }
  }
});

test("applyWashCandidate switches the active plan without rerunning", () => {
  const beforeScore = {
    total: 50,
    partsCount: 2,
    weakBridges: 2,
    confettiCount: 5,
  };
  const result = {
    before: [0, 0],
    after: [0, 0],
    afterCfg: { w: 2, h: 2 },
    afterMode: 7,
    beforeScore,
    afterScore: { ...beforeScore, total: 60 },
    planLabel: "标准精细",
    summary: "before",
    candidates: [
      {
        plan: { id: "clean", label: "标准精细", mode: 7, note: "" },
        grid: [0, 0],
        cfg: { w: 2, h: 2 },
        score: { ...beforeScore, total: 60 },
      },
      {
        plan: { id: "merge", label: "少色归并", mode: 7, note: "" },
        grid: [1, -1],
        cfg: { w: 2, h: 2, max: 4 },
        score: { ...beforeScore, total: 72, partsCount: 1 },
      },
    ],
    elapsed: 1,
  };
  const next = applyWashCandidate(result, 1);
  assert.deepEqual(next.after, [1, -1]);
  assert.equal(next.planLabel, "少色归并");
  assert.equal(next.afterMode, 7);
  assert.equal(next.afterScore.total, 72);
  assert.deepEqual(next.afterCfg, { w: 2, h: 2, max: 4 });
  assert.match(next.summary, /72/);
  assert.equal(applyWashCandidate(result, 99), result);
});

test("a fully transparent image fails instead of reporting a zero-bead wash (P2-03)", async () => {
  const c = createCanvas(160, 160);
  const blank = c.toDataURL("image/png");
  await assert.rejects(
    () =>
      runWashPipeline({
        beforeSource: blank,
        afterSource: blank,
        size: 24,
        maxColors: 8,
        isPendant: true,
      }),
    /未识别出有效豆块/,
  );
});

const demoBundle = buildSync({
  stdin: {
    contents: "export * from './ai-demo'",
    resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { demoRestyleCandidate } = await import(
  "data:text/javascript;base64," +
    Buffer.from(demoBundle.outputFiles[0].text).toString("base64")
);

test("the offline demo redraw is a decodable flat PNG with a white margin", async () => {
  const url = demoRestyleCandidate("pet-chibi");
  assert.match(url, /^data:image\/png;base64,/);
  const im = await loadImage(url);
  assert.equal(im.width, 384);
  assert.equal(im.height, 384);
});
