// Local "craft harness": auto-trim the subject and score buildability.
//
// This is the free tier of the "洗图" pipeline. Two jobs, both deterministic:
//
//   1. `autoTrimSubjectFrame` -- most uploaded charts are a small subject
//      floating in a lot of empty canvas (a DALL·E/豆包 pseudo-pixel export, a
//      sticker with wide margins). Converting that as-is spends 60% of the grid
//      on background, so a 29x29 pendant ends up with a 9x9 figure and no face.
//      Cropping before conversion is worth more than any model call.
//
//   2. `evaluateCraftScore` -- a five-axis buildability score, so several
//      conversion candidates can be compared without a human eyeballing
//      thumbnails. `craftScore` in `draft-repair.ts` already answers "will this
//      fall apart"; this one also answers "does it look like the subject".
//
// The frame math here is not free-form: it has to invert `drawFrame()` exactly,
// because `runner.ts` feeds the frame straight into that function. See the
// derivation on `autoTrimSubjectFrame`. Getting it subtly wrong is invisible in
// unit tests that only check the grid size -- the symptom is a chart that is
// shifted by a few cells or clipped at one edge.

import type { Frame } from "../render/render";
import type { Config } from "./runner";
import { detectPixelGrid } from "./grid-snap";
import { structure } from "./structure";

export type TrimResult = {
  // Whether the auto-trim actually changed the framing.
  trimmed: boolean;
  // Foreground pixel share of the whole image, 0..1.
  occupancyBefore: number;
  // Centred frame that fills the target canvas, one cell of breathing room.
  frame: Frame;
  detectedGrid?: {
    cols: number;
    rows: number;
    confidence: number;
  };
};

export type CraftScoreBreakdown = {
  total: number;
  borderCleanliness: number;
  subjectOccupancy: number;
  connectivity: number;
  featureSurvival: number;
  colorPurity: number;
  partsCount: number;
  weakBridges: number;
  confettiCount: number;
};

export type HarnessCandidate = {
  label: string;
  cfg: Config;
  modeIndex: number;
  grid: number[];
  score: CraftScoreBreakdown;
};

// Below this share of foreground pixels the subject is treated as "lost in the
// canvas" and the frame is recomputed. 0.6 rather than something stricter
// because a genuine full-bleed illustration is rare in this product's input
// distribution, while a subject at 40% is extremely common.
const TRIM_TRIGGER = 0.6;

// One cell of margin on each side, expressed as the fraction of the canvas the
// subject is allowed to occupy. Subtracting two cells (one per side) rather than
// picking a magic 0.84 keeps the margin correct at every grid size: on a 16-wide
// pendant one cell is 6% of the width, on a 128-wide board it is 0.8%.
function fillFraction(target: number): number {
  const usable = Math.max(1, target - 2);
  return usable / target;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Squared RGB distance. Squared because every use here is a threshold test, and
// the square root is both unnecessary and the expensive part of a per-pixel
// flood fill on a megapixel image.
function rgbGapSq(
  r: number,
  g: number,
  b: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r - r2,
    dg = g - g2,
    db = b - b2;
  return dr * dr + dg * dg + db * db;
}

// The background colour, decided by the border rather than by the whole image.
//
// A whole-image histogram is the obvious approach and the wrong one: on a tight
// crop the subject can easily cover more pixels than the background, and the
// "dominant" colour is then the subject. The frame is the one place where the
// background is guaranteed to be, which is exactly the assumption a crop has to
// make anyway.
function borderBackground(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): [number, number, number] | null {
  const bins = new Map<
    number,
    { n: number; r: number; g: number; b: number }
  >();
  const add = (x: number, y: number, weight: number) => {
    const i = (y * width + x) * 4;
    if (rgba[i + 3] < 16) return;
    // 5 bits per channel: enough to separate paper from a pale subject, coarse
    // enough that JPEG noise around one colour stays in one bin.
    const key =
      ((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3);
    let slot = bins.get(key);
    if (!slot) bins.set(key, (slot = { n: 0, r: 0, g: 0, b: 0 }));
    slot.n += weight;
    slot.r += rgba[i] * weight;
    slot.g += rgba[i + 1] * weight;
    slot.b += rgba[i + 2] * weight;
  };
  for (let x = 0; x < width; x++) {
    add(x, 0, 1);
    if (height > 1) add(x, height - 1, 1);
  }
  for (let y = 1; y < height - 1; y++) {
    add(0, y, 1);
    if (width > 1) add(width - 1, y, 1);
  }
  let best: { n: number; r: number; g: number; b: number } | null = null;
  for (const slot of bins.values()) if (!best || slot.n > best.n) best = slot;
  if (!best || !best.n) return null;
  return [best.r / best.n, best.g / best.n, best.b / best.n];
}

type Bounds = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  count: number;
};

// Flood fill the background inward from the frame and report what is left.
//
// Only frame-connected background counts. A white highlight *inside* the figure
// is not background even though it is the same colour, and removing it from the
// bounding box would cut the figure in half -- which is the failure mode of a
// simple "find all non-background pixels" scan.
function foregroundBounds(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  tolerance: number,
): Bounds | null {
  const bg = borderBackground(rgba, width, height);
  const tolSq = tolerance * tolerance * 3;
  const total = width * height;
  const background = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0,
    tail = 0;

  const isBackground = (i: number) => {
    const p = i * 4;
    if (rgba[p + 3] < 16) return true;
    if (!bg) return false;
    return (
      rgbGapSq(rgba[p], rgba[p + 1], rgba[p + 2], bg[0], bg[1], bg[2]) <= tolSq
    );
  };

  const push = (i: number) => {
    if (background[i]) return;
    if (!isBackground(i)) return;
    background[i] = 1;
    queue[tail++] = i;
  };

  for (let x = 0; x < width; x++) {
    push(x);
    if (height > 1) push((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    push(y * width);
    if (width > 1) push(y * width + width - 1);
  }

  while (head < tail) {
    const i = queue[head++];
    const x = i % width,
      y = (i - x) / width;
    if (x > 0) push(i - 1);
    if (x < width - 1) push(i + 1);
    if (y > 0) push(i - width);
    if (y < height - 1) push(i + width);
  }

  let minX = width,
    minY = height,
    maxX = -1,
    maxY = -1,
    count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (background[i]) continue;
      if (rgba[i * 4 + 3] < 16) continue;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { minX, minY, maxX, maxY, count };
}

// Compute the frame that centres the subject and fills the target canvas.
//
// Derivation, because this is the part that cannot be guessed:
//
//   `drawFrame` (src/render/frame.mjs) at angle 0 draws the image at
//     scale = min(cw / w, ch / h) * zoom
//     a     = w * scale, b = h * scale
//     left  = (cw - a) * (a > cw ? frame.x : 0.5)
//
//   A source pixel px lands at left + px * scale. Requiring the subject centre
//   cx to land on the canvas centre:
//     left + cx * scale = cw / 2  =>  left = cw / 2 - cx * scale
//   Substituting left and solving for x:
//     x = (cx * scale - cw / 2) / (a - cw)
//
//   Note the two consequences that make this easy to get wrong:
//     * when a <= cw the pan term is ignored entirely and the image is centred
//       by the renderer -- so x must be 0.5, not a computed value that will be
//       silently discarded;
//     * only the *ratio* cw/ch matters, which is why the target grid dimensions
//       can be used directly as canvas dimensions here. `runner.reference()`
//       builds its canvas from the same w/h ratio, so the zoom factor is
//       scale-invariant and transfers exactly.
//
//   `zoom` is clamped to [1, 10]: below 1 there is nothing to gain (the subject
//   already fits, and shrinking would only add margin), and 10 is the ceiling
//   `model.ts` validates stored work against.
export function autoTrimSubjectFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetW: number,
  targetH: number,
  options: { tolerance?: number } = {},
): TrimResult {
  const cw = Math.max(1, Math.round(targetW));
  const ch = Math.max(1, Math.round(targetH));
  const full: Frame = { x: 0.5, y: 0.5, zoom: 1 };

  const bounds = foregroundBounds(rgba, width, height, options.tolerance ?? 26);
  const totalPx = width * height;
  const occupancyBefore = bounds ? bounds.count / totalPx : 0;

  const grid = detectPixelGrid(rgba, width, height);
  const detectedGrid = grid.detected
    ? { cols: grid.cols, rows: grid.rows, confidence: grid.confidence }
    : undefined;

  // Nothing usable, or the subject already fills the canvas: report a neutral
  // frame rather than a computed one that would do nothing.
  if (!bounds || occupancyBefore >= TRIM_TRIGGER) {
    return { trimmed: false, occupancyBefore, frame: full, detectedGrid };
  }

  const bw = bounds.maxX - bounds.minX + 1;
  const bh = bounds.maxY - bounds.minY + 1;
  // Base scale is what `drawFrame` would use at zoom 1. The requested scale is
  // what makes the *smaller* of the two subject axes reach its fill fraction, so
  // the subject fits whole in both directions (a contain fit, not a cover fit --
  // covering would slice the subject's ears off).
  const baseScale = Math.min(cw / width, ch / height);
  const desiredScale = Math.min(
    (fillFraction(cw) * cw) / bw,
    (fillFraction(ch) * ch) / bh,
  );
  if (!Number.isFinite(desiredScale) || desiredScale <= 0) {
    return { trimmed: false, occupancyBefore, frame: full, detectedGrid };
  }

  const zoom = Math.min(10, Math.max(1, desiredScale / baseScale));
  const scale = baseScale * zoom;
  const a = width * scale;
  const b = height * scale;
  const cx = (bounds.minX + bounds.maxX + 1) / 2;
  const cy = (bounds.minY + bounds.maxY + 1) / 2;
  const frame: Frame = {
    zoom,
    x: a > cw ? clamp01((cx * scale - cw / 2) / (a - cw)) : 0.5,
    y: b > ch ? clamp01((cy * scale - ch / 2) / (b - ch)) : 0.5,
    angle: 0,
  };

  // Treat a sub-cell change as "no trim": the caller shows a "已自动满框" state
  // off this flag, and claiming a change that moved nothing is worse than
  // claiming nothing.
  const trimmed =
    Math.abs(frame.zoom - 1) > 0.02 ||
    Math.abs(frame.x - 0.5) > 0.01 ||
    Math.abs(frame.y - 0.5) > 0.01;
  return { trimmed, occupancyBefore, frame, detectedGrid };
}

function neighbourSameColour(
  grid: readonly number[],
  w: number,
  h: number,
  i: number,
): number {
  const x = i % w,
    y = (i - x) / w;
  let same = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx,
        ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      if (grid[ny * w + nx] === grid[i]) same++;
    }
  }
  return same;
}

// Five-axis buildability score, 0..100.
//
// The axes are ordered by how expensive the failure is, which is also how the
// weights fall out: a chart that splits into pieces cannot be built at all,
// while too many colours merely means a bigger shopping list.
//
// `isPendant` matters because the two chart types have opposite norms. A pendant
// must be one connected piece -- the whole point is a single object to iron and
// hang -- whereas a 96x96 board is routinely made of several touching regions and
// only genuinely broken when a tiny island drifts away from everything.
//
// `structure` is called with maxDim 128. The default (36) silently returns no
// parts above 36 columns, which would have scored every large board as a
// perfect single piece.
export function evaluateCraftScore(
  grid: readonly number[],
  w: number,
  h: number,
  options: {
    isPendant: boolean;
    removeBg: boolean;
    referenceChart?: { w: number; h: number; grid: number[] };
  },
): CraftScoreBreakdown {
  const n = Math.max(0, w * h);
  let beads = 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < n && i < grid.length; i++) {
    const v = grid[i];
    if (v >= 0) {
      beads++;
      counts.set(v, (counts.get(v) || 0) + 1);
    }
  }
  const empty: CraftScoreBreakdown = {
    total: 0,
    borderCleanliness: 0,
    subjectOccupancy: 0,
    connectivity: 0,
    featureSurvival: 0,
    colorPurity: 0,
    partsCount: 0,
    weakBridges: 0,
    confettiCount: 0,
  };
  if (!beads) return empty;

  // --- 1. Border cleanliness (25) ------------------------------------------
  // A converted chart with `removeBg` on should not touch the outer ring: beads
  // there mean the background tolerance missed a tinted or gradient background,
  // and the figure will print with a rectangular halo of stray plastic.
  let borderCleanliness = 25;
  if (options.removeBg) {
    const ring = new Set<number>();
    for (let x = 0; x < w; x++) {
      ring.add(x);
      if (h > 1) ring.add((h - 1) * w + x);
    }
    for (let y = 0; y < h; y++) {
      ring.add(y * w);
      if (w > 1) ring.add(y * w + w - 1);
    }
    let dirty = 0;
    for (const i of ring) if (grid[i] >= 0) dirty++;
    borderCleanliness = 25 * (1 - dirty / Math.max(1, ring.size));
  }

  // --- 2. Subject occupancy (20) -------------------------------------------
  // The band is "the figure is neither lost nor fused with the frame". A 24x24
  // pendant at 20% is a dot with a face that nobody can read; at 90% it has no
  // outline left. A large board legitimately runs close to full.
  const fill = beads / n;
  const lo = options.isPendant ? 0.32 : 0.18;
  const hi = options.isPendant ? 0.72 : 0.98;
  const subjectOccupancy =
    fill < lo
      ? 20 * Math.max(0, fill / lo)
      : fill > hi
        ? 20 * Math.max(0, (1 - fill) / Math.max(0.02, 1 - hi))
        : 20;

  // --- 3. Connectivity (25) ------------------------------------------------
  const { parts, weak } = structure(grid.slice(), w, 128);
  const bigParts = parts.filter((p) => p.length >= (options.isPendant ? 1 : 6));
  const tinyParts = parts.filter((p) => p.length <= 2);
  let connectivity: number;
  if (options.isPendant) {
    connectivity =
      parts.length <= 1 ? 25 : Math.max(0, 25 - 12 * (parts.length - 1));
    connectivity -= Math.min(10, weak.length * 2);
  } else {
    // A tiled board may have several substantial regions; what it may not have
    // is a speck of one or two beads that drifted off on its own.
    connectivity =
      bigParts.length <= 1 ? 25 : Math.max(0, 25 - 4 * (bigParts.length - 1));
    connectivity -= Math.min(8, weak.length * 0.5);
    connectivity -= Math.min(8, tinyParts.length * 2);
  }
  connectivity = Math.max(0, connectivity);

  // --- 4. Feature survival (15) --------------------------------------------
  // The face has to survive. Eye highlights, lips and outline strokes are
  // *rare* colours by construction -- they are small on purpose -- so a
  // quantiser that ranks colours by population deletes exactly the cells that
  // make the subject recognisable. Anchors are therefore the reference chart's
  // rare colours, and an anchor survives when its colour is still present.
  let featureSurvival = 15;
  const ref = options.referenceChart;
  if (ref && ref.grid.length) {
    let refBeads = 0;
    const refCounts = new Map<number, number>();
    for (const v of ref.grid) {
      if (v >= 0) {
        refBeads++;
        refCounts.set(v, (refCounts.get(v) || 0) + 1);
      }
    }
    const rareGate = Math.max(2, Math.round(refBeads * 0.02));
    const anchors = new Set<number>();
    for (const [id, c] of refCounts) if (c <= rareGate) anchors.add(id);
    if (anchors.size && refBeads) {
      let kept = 0;
      for (const id of anchors) if (counts.has(id)) kept++;
      featureSurvival = 15 * (kept / anchors.size);
    }
  }

  // --- 5. Colour purity (15) -----------------------------------------------
  // Confetti: a bead whose colour is rare overall *and* which has no neighbour
  // of its own colour. That combination is what a mis-sampled seam looks like --
  // a single odd bead in the middle of a flat region -- as opposed to a
  // deliberate one-cell highlight, which sits inside an outline and shares
  // colour with neighbours in most real charts.
  const rareGate = Math.max(2, Math.round(beads * 0.02));
  let confetti = 0;
  for (let i = 0; i < n && i < grid.length; i++) {
    const v = grid[i];
    if (v < 0) continue;
    if ((counts.get(v) || 0) > rareGate) continue;
    if (neighbourSameColour(grid, w, h, i) > 0) continue;
    if (ref && ref.grid[i] === v) continue; // present in the reference: not noise
    confetti++;
  }
  const colorPurity =
    15 * (1 - Math.min(1, confetti / Math.max(1, beads * 0.05)));

  const total = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        borderCleanliness +
          subjectOccupancy +
          connectivity +
          featureSurvival +
          colorPurity,
      ),
    ),
  );

  return {
    total,
    borderCleanliness: Math.round(borderCleanliness * 10) / 10,
    subjectOccupancy: Math.round(subjectOccupancy * 10) / 10,
    connectivity: Math.round(connectivity * 10) / 10,
    featureSurvival: Math.round(featureSurvival * 10) / 10,
    colorPurity: Math.round(colorPurity * 10) / 10,
    partsCount: parts.length,
    weakBridges: weak.length,
    confettiCount: confetti,
  };
}

// Highest-scoring candidate. Ties go to the earlier candidate, which is the one
// the caller listed first and therefore the one it considers the safe default.
export function pickBestCraftCandidate(
  candidates: readonly HarnessCandidate[],
): HarnessCandidate {
  if (!candidates.length) throw Error("pickBestCraftCandidate: 没有候选方案");
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++)
    if (candidates[i].score.total > best.score.total) best = candidates[i];
  return best;
}
