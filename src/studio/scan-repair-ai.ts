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
  maxColors?: number;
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

export type AutoTrimResult = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  trimmed: boolean;
  bounds: { x: number; y: number; width: number; height: number };
};

// Strip the plain white border a model tends to add around its chart. Image
// models cannot reliably obey "no margin", and sampling a padded image as if it
// were the full grid shifts every cell (a 1-cell pad becomes a 2-cell scale
// error across the board). Pure array math so it can be unit tested in Node.
export function autoTrimWhiteMargin(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: {
    whiteThreshold?: number;
    minMargin?: number;
    // When true, only trim when all four sides carry white margin. A model
    // chart that legitimately reaches the left/top/right edges but leaves bare
    // rows at the bottom must not be cropped on that one side.
    requireAllSides?: boolean;
    // Target grid aspect (cols / rows). When set, a partial trim (only top /
    // bottom or only left / right) is applied only if it moves the cropped
    // aspect significantly closer to the target. This lets a square model
    // canvas carrying a wide chart (top/bottom white only) be cropped without
    // eating the legitimate bottom rows of an already square chart.
    targetAspect?: number;
  } = {},
): AutoTrimResult {
  const threshold = options.whiteThreshold ?? 242;
  const minMargin = Math.max(0, options.minMargin ?? 2);
  const full = { x: 0, y: 0, width, height };
  if (
    !rgba ||
    width <= 0 ||
    height <= 0 ||
    rgba.length < width * height * 4
  ) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const a = rgba[o + 3];
      if (
        a < 16 ||
        (rgba[o] >= threshold &&
          rgba[o + 1] >= threshold &&
          rgba[o + 2] >= threshold)
      )
        continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  // A fully blank image is not a chart; keep it as-is so the plausibility gate
  // reports "nothing usable" instead of inventing a crop.
  if (maxX < minX || maxY < minY) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const left = minX;
  const top = minY;
  const right = width - 1 - maxX;
  const bottom = height - 1 - maxY;
  const trimLeft = left >= minMargin;
  const trimTop = top >= minMargin;
  const trimRight = right >= minMargin;
  const trimBottom = bottom >= minMargin;
  if (options.requireAllSides && !(trimLeft && trimTop && trimRight && trimBottom)) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  if (!trimLeft && !trimTop && !trimRight && !trimBottom) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const allFour = trimLeft && trimTop && trimRight && trimBottom;
  if (!allFour && options.targetAspect && options.targetAspect > 0) {
    const x0c = trimLeft ? minX : 0;
    const y0c = trimTop ? minY : 0;
    const x1c = trimRight ? maxX : width - 1;
    const y1c = trimBottom ? maxY : height - 1;
    const cw = x1c - x0c + 1;
    const ch = y1c - y0c + 1;
    const before = Math.abs(
      Math.log(width / height / options.targetAspect),
    );
    const after = Math.abs(Math.log(cw / ch / options.targetAspect));
    if (!(after + 0.05 < before)) {
      return { rgba, width, height, trimmed: false, bounds: full };
    }
  }
  const x0 = trimLeft ? minX : 0;
  const y0 = trimTop ? minY : 0;
  const x1 = trimRight ? maxX : width - 1;
  const y1 = trimBottom ? maxY : height - 1;
  const nw = x1 - x0 + 1;
  const nh = y1 - y0 + 1;
  if (nw === width && nh === height) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const src = ((y0 + y) * width + x0) * 4;
    out.set(rgba.subarray(src, src + nw * 4), y * nw * 4);
  }
  return {
    rgba: out,
    width: nw,
    height: nh,
    trimmed: true,
    bounds: { x: x0, y: y0, width: nw, height: nh },
  };
}

// Sample a model's returned image back onto the board grid.
//
// The model image is first drawn at the grid's working resolution, its random
// white border is trimmed, and the remaining subject area is divided into
// cols x rows. Each cell centre is read as a small disc median-ish average so
// antialiasing at disc edges does not bleed into the colour. A cell whose patch
// is close to white paper is treated as empty.
function sampleImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  cols: number,
  rows: number,
  allowed: Set<number> | undefined,
): number[] {
  // Canvas returns unpremultiplied RGBA. Composite before both crop and sampling.
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 255) continue;
    const alpha = data[i + 3] / 255;
    for (let c = i; c < i + 3; c++) data[c] = 255 + (data[c] - 255) * alpha;
    data[i + 3] = 255;
  }
  const cellEstimate = Math.min(
    width / Math.max(1, cols),
    height / Math.max(1, rows),
  );
  const trimmed = autoTrimWhiteMargin(data, width, height, {
    // Ignore a sub-half-cell fringe: that is antialiasing around the chart,
    // not the model's arbitrary white padding (which is at least ~1 cell).
    minMargin: Math.max(2, Math.round(Math.min(SIDE, cellEstimate) * 0.5)),
    targetAspect: cols / Math.max(1, rows),
  });
  const src = trimmed.rgba;
  const w = trimmed.width;
  const h = trimmed.height;
  const cellW = w / cols;
  const cellH = h / rows;
  const out = new Array<number>(cols * rows).fill(-1);
  const radius = Math.max(1, Math.floor(Math.min(cellW, cellH) * 0.18));
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const cx = (gx + 0.5) * cellW;
      const cy = (gy + 0.5) * cellH;
      const pixels: { r: number; g: number; b: number; lum: number }[] = [];
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const px = Math.round(cx + dx);
          const py = Math.round(cy + dy);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          const o = (py * w + px) * 4;
          const pr = src[o];
          const pg = src[o + 1];
          const pb = src[o + 2];
          pixels.push({ r: pr, g: pg, b: pb, lum: 0.299 * pr + 0.587 * pg + 0.114 * pb });
        }
      }
      if (!pixels.length) continue;
      // Median pixel (by luminance) instead of arithmetic mean: circular bead
      // charts antialias their rim against white paper, and averaging that
      // fringe into a dark bead invents a phantom mid-grey color that matches
      // a third palette entry. The median stays on the bead's true color.
      pixels.sort((a, b) => a.lum - b.lum);
      const mid = pixels[Math.floor(pixels.length / 2)];
      // Paper white means empty. Be generous: the model rarely returns a true
      // 255 and a light bead is still meaningfully darker than blank paper.
      if (mid.r > 242 && mid.g > 242 && mid.b > 242) continue;
      const [L, A, B] = rgbToOklab(mid.r, mid.g, mid.b);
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

export function sampleModelImageWithAutoLattice(
  img: HTMLImageElement,
  cols: number,
  rows: number,
  allowed?: Set<number>,
): number[] {
  // Read the model's image at its own resolution (bounded to 2048px) before
  // trimming. Downscaling to cols*SIDE first destroys the white-margin
  // geometry: a 1024x1024 canvas carrying a 20x10 chart would be squashed
  // before the top/bottom margins could be detected and trimmed.
  const rawW = img.naturalWidth || img.width || cols * SIDE;
  const rawH = img.naturalHeight || img.height || rows * SIDE;
  const scale = Math.min(
    1,
    2048 / Math.max(1, Math.max(rawW, rawH)),
  );
  const w = Math.max(1, Math.round(rawW * scale));
  const h = Math.max(1, Math.round(rawH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return new Array(cols * rows).fill(-1);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return sampleImageData(data, w, h, cols, rows, allowed);
}

// Rejection rules for a model candidate, applied before scoring.
//
// The old rule compared the model's bead count to the local draft's `[0.34x,
// 2.2x]`. That was backwards: the local draft is most broken precisely when the
// user reaches for AI (a mat misread as 2200 phantom beads), so the correct
// 600-bead subject was thrown away as "too small". A candidate only has to be a
// real, non-degenerate chart; `craftScore` and the explicit baseline still
// decide whether it beats the local reading.
function borderFillOf(
  grid: readonly number[],
  cols: number,
  rows: number,
): number {
  if (cols <= 0 || rows <= 0) return 0;
  let total = 0;
  let covered = 0;
  for (let x = 0; x < cols; x++) {
    total += 2;
    if (grid[x] >= 0) covered++;
    if (grid[(rows - 1) * cols + x] >= 0) covered++;
  }
  for (let y = 1; y < rows - 1; y++) {
    total += 2;
    if (grid[y * cols] >= 0) covered++;
    if (grid[y * cols + cols - 1] >= 0) covered++;
  }
  return total ? covered / total : 0;
}

function quadrantDensityOf(
  grid: readonly number[],
  cols: number,
  rows: number,
): number[] {
  const occupied = [0, 0, 0, 0];
  const counts = [0, 0, 0, 0];
  const midX = Math.ceil(cols / 2);
  const midY = Math.ceil(rows / 2);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const k = (y < midY ? 0 : 2) + (x < midX ? 0 : 1);
      counts[k]++;
      if (grid[y * cols + x] >= 0) occupied[k]++;
    }
  }
  return occupied.map((v, i) => (counts[i] ? v / counts[i] : 0));
}

function occupancyBoundingBox(
  grid: readonly number[],
  cols: number,
  rows: number,
): { x0: number; y0: number; x1: number; y1: number } | null {
  let minX = cols;
  let minY = rows;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (grid[y * cols + x] < 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return {
    x0: minX / cols,
    y0: minY / rows,
    x1: (maxX + 1) / cols,
    y1: (maxY + 1) / rows,
  };
}

function boxIoU(
  a: { x0: number; y0: number; x1: number; y1: number } | null,
  b: { x0: number; y0: number; x1: number; y1: number } | null,
): number {
  if (!a || !b) return 0;
  const ix0 = Math.max(a.x0, b.x0);
  const iy0 = Math.max(a.y0, b.y0);
  const ix1 = Math.min(a.x1, b.x1);
  const iy1 = Math.min(a.y1, b.y1);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  const areaA = Math.max(0, a.x1 - a.x0) * Math.max(0, a.y1 - a.y0);
  const areaB = Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
  const union = areaA + areaB - inter;
  return union > 1e-9 ? inter / union : 0;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 1e-9 && nb <= 1e-9) return 1;
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  return dot / Math.sqrt(na * nb);
}

type EvalContext = {
  allowedColorCount?: number;
  checkSpatial: boolean;
};

function candidateIsPlausible(
  grid: readonly number[],
  reference: readonly number[],
  cols: number,
  rows: number,
  context: EvalContext,
): boolean {
  const n = cols * rows;
  if (n <= 0) return false;
  let mine = 0;
  const colors = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (grid[i] >= 0) {
      mine++;
      colors.add(grid[i]);
    }
  }
  if (mine < 4) return false;
  const fill = mine / n;
  if (fill < 0.03 || fill > 0.96) return false;

  let refBeads = 0;
  const refColors = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (reference[i] >= 0) {
      refBeads++;
      refColors.add(reference[i]);
    }
  }
  // A multi-colour reference collapsing to a single flat blob is the signature
  // of a dead-black or thresholded model response, unless the stock filter
  // itself allows only one colour.
  if (
    refColors.size >= 3 &&
    context.allowedColorCount !== 1 &&
    colors.size <= 1
  ) {
    return false;
  }
  if (context.checkSpatial && refBeads >= 16) {
    const quadSim = cosineSimilarity(
      quadrantDensityOf(grid, cols, rows),
      quadrantDensityOf(reference, cols, rows),
    );
    const boxOverlap = boxIoU(
      occupancyBoundingBox(grid, cols, rows),
      occupancyBoundingBox(reference, cols, rows),
    );
    if (Math.max(quadSim, boxOverlap) < 0.45) return false;
  }
  return true;
}

type Scored = { grid: number[]; score: number; colors: number; beads: number };

// Score one sampled candidate.
function evaluate(
  raw: readonly number[],
  input: RepairInput,
  cols: number,
  rows: number,
  context: EvalContext,
): Scored | null {
  // The same structural pass the local route uses, so both routes get identical
  // clean-up and the scores are directly comparable.
  const repaired = repairScannedGrid(raw, cols, rows, paletteOklab, {
    maxColors: input.maxColors ?? 16,
    strictMaxColors: input.maxColors !== undefined,
    fillNeighbours: 5,
  });
  if (
    !candidateIsPlausible(repaired.grid, input.grid, cols, rows, context)
  )
    return null;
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
    {
      maxColors: input.maxColors ?? 16,
      strictMaxColors: input.maxColors !== undefined,
      fillNeighbours: 5,
    },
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

  // Detect a local draft poisoned by background overflow (e.g. a cutting mat
  // misread as ~2200 phantom beads). Its craft score can be near 100, so using
  // it as an absolute baseline would reject a clean chart that correctly
  // extracted the subject. When that happened and the model's candidate has a
  // clean frame, the candidate wins without the baseline veto.
  let refBeads = 0;
  for (let i = 0; i < cols * rows; i++) {
    if (input.grid[i] >= 0) refBeads++;
  }
  const refFill = cols * rows ? refBeads / (cols * rows) : 0;
  const refBorderFill = borderFillOf(input.grid, cols, rows);
  const localOverflow =
    input.baselineScore === undefined &&
    (refFill > 0.85 ||
      (cols >= 6 && rows >= 6 && refBorderFill > 0.35));
  const context: EvalContext = {
    allowedColorCount: allowed?.size,
    checkSpatial: !localOverflow,
  };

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
    const raw = sampleModelImageWithAutoLattice(img, cols, rows, allowed);
    const result = evaluate(raw, input, cols, rows, context);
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

  const totalCells = cols * rows;
  const candFill = totalCells ? best.beads / totalCells : 0;
  const candBorderFill = borderFillOf(best.grid, cols, rows);
  const bypassBaseline =
    localOverflow &&
    (candBorderFill < refBorderFill * 0.6 ||
      (candFill <= 0.8 && (candFill < refFill || candFill <= 0.5)));

  // Even a plausible candidate can be no better than the local draft. In that
  // case the local repaired grid must be kept for real -- returning the model's
  // grid while only flagging `fellBack` silently shipped the worse chart.
  // The one exception is a local draft that overflowed its frame with phantom
  // background beads: its inflated craft score is not a meaningful baseline.
  if (!bypassBaseline && best.score <= baseline) {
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
