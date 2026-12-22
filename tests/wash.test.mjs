// The wash plan table and the picker.
//
// The thing worth testing here is not "does it compile" but the two decisions
// that make mode A trustworthy: that every plan actually differs in a way that
// changes the output, and that a tie keeps the safe default instead of flipping
// the user's result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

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
