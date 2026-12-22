// The "洗图" (chart washing) orchestration: which conversions to try, and which
// one wins.
//
// This is deliberately separate from the component. The decision it encodes --
// *four fixed parameter sets, scored on five axes, best one wins* -- is the whole
// value of the mode, and it is exactly the kind of thing that silently rots: a
// conversion mode index changes, someone "simplifies" the plans to two, and the
// only symptom is that washed charts look worse than they used to.
//
// So the plans are data here and the choice is a pure function. The caller owns
// the pixels.

import type { Config } from "./runner";
import { evaluateCraftScore, type CraftScoreBreakdown } from "./craft-harness";

export type WashPlanId = "clean" | "outline" | "degrease" | "merge";

export type WashPlan = {
  id: WashPlanId;
  // Shown on the before/after strip. Short: it sits on a thumbnail.
  label: string;
  // Which entry of `RunnerResult.grids` this plan reads.
  mode: number;
  // Config overrides on top of the caller's base config.
  patch: Partial<Config>;
  // Why this plan exists, for the UI tooltip and for whoever edits this file
  // next. Each one corresponds to a class of input that defeats the default.
  note: string;
};

// The four plans come straight from the product spec, and the *order* is
// meaningful: `clean` is the safe default and wins every tie, so a chart that
// scores the same under two plans keeps the one that changed least.
export function washPlans({ mini }: { mini: boolean }): readonly WashPlan[] {
  return [
    {
      id: "clean",
      label: "标准精细",
      // Mode 7 samples the region and quantises perceptually -- the general
      // purpose path, and the one that preserves detail best.
      mode: 7,
      patch: { remove: true, bgTolerance: 12, minBeads: 0, dither: 0 },
      note: "常规插画与图标，保留最多细节",
    },
    {
      id: "outline",
      // Mode 8 redraws with a closed outline, which is what saves a pseudo-pixel
      // image whose blocks do not line up with the lattice: the redraw closes the
      // silhouette that sampling would leave ragged.
      label: "闭合描边",
      mode: 8,
      patch: { remove: true, bgTolerance: 12, outline: true },
      note: "伪像素图与断线插画，轮廓更容易连成一片",
    },
    {
      id: "degrease",
      label: "强去灰底",
      // A tinted or gradient background defeats the default tolerance and leaves
      // a rectangular halo of stray beads around the figure.
      mode: 7,
      patch: { remove: true, bgTolerance: 28, minBeads: 0 },
      note: "米灰底色、渐变背景的网图",
    },
    {
      id: "merge",
      label: "少色归并",
      // Converts to few enough plastics that the figure survives being shrunk to
      // a pendant, at the cost of some internal detail.
      mode: mini ? 9 : 7,
      patch: { remove: true, bgTolerance: 12, minBeads: 3, max: mini ? 8 : 12 },
      note: "小挂件尺寸，颜色过多会糊成一团",
    },
  ];
}

export type WashCandidate = {
  plan: WashPlan;
  grid: number[];
  score: CraftScoreBreakdown;
};

// Score a candidate the same way the picker will, so the caller cannot
// accidentally rank with one metric and display another.
export function scoreWashCandidate(
  plan: WashPlan,
  grid: number[],
  w: number,
  h: number,
  options: { isPendant: boolean; removeBg: boolean },
): WashCandidate {
  return {
    plan,
    grid,
    score: evaluateCraftScore(grid, w, h, {
      isPendant: options.isPendant,
      removeBg: options.removeBg,
    }),
  };
}

// Highest score wins; ties go to the earlier plan.
//
// The tie-break is not cosmetic. `clean` and `degrease` routinely score within a
// point of each other on a white-background input, and switching the user's
// result to the plan that produced a nearly identical grid makes the feature look
// unstable -- the same image washed twice, two different answers.
export function pickWash(
  candidates: readonly WashCandidate[],
): WashCandidate | null {
  let best: WashCandidate | null = null;
  for (const c of candidates)
    if (!best || c.score.total > best.score.total) best = c;
  return best;
}

// One line for the before/after strip. States the improvement in the terms the
// user can verify by looking at the two charts, not in score points alone --
// "84 分" means nothing on its own, "少了 6 块浮豆" does.
export function washSummary(
  before: CraftScoreBreakdown,
  after: CraftScoreBreakdown,
): string {
  const gain = after.total - before.total;
  if (gain <= 0) return `没有找到更好的方案（${before.total} 分）`;
  const parts: string[] = [];
  if (after.partsCount < before.partsCount)
    parts.push(`少 ${before.partsCount - after.partsCount} 块浮豆`);
  if (after.weakBridges < before.weakBridges)
    parts.push(`少 ${before.weakBridges - after.weakBridges} 处细连接`);
  if (after.confettiCount < before.confettiCount)
    parts.push(`少 ${before.confettiCount - after.confettiCount} 颗杂豆`);
  if (!parts.length) return `可拼性 ${before.total} → ${after.total}`;
  return `${parts.join("、")}，可拼性 ${before.total} → ${after.total}`;
}

// Whether the chart is good enough to stop offering "换一组试试".
//
// Without a stop condition the mode turns into a slot machine: the user keeps
// pressing the button on a chart that is already fine, and eventually keeps the
// worse result because it was the last one they saw.
export const WASH_GOOD_ENOUGH = 86;

export function washNeedsWork(score: CraftScoreBreakdown): boolean {
  return score.total < WASH_GOOD_ENOUGH;
}
