import { rgbToOklab } from "./color";
import { DEFAULT_CELL_PX } from "./homography";
import type {
  CellFeature,
  ExtractFeaturesOptions,
  AlignedLattice,
} from "./board-scan-types";
import {
  assertBoardSize,
  cellTouchesNormalizedRegions,
} from "./board-scan-shared";

// ---------------------------------------------------------------------------
// Step 2 + 3: per-cell sampling
// ---------------------------------------------------------------------------

const HOLE_RADIUS = 0.28;
const WALL_INNER = 0.3;
const WALL_OUTER = 0.72;
const TRIM_BRIGHT = 0.22;
const TRIM_DARK = 0.15;
const TRIM_BRIGHT_WATERMARK = 0.48;
const TRIM_DARK_WATERMARK = 0.25;

type Samples = {
  l: Float64Array;
  a: Float64Array;
  b: Float64Array;
  count: number;
};

function collect(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  rInner: number,
  rOuter: number,
  samples: Samples,
): number {
  let count = 0;
  const rOuter2 = rOuter * rOuter,
    rInner2 = rInner * rInner;
  const x0 = Math.max(0, Math.floor(cx - rOuter));
  const x1 = Math.min(width - 1, Math.ceil(cx + rOuter));
  const y0 = Math.max(0, Math.floor(cy - rOuter));
  const y1 = Math.min(height - 1, Math.ceil(cy + rOuter));
  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy;
    const dy2 = dy * dy;
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx;
      const d2 = dx * dx + dy2;
      if (d2 > rOuter2 || d2 < rInner2) continue;
      const o = (y * width + x) * 4;
      if (rgba[o + 3] < 32) continue;
      const lab = rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]);
      if (count >= samples.l.length) break;
      samples.l[count] = lab[0];
      samples.a[count] = lab[1];
      samples.b[count] = lab[2];
      count++;
    }
  }
  samples.count = count;
  return count;
}

const SAMPLE_CAPACITY = 4096;

// Locate the true bead centre within +/- 3px.
//
// The original approach minimised wall-ring colour variance, but a white bead's
// dark centre hole is exactly what drags that statistic: the ring slides onto
// the hole and the result pins to the edge of the search window, which then
// averages the hole away and makes a white bead look like a bare peg.
//
// Instead, search for the point where the innermost disc is darkest relative to
// the surrounding ring. A bare peg has almost no such contrast, so the shift is
// only applied when the signal is clearly above noise -- otherwise a flat cell
// would drift to the window edge and start sampling its neighbour's bead.
function createCentreScratch(radius: number) {
  const extent = Math.ceil(radius * WALL_OUTER) + 4;
  const stride = 2 * extent + 1;
  return {
    extent,
    stride,
    light: new Float64Array(stride * stride),
    hole: new Int32Array(SAMPLE_CAPACITY),
    ring: new Int32Array(SAMPLE_CAPACITY),
  };
}

function refineCentre(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  scratch: ReturnType<typeof createCentreScratch>,
): [number, number] {
  const { extent, stride, light, hole, ring } = scratch;
  const x0 = Math.floor(cx) - extent,
    y0 = Math.floor(cy) - extent;
  const hole2 = (radius * HOLE_RADIUS) ** 2;
  const inner2 = (radius * WALL_INNER) ** 2;
  const outer2 = (radius * WALL_OUTER) ** 2;
  let holes = 0,
    rings = 0;
  for (let y = 0; y < stride; y++) {
    const py = y0 + y,
      dy = py + 0.5 - cy;
    for (let x = 0; x < stride; x++) {
      const px = x0 + x,
        dx = px + 0.5 - cx;
      const off = y * stride + x;
      const d2 = dx * dx + dy * dy;
      if (d2 <= hole2 && holes < hole.length) hole[holes++] = off;
      if (d2 >= inner2 && d2 <= outer2 && rings < ring.length) ring[rings++] = off;
      const o = (py * width + px) * 4;
      light[off] =
        px >= 0 && py >= 0 && px < width && py < height && rgba[o + 3] >= 32
          ? rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2])[0]
          : NaN;
    }
  }
  function mean(offsets: Int32Array, count: number, delta: number) {
    let sum = 0,
      n = 0;
    for (let k = 0; k < count; k++) {
      const l = light[offsets[k] + delta];
      if (Number.isFinite(l)) {
        sum += l;
        n++;
      }
    }
    return n < 4 ? NaN : sum / n;
  }
  function measure(dx: number, dy: number) {
    const delta = dy * stride + dx;
    return mean(ring, rings, delta) - mean(hole, holes, delta);
  }
  const baseline = measure(0, 0);
  if (!Number.isFinite(baseline)) return [0, 0];
  let bestDx = 0,
    bestDy = 0,
    best = baseline;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      if (dx === 0 && dy === 0) continue;
      const contrast = measure(dx, dy) - (dx * dx + dy * dy) * 1e-5;
      if (contrast > best) {
        best = contrast;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  // Require a strong improvement before moving, and never accept a shift that
  // lands on the edge of the search window. Resampling makes every cell slightly
  // blurry, so a bare peg produces a broad, shallow contrast bump that would
  // otherwise push the sample ring onto a neighbouring bead.
  const gain = best - baseline;
  const atEdge = Math.abs(bestDx) === 3 || Math.abs(bestDy) === 3;
  if (gain < 0.06 || atEdge) return [0, 0];
  return [bestDx, bestDy];
}

// Sort by L and average the middle band, dropping specular highlights on the
// bright end and self-shadow on the dark end. Inside watermark / flash-glare
// boxes a stronger upper-tail trim strips white strokes before colour matching.
function trimmedWallLab(
  samples: Samples,
  trimDark = TRIM_DARK,
  trimBright = TRIM_BRIGHT,
): {
  lab: [number, number, number];
  variance: number;
} {
  const n = samples.count;
  if (n === 0) return { lab: [0, 0, 0], variance: 0 };
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => samples.l[i] - samples.l[j],
  );
  const lo = Math.min(n - 1, Math.floor(n * trimDark));
  const hi = Math.max(lo + 1, Math.ceil(n * (1 - trimBright)));
  let sl = 0,
    sa = 0,
    sb = 0;
  const kept: number[] = [];
  for (let k = lo; k < hi; k++) {
    const i = order[k];
    sl += samples.l[i];
    sa += samples.a[i];
    sb += samples.b[i];
    kept.push(i);
  }
  const m = kept.length;
  const meanL = sl / m,
    meanA = sa / m,
    meanB = sb / m;
  let variance = 0;
  for (const i of kept) {
    const dl = samples.l[i] - meanL;
    const da = samples.a[i] - meanA;
    const db = samples.b[i] - meanB;
    variance += dl * dl + da * da + db * db;
  }
  return { lab: [meanL, meanA, meanB], variance: variance / m };
}

// Radial luminance gradient across the rim: a real bead has a closed edge,
// an empty peg or a flat table does not.
function rimGradient(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  scratch: Samples,
): number {
  const inner = collect(
    rgba,
    width,
    height,
    cx,
    cy,
    radius * 0.78,
    radius * 0.86,
    scratch,
  );
  if (inner < 4) return 0;
  let innerL = 0;
  for (let i = 0; i < inner; i++) innerL += scratch.l[i];
  innerL /= inner;
  const outer = collect(
    rgba,
    width,
    height,
    cx,
    cy,
    radius * 0.93,
    radius * 1.0,
    scratch,
  );
  if (outer < 4) return 0;
  let outerL = 0;
  for (let i = 0; i < outer; i++) outerL += scratch.l[i];
  outerL /= outer;
  return Math.abs(innerL - outerL);
}

export function extractBoardFeatures(
  warpedRgba: Uint8ClampedArray,
  w: number,
  h: number,
  cellPx = DEFAULT_CELL_PX,
  lattice?: AlignedLattice,
  bufferWidth?: number,
  bufferHeight?: number,
  options?: ExtractFeaturesOptions,
): CellFeature[] {
  assertBoardSize(w, h);
  const width = bufferWidth ?? w * cellPx,
    height = bufferHeight ?? h * cellPx;
  const features: CellFeature[] = new Array(w * h);
  const scratch: Samples = {
    l: new Float64Array(SAMPLE_CAPACITY),
    a: new Float64Array(SAMPLE_CAPACITY),
    b: new Float64Array(SAMPLE_CAPACITY),
    count: 0,
  };
  const holeScratch: Samples = {
    l: new Float64Array(SAMPLE_CAPACITY),
    a: new Float64Array(SAMPLE_CAPACITY),
    b: new Float64Array(SAMPLE_CAPACITY),
    count: 0,
  };
  const useLattice =
    !!lattice &&
    lattice.cols === w &&
    lattice.rows === h &&
    lattice.pitchX > 0 &&
    lattice.pitchY > 0;
  const radius = useLattice
    ? Math.min(lattice!.pitchX, lattice!.pitchY) / 2
    : cellPx / 2;
  const centreScratch = createCentreScratch(radius);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const nominalX = useLattice
        ? lattice!.phaseX + (i + 0.5) * lattice!.pitchX
        : (i + 0.5) * cellPx;
      const nominalY = useLattice
        ? lattice!.phaseY + (j + 0.5) * lattice!.pitchY
        : (j + 0.5) * cellPx;
      const [dx, dy] = refineCentre(
        warpedRgba,
        width,
        height,
        nominalX,
        nominalY,
        radius,
        centreScratch,
      );
      const cx = nominalX + dx,
        cy = nominalY + dy;
      const wallCount = collect(
        warpedRgba,
        width,
        height,
        cx,
        cy,
        radius * WALL_INNER,
        radius * WALL_OUTER,
        scratch,
      );
      const inWatermark = cellTouchesNormalizedRegions(
        i,
        j,
        w,
        h,
        options?.watermarkRegions,
      );
      const wall =
        wallCount > 0
          ? trimmedWallLab(
              scratch,
              inWatermark ? TRIM_DARK_WATERMARK : TRIM_DARK,
              inWatermark ? TRIM_BRIGHT_WATERMARK : TRIM_BRIGHT,
            )
          : { lab: [0, 0, 0] as [number, number, number], variance: 0 };
      const holeCount = collect(
        warpedRgba,
        width,
        height,
        cx,
        cy,
        0,
        radius * HOLE_RADIUS,
        holeScratch,
      );
      let holeL = 0;
      if (holeCount > 0) {
        for (let k = 0; k < holeCount; k++) holeL += holeScratch.l[k];
        holeL /= holeCount;
      }
      features[j * w + i] = {
        wallLab: wall.lab,
        holeL,
        rimGrad: rimGradient(
          warpedRgba,
          width,
          height,
          cx,
          cy,
          radius,
          scratch,
        ),
        wallVar: wall.variance,
        centerOffset: [dx, dy],
      };
    }
  }
  return features;
}
