// AI-assisted draft repair for the photo-to-bead workflow.
//
// The local classifier is deliberately conservative: on a translucent board a
// pale bead and a bare peg are nearly the same colour, so anything it cannot
// prove stays empty. That is correct for a first pass but leaves a draft with
// sliced silhouettes and speckled colour, which is what "the result does not look
// good" means in practice.
//
// The image model sees the *same* rectified photo the scanner saw, but it does
// not have to reason per-cell about peg colour physics -- it can follow the
// visible figure and close the gaps. We then re-run the deterministic per-cell
// sampler on the model's output. So the model contributes shape understanding and
// the local code keeps control of grid geometry and palette matching; the model
// is never asked to emit a colour index or a grid.
//
// Two guarantees this module is responsible for, both learned the hard way:
//
//   1. **A model result is never silently worse than the local draft.** Image
//      models occasionally return something unusable (a redrawn character, a
//      chart at the wrong scale, a near-blank canvas). Because every candidate is
//      scored with the same `craftScore` the local draft gets, we can detect that
//      and keep the local reading instead of shipping the regression.
//   2. **A failed call degrades, it does not block.** If the model call fails or
//      times out, the caller still gets a usable draft from the local repair
//      pass, flagged as such. A photo-to-chart feature must not depend on a
//      network round trip to produce *something*.
//
// This module is DOM-dependent on purpose (canvas, data URLs). Anything that does
// not need pixels lives in `draft-repair.ts` and `prompt-registry.ts` so it stays
// unit-testable.

import { paletteOklab, rgbToOklab } from "../algorithm/color";
import { craftScore, repairScannedGrid } from "../algorithm/draft-repair";
import type { CraftPrompt, RepairFacts } from "./prompt-registry";

export type RepairInput = {
  // The orthographic rectified board photo.
  warped: string;
  cols: number;
  rows: number;
  // Current draft, as palette ids or -1.
  grid: readonly number[];
  // Palette ids allowed in the result (stock filter), if any.
  allowedPaletteIds?: number[];
};

export type RepairOutcome = {
  grid: number[];
  // The model's own returned image, for the before/after comparison. Empty when
  // the outcome came from the local fallback rather than the model.
  image: string;
  scoreBefore: number;
  scoreAfter: number;
  colors: number;
  beads: number;
  // How many model candidates were sampled. 0 means the local fallback ran.
  candidates: number;
  // True when the AI result scored no better than the local draft, so the local
  // draft was kept. The UI uses this to explain why "AI 修图" appears to do
  // nothing, which otherwise reads as a bug.
  fellBack: boolean;
  // Present when a model call failed or was rejected, so the UI can say why.
  reason?: string;
};

// Derive the facts the prompt builder needs from the current draft. Kept out of
// the prompt module so that module stays free of grid semantics.
export function repairFactsFrom(input: {
  cols: number;
  rows: number;
  grid: readonly number[];
  lowConfidence?: number;
  kind?: "pegboard_wip" | "ironed_piece";
  stockOnly?: boolean;
  colorNames?: readonly string[];
}): RepairFacts {
  const n = input.cols * input.rows;
  let beads = 0;
  const colors = new Set<number>();
  for (let i = 0; i < n; i++) {
    const v = input.grid[i];
    if (v >= 0) {
      beads++;
      colors.add(v);
    }
  }
  return {
    cols: input.cols,
    rows: input.rows,
    fill: n ? beads / n : 0,
    colors: colors.size,
    lowConfidence: input.lowConfidence ?? 0,
    kind: input.kind ?? "pegboard_wip",
    stockOnly: input.stockOnly,
    colorNames: input.colorNames,
  };
}

const SIDE = 12; // output cell size for sampling the model's image

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(Error("图片解码失败"));
    img.src = src;
  });
}

// Sample the model's returned image back onto the board grid.
//
// Deliberately simple: average a small patch at each cell centre. The model is
// asked for one flat disc per cell, so the centre is the reliable place, and
// averaging the patch suppresses whatever antialiasing it introduced at the
// disc edges. A cell whose patch is close to white paper is treated as empty.
function sampleModelImage(
  img: HTMLImageElement,
  cols: number,
  rows: number,
  allowed: Set<number> | undefined,
): number[] {
  const w = cols * SIDE;
  const h = rows * SIDE;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return new Array(cols * rows).fill(-1);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;

  const out = new Array<number>(cols * rows).fill(-1);
  const radius = Math.max(1, Math.round(SIDE * 0.22));
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const cx = gx * SIDE + SIDE / 2;
      const cy = gy * SIDE + SIDE / 2;
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const px = Math.round(cx + dx);
          const py = Math.round(cy + dy);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          const o = (py * w + px) * 4;
          r += data[o];
          g += data[o + 1];
          b += data[o + 2];
          n++;
        }
      }
      if (!n) continue;
      r /= n;
      g /= n;
      b /= n;
      // Paper white means empty. Be generous: the model rarely returns a true
      // 255 and a light bead is still meaningfully darker than blank paper.
      if (r > 242 && g > 242 && b > 242) continue;
      // `rgbToOklab` indexes a 256-entry lookup table by byte value, so it only
      // accepts *integers*. Feeding it the fractional patch mean above returned
      // NaN for every cell, which silently matched nothing and produced an empty
      // draft (the failure looked like "AI returned nothing" rather than a
      // rounding bug). Rounding is also the right reading of a patch average.
      const [L, A, B] = rgbToOklab(Math.round(r), Math.round(g), Math.round(b));
      let best = -1;
      let bestD = Infinity;
      for (let id = 0; id < paletteOklab.length; id++) {
        if (allowed && !allowed.has(id)) continue;
        const p = paletteOklab[id];
        const d =
          (L - p[0]) * (L - p[0]) +
          (A - p[1]) * (A - p[1]) +
          (B - p[2]) * (B - p[2]);
        if (d < bestD) {
          bestD = d;
          best = id;
        }
      }
      if (best >= 0) out[gy * cols + gx] = best;
    }
  }
  return out;
}

// Rejection rules for a model candidate, applied before scoring.
//
// `craftScore` alone does not catch these: an almost-empty canvas scores badly,
// but a *shifted* or *scaled* chart can score well while describing a completely
// different board. Geometry has to be checked separately.
function candidateIsPlausible(
  grid: readonly number[],
  reference: readonly number[],
  cols: number,
  rows: number,
): boolean {
  const n = cols * rows;
  let mine = 0;
  let theirs = 0;
  for (let i = 0; i < n; i++) {
    if (grid[i] >= 0) mine++;
    if (reference[i] >= 0) theirs++;
  }
  // The model was told to repair, not redraw. A candidate that fills less than a
  // third of what the local pass found has lost the figure; one that fills over
  // twice as much has invented a silhouette on open board.
  if (theirs >= 16) {
    if (mine < theirs * 0.34) return false;
    if (mine > theirs * 2.2) return false;
  } else if (mine < 4) {
    // Very sparse reference (a few beads on a big board): allow latitude, but
    // still refuse a blank canvas.
    return false;
  }
  // A result with no colour at all is a flat silhouette, not a repair.
  for (let i = 0; i < n; i++) if (grid[i] >= 0) return true;
  return false;
}

type Scored = { grid: number[]; score: number; colors: number; beads: number };

// Score one sampled candidate.
function evaluate(
  raw: readonly number[],
  input: RepairInput,
  cols: number,
  rows: number,
): Scored | null {
  // The same structural pass the local route uses, so both routes get identical
  // clean-up and the scores are directly comparable.
  const repaired = repairScannedGrid(raw, cols, rows, paletteOklab, {
    maxColors: 16,
    fillNeighbours: 5,
  });
  if (!candidateIsPlausible(repaired.grid, input.grid, cols, rows)) return null;
  const score = craftScore(repaired.grid, cols, rows);
  return {
    grid: repaired.grid,
    score: score.total,
    colors: repaired.colorsAfter,
    beads: score.beads,
  };
}

// The local-only repair, used as the fallback and as the bar the model must beat.
export function localRepair(input: RepairInput): RepairOutcome {
  const before = craftScore(input.grid, input.cols, input.rows);
  const repaired = repairScannedGrid(
    input.grid,
    input.cols,
    input.rows,
    paletteOklab,
    { maxColors: 16, fillNeighbours: 5 },
  );
  const after = craftScore(repaired.grid, input.cols, input.rows);
  return {
    grid: repaired.grid,
    image: "",
    scoreBefore: before.total,
    scoreAfter: after.total,
    colors: repaired.colorsAfter,
    beads: after.beads,
    candidates: 0,
    fellBack: false,
  };
}

export type GridFromImagesOptions = RepairInput & {
  // Baseline the model has to beat. Defaults to scoring `input.grid`.
  baselineScore?: number;
  // Why the model call failed, when it did.
  failureReason?: string;
};

// Turn one or more model images into the best board grid available.
//
// Multiple images are scored and the best kept, because a single model sample is
// unreliable in a way that varies independently per draw: the same prompt yields
// a clean chart on one attempt and a redrawn character on the next. Sampling
// twice and keeping the better craft score raises the floor without asking the
// user to retry by hand.
export async function gridFromRepairedImages(
  images: readonly string[],
  input: GridFromImagesOptions,
): Promise<RepairOutcome> {
  const cols = input.cols;
  const rows = input.rows;
  const allowed = input.allowedPaletteIds
    ? new Set(input.allowedPaletteIds)
    : undefined;
  const before = craftScore(input.grid, cols, rows);
  const local = localRepair(input);
  const baseline =
    input.baselineScore ?? Math.max(before.total, local.scoreAfter);

  let best: Scored | null = null;
  let bestImage = "";
  let candidates = 0;

  for (const image of images) {
    if (!image) continue;
    candidates++;
    let img: HTMLImageElement;
    try {
      img = await loadImage(image);
    } catch {
      continue;
    }
    const raw = sampleModelImage(img, cols, rows, allowed);
    const result = evaluate(raw, input, cols, rows);
    if (result && (!best || result.score > best.score)) {
      best = result;
      bestImage = image;
    }
  }

  if (!best) {
    // Nothing usable came back. Keep the local reading and say why.
    return {
      ...local,
      candidates,
      fellBack: true,
      reason:
        input.failureReason ??
        (candidates
          ? "AI 返回的图纸与实拍差距过大，已保留本地识别结果"
          : "AI 修图没有返回可用图片，已保留本地识别结果"),
    };
  }

  // Even a plausible candidate can be no better than the local draft. In that
  // case the local repaired grid must be kept for real -- returning the model's
  // grid while only flagging `fellBack` silently shipped the worse chart.
  if (best.score <= baseline) {
    return {
      ...local,
      scoreBefore: before.total,
      candidates,
      fellBack: true,
      reason:
        input.failureReason ??
        "AI 修图结果未超过本地基准，已保留本地豆稿",
    };
  }

  return {
    grid: best.grid,
    image: bestImage,
    scoreBefore: before.total,
    scoreAfter: best.score,
    colors: best.colors,
    beads: best.beads,
    candidates,
    fellBack: false,
  };
}

// Single-image entry point, for call sites that only ever have one image.
export async function gridFromRepairedImage(
  image: string,
  input: GridFromImagesOptions,
): Promise<RepairOutcome> {
  return gridFromRepairedImages([image], input);
}

// Build the request body for the gateway.
//
// `flatten` decides how negatives travel: vendors with a `negative_prompt` field
// get them separately, and the rest need them folded into the prompt text. The
// caller knows which vendor is connected, so this stays a parameter rather than a
// guess.
export function repairRequest(
  prompt: CraftPrompt,
  warped: string,
  options: { flatten?: boolean } = {},
) {
  return {
    prompt: options.flatten
      ? `${prompt.affirmative}避免出现：${prompt.negative}`
      : prompt.affirmative,
    negativePrompt: options.flatten ? undefined : prompt.negative,
    strength: prompt.strength,
    image: warped,
    confirm: true,
  };
}
