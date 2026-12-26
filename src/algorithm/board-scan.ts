import {
  type OklabTuple,
  paletteCodes,
  paletteOklab,
  rgbToOklab,
} from "./color";

// Reverse-engineering a photographed bead board back into a bead grid.
//
// Everything here is pure array math: no DOM, no Canvas, no Image. That keeps
// the module usable from a Web Worker and testable in Node.
//
// Pipeline (see docs/board-scan-spec.md):
//   1. isConvexClockwiseQuad / computeHomography / warpBoardImage
//      -> perspective-correct, axis-aligned RGBA buffer
//   2. extractBoardFeatures
//      -> per-cell rim-free colour, hole luminance, rim gradient
//   3. resolveBoardGrid
//      -> occupancy split, 2D shading flattening, anchor white balance,
//         nearest palette lookup

export type Point2D = { x: number; y: number };

export type QuadCorners = readonly [Point2D, Point2D, Point2D, Point2D];

// Row-major 3x3 with h33 fixed at 1: [h11, h12, h13, h21, h22, h23, h31, h32, 1].
export type HomographyMatrix = Float64Array;

export type CellFeature = {
  wallLab: [number, number, number];
  holeL: number;
  rimGrad: number;
  wallVar: number;
  centerOffset: [number, number];
};

export type AnchorCalibration = { cellIndex: number; paletteId: number };

export type BoardScanKind = "pegboard_wip" | "ironed_piece";

export type BoardScanBackgroundType =
  | "pegboard"
  | "grid_mat"
  | "plain"
  | "unknown";

export type DominantColorPrior = {
  hex?: string;
  mardCode?: string;
  weight?: number;
};

export type BoardScanOptions = {
  emptySensitivity?: number;
  emptySeedCells?: number[];
  anchors?: AnchorCalibration[];
  shadingCompensation?: boolean;
  maxColors?: number;
  allowedPaletteIds?: number[];
  preselectedPaletteIds?: readonly number[];
  estimatedColorCount?: number;
  watermarkInpaint?: boolean;
  spatialCoherence?: boolean;
  scanKind?: BoardScanKind;
  backgroundType?: BoardScanBackgroundType;
  // Watermark boxes in normalised [xmin, ymin, xmax, ymax] (0..1) coordinates.
  watermarkRegions?: readonly (readonly [number, number, number, number])[];
  // Intrinsic colours reported by the VLM, used to estimate a gentle white
  // balance and to nudge near-tied palette matches.
  dominantColors?: readonly DominantColorPrior[];
  autoWhiteBalance?: boolean;
  // Optional VLM subject box / lighting cast diagnosis, normalised to 0..1.
  subjectBox?: readonly [number, number, number, number];
  lightingCast?: {
    kind?: string;
    aOffset?: number;
    bOffset?: number;
    note?: string;
  } | null;
};

export type ExtractFeaturesOptions = {
  watermarkRegions?: readonly (readonly [number, number, number, number])[];
};

export type VlmLatticeReconcileInput = {
  vlmCols: number;
  vlmRows: number;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  scanKind?: BoardScanKind;
  subjectBox?: readonly [number, number, number, number];
  ignoreRegions?: readonly (readonly [number, number, number, number])[];
};

export type VlmLatticeReconcileResult = {
  cols: number;
  rows: number;
  subdivFactor: number | null;
  lattice: AlignedLattice;
};

// A lattice recovered from an already-rectified buffer by `alignLatticePhase`.
// Coordinates are in that buffer's pixels; cell (i, j) has its centre at
// (phaseX + (i + 0.5) * pitchX, phaseY + (j + 0.5) * pitchY).
export type AlignedLattice = {
  cols: number;
  rows: number;
  pitchX: number;
  pitchY: number;
  phaseX: number;
  phaseY: number;
  confidence: number;
};

export type PhaseAlignmentOptions = {
  expectedCols?: number;
  expectedRows?: number;
  minCols?: number;
  maxCols?: number;
  scanKind?: BoardScanKind;
  subjectBox?: readonly [number, number, number, number];
  ignoreRegions?: readonly (readonly [number, number, number, number])[];
};

export type BoardScanResult = {
  grid: number[];
  occupied: Uint8Array;
  lowConfidenceCells: number[];
  inpaintedWatermarkCells: number[];
  estimatedBoardLab: [number, number, number];
};

const DEFAULT_CELL_PX = 24;
const EMPTY_CELL = -1;

// ---------------------------------------------------------------------------
// Step 1: projective rectification
// ---------------------------------------------------------------------------

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function quadArea(corners: QuadCorners): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i],
      b = corners[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

// Reject self-intersecting or nearly collinear quads before they poison the
// 8x8 solve. Corners are expected in TL, TR, BR, BL order.
export function isConvexClockwiseQuad(corners: QuadCorners): boolean {
  for (const p of corners) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  }
  if (quadArea(corners) <= 64) return false;
  // Screen space is y-down, so a clockwise traversal gives positive cross
  // products everywhere. A single negative sign means a reflex corner.
  for (let i = 0; i < 4; i++) {
    const sign = cross(corners[i], corners[(i + 1) % 4], corners[(i + 2) % 4]);
    if (sign <= 0) return false;
  }
  return true;
}

// Solve the 8 unknowns of the plane-to-plane homography mapping
// (u, v) in [0, w] x [0, h] onto the quad in source-image pixels.
export function computeHomography(
  w: number,
  h: number,
  corners: QuadCorners,
): HomographyMatrix {
  const dstU = [0, w, w, 0];
  const dstV = [0, 0, h, h];
  // Unknowns ordered [h11, h12, h13, h21, h22, h23, h31, h32].
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstU[i],
      v = dstV[i],
      x = corners[i].x,
      y = corners[i].y;
    a.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
    b.push(x);
    a.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
    b.push(y);
  }
  const h8 = solve8(a, b);
  return Float64Array.from([...h8, 1]);
}

// Gaussian elimination with partial pivoting on an 8x8 system.
function solve8(a: number[][], b: number[]): number[] {
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) {
      throw new Error("四角退化，无法计算透视变换");
    }
    if (pivot !== col) {
      [a[pivot], a[col]] = [a[col], a[pivot]];
      [b[pivot], b[col]] = [b[col], b[pivot]];
    }
    const diag = a[col][col];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / diag;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Array<number>(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x;
}

export type WarpResult = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
};

// Bilinear inverse-map the quad onto a (w * cellPx) x (h * cellPx) buffer.
export function warpBoardImage(
  srcRgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  w: number,
  h: number,
  H: HomographyMatrix,
  cellPx = DEFAULT_CELL_PX,
): WarpResult {
  // A one-pixel warp also serves arbitrary-size image probes and reference crops.
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw Error("透视尺寸必须是正整数");
  const outW = w * cellPx,
    outH = h * cellPx;
  const out = new Uint8ClampedArray(outW * outH * 4);
  const [h11, h12, h13, h21, h22, h23, h31, h32, h33] = H;
  for (let py = 0; py < outH; py++) {
    // Map the pixel centre back into the target plane.
    const v = (py + 0.5) / cellPx;
    for (let px = 0; px < outW; px++) {
      const u = (px + 0.5) / cellPx;
      const denom = h31 * u + h32 * v + h33;
      if (denom === 0) continue;
      const sx = (h11 * u + h12 * v + h13) / denom - 0.5;
      const sy = (h21 * u + h22 * v + h23) / denom - 0.5;
      const o = (py * outW + px) * 4;
      if (sx < 0 || sy < 0 || sx >= srcWidth - 1 || sy >= srcHeight - 1) {
        continue;
      }
      const x0 = Math.floor(sx),
        y0 = Math.floor(sy);
      const fx = sx - x0,
        fy = sy - y0;
      const i00 = (y0 * srcWidth + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + srcWidth * 4;
      const i11 = i01 + 4;
      const w00 = (1 - fx) * (1 - fy),
        w10 = fx * (1 - fy),
        w01 = (1 - fx) * fy,
        w11 = fx * fy;
      for (let c = 0; c < 4; c++) {
        out[o + c] =
          srcRgba[i00 + c] * w00 +
          srcRgba[i10 + c] * w10 +
          srcRgba[i01 + c] * w01 +
          srcRgba[i11 + c] * w11;
      }
    }
  }
  return { rgba: out, width: outW, height: outH };
}

// ---------------------------------------------------------------------------
// Step 2 + 3: per-cell sampling
// ---------------------------------------------------------------------------

const HOLE_RADIUS = 0.28;
const WALL_INNER = 0.3;
const WALL_OUTER = 0.72;
const RIM_INNER = 0.73;
const RIM_OUTER = 0.95;
const TRIM_BRIGHT = 0.22;
const TRIM_DARK = 0.15;
const TRIM_BRIGHT_WATERMARK = 0.48;
const TRIM_DARK_WATERMARK = 0.25;
// How far a cell's centre must sit in the *peg* direction before its signed
// contrast is allowed to override colour evidence. Bare pegs on the real boards
// measure well past this (about -0.02), and beads land on the other side.
const PEG_SIGN_MARGIN = 0.004;

// A cell whose rim gradient stays under this carries no moulded bead's outer
// ring, so it is a bare peg (or flat board). Measured on both synthetic
// fixtures and the real photos: every real bead exceeds 0.03 while every bare
// peg sits under 0.005, so there is an order of magnitude of headroom. Used only
// to select which cells vote on the peg sign -- the classification threshold
// itself is sensitivity-dependent and lives further down.
const RIM_FREE_MAX = 0.015;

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
function refineCentre(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  scratch: Samples,
): [number, number] {
  const measure = (px: number, py: number): number => {
    const holeN = collect(
      rgba,
      width,
      height,
      px,
      py,
      0,
      radius * HOLE_RADIUS,
      scratch,
    );
    if (holeN < 4) return NaN;
    let holeL = 0;
    for (let i = 0; i < holeN; i++) holeL += scratch.l[i];
    holeL /= holeN;
    const ringN = collect(
      rgba,
      width,
      height,
      px,
      py,
      radius * WALL_INNER,
      radius * WALL_OUTER,
      scratch,
    );
    if (ringN < 4) return NaN;
    let ringL = 0;
    for (let i = 0; i < ringN; i++) ringL += scratch.l[i];
    ringL /= ringN;
    return ringL - holeL;
  };
  const baseline = measure(cx, cy);
  if (!Number.isFinite(baseline)) return [0, 0];
  let bestDx = 0,
    bestDy = 0,
    best = baseline;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      if (dx === 0 && dy === 0) continue;
      const contrast = measure(cx + dx, cy + dy) - (dx * dx + dy * dy) * 1e-5;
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

// ---------------------------------------------------------------------------
// Sub-pixel lattice locking
// ---------------------------------------------------------------------------
//
// The cell grid used to be "whatever size the user typed, split evenly". In a
// real photo that assumption fails catastrophically: one bead of error in the
// count turns into a half-cell phase drift midway across the frame, and every
// sampling ring then rides the seam between two beads (a moire). This stage
// estimates the true pitch and phase from the image itself.
//
// The 1x/2x ambiguity is real: a bead's centre hole and the seam between beads
// both produce periodic edges, so autocorrelation can peak at half or twice the
// true pitch. We disambiguate by testing each candidate grid's wall-ring colour
// variance: on the true lattice every ring sits on one bead wall, while a
// harmonic grid puts half its rings on holes or seams and their variance jumps.

type AxisCandidate = {
  pitch: number; // in source pixels
  phase: number; // left edge of cell 0, in source pixels
  boundary: number;
  cols: number;
  confidence: number;
  autocorr: number;
  activeFirst: number;
  activeLast: number;
};

function sampleProfile(profile: Float64Array, pos: number): number {
  const i = Math.floor(pos);
  const f = pos - i;
  const n = profile.length;
  const a = profile[Math.max(0, Math.min(n - 1, i))];
  const b = profile[Math.max(0, Math.min(n - 1, i + 1))];
  return a + (b - a) * f;
}

// Continuous-lag Pearson autocorrelation over the overlap window. Unlike the
// old integer-lag sum divided by (n - lag), this is bounded to [-1, 1] and
// never inflates long-lag harmonics. It also works on fractional pitches such
// as 20.4 px. A real sub-period repeats (positive correlation); a harmonic
// division lands the seam on the bead wall (negative correlation).
function fractionalAutocorr(
  profile: Float64Array,
  first: number,
  last: number,
  lag: number,
): number {
  if (
    !(lag > 0) ||
    !Number.isFinite(lag) ||
    first < 0 ||
    last < first ||
    last - first + 1 <= lag + 2
  ) {
    return 0;
  }
  const from = first;
  const to = Math.floor(last - lag);
  const n = to - from + 1;
  if (n < 4) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = from; i <= to; i++) {
    meanA += profile[i];
    meanB += sampleProfile(profile, i + lag);
  }
  meanA /= n;
  meanB /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = from; i <= to; i++) {
    const a = profile[i] - meanA;
    const b = sampleProfile(profile, i + lag) - meanB;
    cov += a * b;
    va += a * a;
    vb += b * b;
  }
  const denom = Math.sqrt(va * vb);
  return denom > 1e-12 ? cov / denom : 0;
}

function smoothProfile(profile: Float64Array): Float64Array {
  const n = profile.length;
  const out = new Float64Array(n);
  if (!n) return out;
  for (let i = 0; i < n; i++) {
    const a = profile[Math.max(0, i - 1)];
    const b = profile[i];
    const c = profile[Math.min(n - 1, i + 1)];
    out[i] = 0.25 * a + 0.5 * b + 0.25 * c;
  }
  return out;
}

function activeSpanOf(profile: Float64Array): [number, number] {
  let maxProfile = 0;
  for (let i = 0; i < profile.length; i++) {
    if (profile[i] > maxProfile) maxProfile = profile[i];
  }
  if (maxProfile <= 1e-9) return [-1, -1];
  const threshold = maxProfile * 0.04;
  let first = -1;
  let last = -1;
  for (let i = 0; i < profile.length; i++) {
    if (profile[i] >= threshold) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) first = 0;
  if (last < first) last = first;
  return [first, last];
}

// Complex-exponential Fourier energy over the active span. This is a genuine
// sub-pixel period detector: unlike integer-lag autocorrelation it can lock on
// a fractional pitch such as 20.4 px, and we do not divide by (n - lag), which
// used to inflate long-lag harmonics into winning candidates.
function fourierEnergy(
  profile: Float64Array,
  first: number,
  last: number,
  period: number,
): number {
  if (!(period > 0) || !Number.isFinite(period) || last < first) return 0;
  const n = last - first + 1;
  let mean = 0;
  for (let i = first; i <= last; i++) mean += profile[i];
  mean /= n;
  let re = 0;
  let im = 0;
  const omega = (Math.PI * 2) / period;
  for (let i = first; i <= last; i++) {
    const d = profile[i] - mean;
    if (d === 0) continue;
    const ang = omega * i;
    re += d * Math.cos(ang);
    im += d * Math.sin(ang);
  }
  return (re * re + im * im) / (n * n);
}

function normalizedPeriodicity(
  profile: Float64Array,
  first: number,
  last: number,
  period: number,
): number {
  if (!(period > 0) || last < first) return 0;
  const n = last - first + 1;
  let mean = 0;
  for (let i = first; i <= last; i++) mean += profile[i];
  mean /= n;
  let variance = 0;
  for (let i = first; i <= last; i++) {
    const d = profile[i] - mean;
    variance += d * d;
  }
  variance /= n;
  if (variance <= 1e-12) return 0;
  const energy = fourierEnergy(profile, first, last, period);
  return Math.max(0, Math.min(1, (2 * energy) / variance));
}

function dampCoarseSpikes(
  profile: Float64Array,
  first: number,
  last: number,
): Float64Array {
  if (first < 0 || last <= first + 3) return profile;
  let sum = 0;
  for (let i = first; i <= last; i++) sum += profile[i];
  const mean = sum / (last - first + 1);
  const minPeak = mean * 0.2;
  const peaks: number[] = [];
  let maxVal = 0;
  for (let i = first; i <= last; i++) {
    const v = profile[i];
    if (v > maxVal) maxVal = v;
    const prev = profile[Math.max(first, i - 1)];
    const next = profile[Math.min(last, i + 1)];
    if (v >= prev && v >= next && v > minPeak) peaks.push(v);
  }
  if (peaks.length < 4) return profile;
  peaks.sort((a, b) => a - b);
  const p45 = peaks[Math.min(peaks.length - 1, Math.floor(peaks.length * 0.45))];
  const cap = p45 * 2.0;
  if (!(cap > 0) || maxVal <= cap) return profile;
  const clipped = new Float64Array(profile.length);
  for (let i = 0; i < profile.length; i++) {
    clipped[i] = Math.min(profile[i], cap);
  }
  return smoothProfile(clipped);
}

function collectRefinedPeaks(
  profile: Float64Array,
  first: number,
  last: number,
  lo: number,
  hi: number,
  kMin: number,
  kMax: number,
  activeSpan: number,
  maxPeaks: number,
): number[] {
  const raw: { p: number; score: number }[] = [];
  for (let k = kMin; k <= kMax; k++) {
    const p = activeSpan / k;
    if (p < lo * 0.85 || p > hi * 1.15) continue;
    raw.push({ p, score: fourierEnergy(profile, first, last, p) });
  }
  if (!raw.length) return [];
  raw.sort((a, b) => b.score - a.score);
  const refined: { p: number; score: number }[] = [];
  for (const s of raw.slice(0, Math.min(6, raw.length))) {
    const span = Math.max(0.12, s.p * 0.02);
    const from = Math.max(lo * 0.85, s.p - span);
    const to = Math.min(hi * 1.15, s.p + span);
    let bestP = s.p;
    let bestScore = s.score;
    for (let p = from; p <= to; p += 0.02) {
      const sc = fourierEnergy(profile, first, last, p);
      if (sc > bestScore) {
        bestScore = sc;
        bestP = p;
      }
    }
    refined.push({ p: bestP, score: bestScore });
  }
  refined.sort((a, b) => b.score - a.score);
  const peaks: number[] = [];
  for (const r of refined) {
    if (peaks.every((p) => Math.abs(p - r.p) > Math.max(0.3, r.p * 0.02))) {
      peaks.push(r.p);
    }
    if (peaks.length >= maxPeaks) break;
  }
  return peaks;
}

function periodCandidates(
  profile: Float64Array,
  fineProfile: Float64Array,
  first: number,
  last: number,
  minCols: number,
  maxCols: number,
  expectedCells: number | undefined,
  step = 1,
): number[] {
  if (first < 0 || last < first) return [];
  const activeSpan = Math.max(1, last - first + 1);
  const lo = Math.max(2, activeSpan / maxCols);
  const hi = Math.max(lo + 0.5, activeSpan / Math.max(2, minCols));
  const kMin = Math.max(2, Math.ceil(activeSpan / hi));
  const kMax = Math.min(maxCols, Math.floor(activeSpan / lo));
  const finePeaks = collectRefinedPeaks(
    fineProfile,
    first,
    last,
    lo,
    hi,
    kMin,
    kMax,
    activeSpan,
    4,
  );
  const rawPeaks =
    fineProfile === profile
      ? []
      : collectRefinedPeaks(
          profile,
          first,
          last,
          lo,
          hi,
          kMin,
          kMax,
          activeSpan,
          3,
        );
  const peaks: number[] = [];
  for (const p of [...finePeaks, ...rawPeaks]) {
    if (peaks.every((q) => Math.abs(q - p) > Math.max(0.3, p * 0.02))) {
      peaks.push(p);
    }
    if (peaks.length >= 6) break;
  }
  if (!peaks.length) return [];
  const out: number[] = [];
  const add = (p: number) => {
    if (!(p >= lo * 0.85 && p <= hi * 1.15)) return;
    if (out.some((q) => Math.abs(q - p) < Math.max(0.15, p * 0.005))) return;
    out.push(p);
  };
  for (const p of peaks) add(p);
  if (expectedCells && expectedCells > 0) add(activeSpan / expectedCells);
  const minSubPitchPx = 5.6;
  for (const p of peaks) {
    add(p * 2);
    const half = p / 2;
    if (half * step >= minSubPitchPx) {
      const acRaw = fractionalAutocorr(profile, first, last, half);
      const acFine =
        fineProfile === profile
          ? acRaw
          : fractionalAutocorr(fineProfile, first, last, half);
      if (half * step >= 10 || Math.max(acRaw, acFine) > 0.16) add(half);
    }
    for (const m of [3, 4, 5, 6]) {
      const sub = p / m;
      if (sub * step < minSubPitchPx) continue;
      const acRaw = fractionalAutocorr(profile, first, last, sub);
      const acFine =
        fineProfile === profile
          ? acRaw
          : fractionalAutocorr(fineProfile, first, last, sub);
      if (Math.max(acRaw, acFine) > 0.08) add(sub);
    }
  }
  return out.slice(0, 16);
}

function solveAxisCandidate(
  profile: Float64Array,
  pitch: number,
  expectedCells: number | undefined,
  maxCells: number,
  spanOverride?: readonly [number, number],
): AxisCandidate {
  if (!(pitch > 0) || !Number.isFinite(pitch) || profile.length < 4) {
    return {
      pitch: 0,
      phase: 0,
      boundary: 0,
      cols: 0,
      confidence: 0,
      autocorr: 0,
      activeFirst: 0,
      activeLast: 0,
    };
  }
  const [first, last] = spanOverride ?? activeSpanOf(profile);
  if (first < 0) {
    return {
      pitch,
      phase: 0,
      boundary: 0,
      cols: expectedCells ?? 0,
      confidence: 0,
      autocorr: 0,
      activeFirst: 0,
      activeLast: 0,
    };
  }
  // Find the phase (left edge of a cell) whose grid lines carry the most edge
  // energy. Fine step so fractional pitches do not quantise away.
  let bestPhase = 0;
  let bestBoundary = -1;
  const steps = Math.max(24, Math.min(192, Math.round(pitch * 8)));
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * pitch;
    const k0 = Math.ceil((first - phase - 0.5) / pitch);
    let sum = 0;
    let count = 0;
    for (let k = k0; ; k++) {
      const pos = phase + k * pitch;
      if (pos > last + 0.5) break;
      const idx = Math.round(pos);
      let e = 0;
      for (let d = -1; d <= 1; d++) {
        const at = idx + d;
        if (at >= 0 && at < profile.length) e = Math.max(e, profile[at]);
      }
      sum += e;
      count++;
    }
    const score = count ? sum / count : 0;
    if (score > bestBoundary) {
      bestBoundary = score;
      bestPhase = phase;
    }
  }

  // Map the active span onto the lattice. `profile[i]` measures the edge
  // between sample i and i+1, so the boundary sits near i + 0.5. The raw count
  // is kept as-is here: the half-cell phase check below adds one cell when the
  // detected edges are bead centres rather than cell boundaries.
  const firstBoundary = Math.round((first + 0.5 - bestPhase) / pitch);
  const lastBoundary = Math.round((last + 0.5 - bestPhase) / pitch);
  const measuredCols = Math.max(1, lastBoundary - firstBoundary);
  const cols = Math.min(maxCells, Math.max(1, measuredCols));
  const origin = bestPhase + firstBoundary * pitch;
  const norm = normalizedPeriodicity(profile, first, last, pitch);
  return {
    pitch,
    phase: origin,
    boundary: bestBoundary,
    cols,
    confidence: Math.max(0, Math.min(1, norm)),
    autocorr: fractionalAutocorr(profile, first, last, pitch),
    activeFirst: first,
    activeLast: last,
  };
}

function ringVarianceForLattice(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  pitchX: number,
  pitchY: number,
  phaseX: number,
  phaseY: number,
  cols: number,
  rows: number,
  mask: (nx: number, ny: number) => boolean,
  borderBgLab?: readonly [number, number, number] | null,
): number {
  if (!(pitchX > 0) || !(pitchY > 0) || cols <= 0 || rows <= 0) return 1;
  const stride = Math.max(1, Math.ceil(Math.sqrt((cols * rows) / 240)));
  let totalVar = 0;
  let cells = 0;
  let fgVar = 0;
  let fgCells = 0;
  for (let j = 0; j < rows; j += stride) {
    for (let i = 0; i < cols; i += stride) {
      const cx = phaseX + (i + 0.5) * pitchX;
      const cy = phaseY + (j + 0.5) * pitchY;
      if (cx < 0 || cy < 0 || cx >= width || cy >= height) continue;
      const nx = cx / width;
      const ny = cy / height;
      if (!mask(nx, ny)) continue;
      let sl = 0,
        sa = 0,
        sb = 0,
        sl2 = 0,
        sa2 = 0,
        sb2 = 0;
      let n = 0;
      for (let a = 0; a < 12; a++) {
        const ang = (a / 12) * Math.PI * 2;
        for (const rf of [0.26, 0.32, 0.37]) {
          const px = Math.floor(cx + Math.cos(ang) * pitchX * rf);
          const py = Math.floor(cy + Math.sin(ang) * pitchY * rf);
          if (px < 0 || py < 0 || px >= width || py >= height) continue;
          const o = (py * width + px) * 4;
          if (rgba[o + 3] < 32) continue;
          const lab = rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]);
          sl += lab[0];
          sa += lab[1];
          sb += lab[2];
          sl2 += lab[0] * lab[0];
          sa2 += lab[1] * lab[1];
          sb2 += lab[2] * lab[2];
          n++;
        }
      }
      if (n < 6) continue;
      const ml = sl / n,
        ma = sa / n,
        mb = sb / n;
      const variance = Math.max(
        0,
        sl2 / n - ml * ml + (sa2 / n - ma * ma) + (sb2 / n - mb * mb),
      );
      totalVar += variance;
      cells++;
      if (borderBgLab) {
        const cpx = Math.min(width - 1, Math.max(0, Math.round(cx)));
        const cpy = Math.min(height - 1, Math.max(0, Math.round(cy)));
        const co = (cpy * width + cpx) * 4;
        const clab = rgbToOklab(rgba[co], rgba[co + 1], rgba[co + 2]);
        const dRing = Math.hypot(
          ml - borderBgLab[0],
          ma - borderBgLab[1],
          mb - borderBgLab[2],
        );
        const dCtr = Math.hypot(
          clab[0] - borderBgLab[0],
          clab[1] - borderBgLab[1],
          clab[2] - borderBgLab[2],
        );
        if (dRing > 0.042 || dCtr > 0.042 || variance > 0.0025) {
          fgVar += variance;
          fgCells++;
        }
      }
    }
  }
  if (borderBgLab && fgCells >= 12 && fgCells >= cells * 0.15) {
    return fgVar / fgCells;
  }
  return cells ? totalVar / cells : 1;
}

function estimateBorderMatLab(
  labL: Float32Array,
  labA: Float32Array,
  labB: Float32Array,
  valid: Uint8Array,
  sw: number,
  sh: number,
): [number, number, number] | null {
  const samples: [number, number, number][] = [];
  // Sample a 2D border band (up to 24px deep) instead of a 1px outer line so
  // a coarse printed grid line sitting right on x=0 or y=0 occupies <12% of
  // samples and never hijacks the background colour cluster.
  const bandX = Math.max(1, Math.min(24, Math.floor(sw * 0.06)));
  const bandY = Math.max(1, Math.min(24, Math.floor(sh * 0.06)));
  const strideX = Math.max(1, Math.floor(sw / 48));
  const strideY = Math.max(1, Math.floor(sh / 48));
  const depthStepX = Math.max(1, Math.floor(bandX / 4));
  const depthStepY = Math.max(1, Math.floor(bandY / 4));
  const seen = new Set<number>();
  const push = (ix: number, iy: number) => {
    if (ix < 0 || iy < 0 || ix >= sw || iy >= sh) return;
    const idx = iy * sw + ix;
    if (!valid[idx] || seen.has(idx)) return;
    seen.add(idx);
    samples.push([labL[idx], labA[idx], labB[idx]]);
  };
  for (let dy = 0; dy < bandY; dy += depthStepY) {
    for (let ix = 0; ix < sw; ix += strideX) {
      push(ix, dy);
      push(ix, sh - 1 - dy);
    }
  }
  for (let dx = 0; dx < bandX; dx += depthStepX) {
    for (let iy = bandY; iy < sh - bandY; iy += strideY) {
      push(dx, iy);
      push(sw - 1 - dx, iy);
    }
  }
  if (samples.length < 16) return null;
  const radius = 0.045;
  let bestIdx = 0;
  let bestCount = 0;
  for (let i = 0; i < samples.length; i++) {
    let count = 0;
    const a = samples[i];
    for (let j = 0; j < samples.length; j++) {
      const b = samples[j];
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= radius) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      bestIdx = i;
    }
  }
  if (bestCount < samples.length * 0.35) return null;
  const center = samples[bestIdx];
  const members = samples.filter(
    (s) =>
      Math.hypot(s[0] - center[0], s[1] - center[1], s[2] - center[2]) <=
      radius,
  );
  if (!members.length) return null;
  const med = (k: 0 | 1 | 2) => {
    const sorted = members.map((m) => m[k]).sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)];
  };
  return [med(0), med(1), med(2)];
}

function emptyAlignedLattice(): AlignedLattice {
  return {
    cols: 0,
    rows: 0,
    pitchX: 0,
    pitchY: 0,
    phaseX: 0,
    phaseY: 0,
    confidence: 0,
  };
}

export function alignLatticePhase(
  warpedRgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: PhaseAlignmentOptions = {},
): AlignedLattice {
  assertBoardSize(options.expectedCols ?? 4, options.expectedRows ?? 4);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 16 ||
    height < 16 ||
    !warpedRgba ||
    warpedRgba.length < width * height * 4
  ) {
    return emptyAlignedLattice();
  }
  const minCols = Math.max(2, options.minCols ?? 4);
  const maxCols = Math.max(minCols, options.maxCols ?? 128);
  const subjectBox = options.subjectBox;
  const ignoreRegions = options.ignoreRegions ?? [];

  const inMask = (nx: number, ny: number): boolean => {
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;
    if (subjectBox) {
      const [x0, y0, x1, y1] = subjectBox;
      if (nx < Math.min(x0, x1) || nx > Math.max(x0, x1)) return false;
      if (ny < Math.min(y0, y1) || ny > Math.max(y0, y1)) return false;
    }
    for (const r of ignoreRegions) {
      if (
        nx >= Math.min(r[0], r[2]) &&
        nx <= Math.max(r[0], r[2]) &&
        ny >= Math.min(r[1], r[3]) &&
        ny <= Math.max(r[1], r[3])
      )
        return false;
    }
    return true;
  };

  const step = Math.max(1, Math.ceil(Math.max(width, height) / 1024));
  const sw = Math.floor((width - 1 - step) / step) + 1;
  const sh = Math.floor((height - 1 - step) / step) + 1;
  if (sw < 8 || sh < 8) return emptyAlignedLattice();

  const labL = new Float32Array(sw * sh);
  const labA = new Float32Array(sw * sh);
  const labB = new Float32Array(sw * sh);
  const valid = new Uint8Array(sw * sh);
  for (let iy = 0; iy < sh; iy++) {
    for (let ix = 0; ix < sw; ix++) {
      const px = ix * step;
      const py = iy * step;
      if (!inMask((px + 0.5) / width, (py + 0.5) / height)) continue;
      const o = (py * width + px) * 4;
      if (warpedRgba[o + 3] < 32) continue;
      const lab = rgbToOklab(warpedRgba[o], warpedRgba[o + 1], warpedRgba[o + 2]);
      const idx = iy * sw + ix;
      labL[idx] = lab[0];
      labA[idx] = lab[1];
      labB[idx] = lab[2];
      valid[idx] = 1;
    }
  }

  const borderBgLab = estimateBorderMatLab(labL, labA, labB, valid, sw, sh);
  const matBg = new Uint8Array(sw * sh);
  if (borderBgLab) {
    const diagR = Math.max(2, Math.min(4, Math.round(3 / step)));
    const nearBg = (idx: number) =>
      Math.hypot(
        labL[idx] - borderBgLab[0],
        labA[idx] - borderBgLab[1],
        labB[idx] - borderBgLab[2],
      ) <= 0.045;
    for (let iy = 0; iy < sh; iy++) {
      for (let ix = 0; ix < sw; ix++) {
        const idx = iy * sw + ix;
        if (!valid[idx]) continue;
        let checked = 0;
        let matched = 0;
        for (const dy of [-diagR, diagR]) {
          const ny = iy + dy;
          if (ny < 0 || ny >= sh) continue;
          for (const dx of [-diagR, diagR]) {
            const nx = ix + dx;
            if (nx < 0 || nx >= sw) continue;
            const nIdx = ny * sw + nx;
            if (!valid[nIdx]) continue;
            checked++;
            if (nearBg(nIdx)) matched++;
          }
        }
        if (checked >= 2 && matched === checked) matBg[idx] = 1;
      }
    }
  }

  const colEdge = new Float64Array(sw);
  const rowEdge = new Float64Array(sh);
  const fgColEdge = new Float64Array(sw);
  const fgRowEdge = new Float64Array(sh);
  let totalEdge = 0;
  let edgeSamples = 0;
  let fgTotalEdge = 0;
  let fgEdgeSamples = 0;
  for (let iy = 0; iy < sh; iy++) {
    for (let ix = 0; ix < sw; ix++) {
      const idx = iy * sw + ix;
      if (!valid[idx]) continue;
      if (ix + 1 < sw && valid[idx + 1]) {
        const dl = labL[idx] - labL[idx + 1];
        const da = labA[idx] - labA[idx + 1];
        const db = labB[idx] - labB[idx + 1];
        const d = Math.sqrt(dl * dl + da * da + db * db);
        colEdge[ix] += d;
        totalEdge += d;
        edgeSamples++;
        if (!matBg[idx] || !matBg[idx + 1]) {
          fgColEdge[ix] += d;
          fgTotalEdge += d;
          fgEdgeSamples++;
        }
      }
      if (iy + 1 < sh && valid[idx + sw]) {
        const dl = labL[idx] - labL[idx + sw];
        const da = labA[idx] - labA[idx + sw];
        const db = labB[idx] - labB[idx + sw];
        const d = Math.sqrt(dl * dl + da * da + db * db);
        rowEdge[iy] += d;
        totalEdge += d;
        edgeSamples++;
        if (!matBg[idx] || !matBg[idx + sw]) {
          fgRowEdge[iy] += d;
          fgTotalEdge += d;
          fgEdgeSamples++;
        }
      }
    }
  }
  if (edgeSamples === 0 || totalEdge / edgeSamples < 1e-4) {
    return emptyAlignedLattice();
  }

  const useFgEdges =
    borderBgLab !== null &&
    fgEdgeSamples >= 32 &&
    fgTotalEdge >= totalEdge * 0.12;
  const colEdgeRaw = useFgEdges ? fgColEdge : colEdge;
  const rowEdgeRaw = useFgEdges ? fgRowEdge : rowEdge;
  const colEdgeS = smoothProfile(colEdgeRaw);
  const rowEdgeS = smoothProfile(rowEdgeRaw);
  const [colFirst, colLast] = activeSpanOf(colEdgeS);
  const [rowFirst, rowLast] = activeSpanOf(rowEdgeS);
  if (colFirst < 0 || rowFirst < 0) return emptyAlignedLattice();

  const colEdgeFine = dampCoarseSpikes(colEdgeS, colFirst, colLast);
  const rowEdgeFine = dampCoarseSpikes(rowEdgeS, rowFirst, rowLast);

  const pxCandidates = periodCandidates(
    colEdgeS,
    colEdgeFine,
    colFirst,
    colLast,
    minCols,
    maxCols,
    options.expectedCols,
    step,
  );
  const pyCandidates = periodCandidates(
    rowEdgeS,
    rowEdgeFine,
    rowFirst,
    rowLast,
    minCols,
    maxCols,
    options.expectedRows,
    step,
  );
  if (!pxCandidates.length || !pyCandidates.length)
    return emptyAlignedLattice();

  const xCandidates = pxCandidates
    .map((p) =>
      solveAxisCandidate(colEdgeFine, p, options.expectedCols, maxCols, [
        colFirst,
        colLast,
      ]),
    )
    .filter((c) => c.pitch > 0 && c.cols > 0);
  const yCandidates = pyCandidates
    .map((p) =>
      solveAxisCandidate(rowEdgeFine, p, options.expectedRows, maxCols, [
        rowFirst,
        rowLast,
      ]),
    )
    .filter((c) => c.pitch > 0 && c.cols > 0);
  if (!xCandidates.length || !yCandidates.length)
    return emptyAlignedLattice();

  const maxEdge = Math.max(
    1e-6,
    Math.max(...colEdgeFine, ...rowEdgeFine),
  );

  let best: {
    x: AxisCandidate;
    y: AxisCandidate;
    ringVar: number;
    score: number;
  } | null = null;
  // Compare all four half-cell phase combinations. A melted, same-colour patch
  // can make the centre holes look like the seams; shifting the grid half a
  // cell (and growing the covered span by one cell on that axis so the subject
  // stays fully inside) is the only way to tell bead centres from seams.
  const halfCombos: readonly (readonly [number, number])[] = [
    [0, 0],
    [0.5, 0],
    [0, 0.5],
    [0.5, 0.5],
  ];
  for (const xc of xCandidates) {
    for (const yc of yCandidates) {
      // Bead cells are square in the rectified plane; reject pairs whose
      // pitches disagree wildly unless the expected grid is rectangular.
      const ratio = xc.pitch / Math.max(1e-6, yc.pitch);
      const expectedRatio =
        options.expectedCols && options.expectedRows
          ? width / options.expectedCols /
            Math.max(1e-6, height / options.expectedRows)
          : 1;
      if (ratio < 0.6 / expectedRatio || ratio > 1.7 * expectedRatio)
        continue;
      for (const [halfX, halfY] of halfCombos) {
        const phaseX = (xc.phase - halfX * xc.pitch) * step;
        const phaseY = (yc.phase - halfY * yc.pitch) * step;
        const colsX = xc.cols + (halfX > 0 ? 1 : 0);
        const rowsY = yc.cols + (halfY > 0 ? 1 : 0);
        const ringVar = ringVarianceForLattice(
          warpedRgba,
          width,
          height,
          xc.pitch * step,
          yc.pitch * step,
          phaseX,
          phaseY,
          colsX,
          rowsY,
          (nx, ny) => inMask(nx, ny),
          borderBgLab,
        );
        const boundary =
          (xc.boundary + yc.boundary) / 2 / maxEdge;
        const acX = xc.autocorr ?? 0;
        const acY = yc.autocorr ?? 0;
        const hasStrong2xParent =
          xCandidates.some(
            (px) =>
              Math.abs(px.pitch / xc.pitch - 2) < 0.08 &&
              (px.autocorr ?? 0) > 0.35,
          ) &&
          yCandidates.some(
            (py) =>
              Math.abs(py.pitch / yc.pitch - 2) < 0.08 &&
              (py.autocorr ?? 0) > 0.35,
          );
        const weakSubHarmonicPenalty =
          (hasStrong2xParent && Math.min(acX, acY) < 0.22) ||
          (Math.min(xc.pitch * step, yc.pitch * step) < 9.5 &&
            Math.min(acX, acY) < 0.18)
            ? 0.035
            : 0;
        const score =
          -ringVar -
          weakSubHarmonicPenalty +
          boundary * 0.003 +
          (Math.max(0, acX) + Math.max(0, acY)) * 0.006;
        if (!best || score > best.score) {
          best = {
            x: {
              ...xc,
              phase: xc.phase - halfX * xc.pitch,
              cols: colsX,
            },
            y: {
              ...yc,
              phase: yc.phase - halfY * yc.pitch,
              cols: rowsY,
            },
            ringVar,
            score,
          };
        }
      }
    }
  }
  if (!best) return emptyAlignedLattice();

  let outPhaseX = best.x.phase * step;
  let outPhaseY = best.y.phase * step;
  let outCols = best.x.cols;
  let outRows = best.y.cols;
  const outPitchX = best.x.pitch * step;
  const outPitchY = best.y.pitch * step;

  // When a uniform border mat/table surrounds an irregular piece (and the
  // caller did not lock expectedCols/Rows), printed coarse mat lines in the
  // outer margin can widen `activeSpanOf` beyond the true bead footprint.
  // Trim leading/trailing columns and rows that contain zero bead-like cells.
  if (
    borderBgLab &&
    (!options.expectedCols || !options.expectedRows) &&
    outCols >= 4 &&
    outRows >= 4 &&
    outPitchX >= 4 &&
    outPitchY >= 4
  ) {
    const isBeadCell = (ci: number, cj: number): boolean => {
      const cx = outPhaseX + (ci + 0.5) * outPitchX;
      const cy = outPhaseY + (cj + 0.5) * outPitchY;
      if (cx < 0 || cy < 0 || cx >= width || cy >= height) return false;
      if (!inMask(cx / width, cy / height)) return false;
      const rL: number[] = [];
      const rA: number[] = [];
      const rB: number[] = [];
      for (let a = 0; a < 12; a++) {
        const ang = (a / 12) * Math.PI * 2;
        const px = Math.floor(cx + Math.cos(ang) * outPitchX * 0.33);
        const py = Math.floor(cy + Math.sin(ang) * outPitchY * 0.33);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const o = (py * width + px) * 4;
        if (warpedRgba[o + 3] < 32) continue;
        const lab = rgbToOklab(
          warpedRgba[o],
          warpedRgba[o + 1],
          warpedRgba[o + 2],
        );
        rL.push(lab[0]);
        rA.push(lab[1]);
        rB.push(lab[2]);
      }
      if (rL.length < 6) return false;
      rL.sort((x, y) => x - y);
      rA.sort((x, y) => x - y);
      rB.sort((x, y) => x - y);
      const mid = Math.floor(rL.length / 2);
      const medDist = Math.hypot(
        rL[mid] - borderBgLab[0],
        rA[mid] - borderBgLab[1],
        rB[mid] - borderBgLab[2],
      );
      if (medDist > 0.048) return true;
      // Check isotropic hole contrast for white/same-tone beads on a light mat:
      // a straight printed line crossing (cx, cy) also darkens 2 opposite ring
      // samples so p20 stays dark, whereas a closed circular bead stays bright.
      let holeSum = 0;
      let holeN = 0;
      for (const [dx, dy] of [
        [0, 0],
        [-0.08, 0],
        [0.08, 0],
        [0, -0.08],
        [0, 0.08],
      ]) {
        const hx = Math.floor(cx + dx * outPitchX);
        const hy = Math.floor(cy + dy * outPitchY);
        if (hx < 0 || hy < 0 || hx >= width || hy >= height) continue;
        const ho = (hy * width + hx) * 4;
        if (warpedRgba[ho + 3] < 32) continue;
        holeSum += rgbToOklab(
          warpedRgba[ho],
          warpedRgba[ho + 1],
          warpedRgba[ho + 2],
        )[0];
        holeN++;
      }
      if (holeN > 0) {
        const holeL = holeSum / holeN;
        const p20L = rL[Math.floor(rL.length * 0.2)];
        if (p20L - holeL > 0.045) return true;
      }
      return false;
    };

    let minI = outCols;
    let maxI = -1;
    let minJ = outRows;
    let maxJ = -1;
    for (let j = 0; j < outRows; j++) {
      for (let i = 0; i < outCols; i++) {
        if (isBeadCell(i, j)) {
          if (i < minI) minI = i;
          if (i > maxI) maxI = i;
          if (j < minJ) minJ = j;
          if (j > maxJ) maxJ = j;
        }
      }
    }
    if (!options.expectedCols && maxI >= minI && maxI - minI + 1 >= minCols) {
      outPhaseX += minI * outPitchX;
      outCols = maxI - minI + 1;
    }
    if (!options.expectedRows && maxJ >= minJ && maxJ - minJ + 1 >= minCols) {
      outPhaseY += minJ * outPitchY;
      outRows = maxJ - minJ + 1;
    }
  }

  const snapExpected = (
    measured: number,
    expected: number | undefined,
  ): number => {
    if (
      expected &&
      expected > 0 &&
      measured > 0 &&
      Math.abs(measured - expected) / expected <= 0.25
    ) {
      return Math.max(1, Math.min(maxCols, expected));
    }
    return Math.max(1, Math.min(maxCols, measured));
  };
  const finalCols = snapExpected(outCols, options.expectedCols);
  const finalRows = snapExpected(outRows, options.expectedRows);

  const meanEdge = totalEdge / edgeSamples;
  const presence = Math.max(0, Math.min(1, meanEdge / 0.002));
  const periodicity = Math.max(
    0,
    Math.min(
      1,
      (normalizedPeriodicity(
        colEdgeFine,
        colFirst,
        colLast,
        best.x.pitch,
      ) +
        normalizedPeriodicity(
          rowEdgeFine,
          rowFirst,
          rowLast,
          best.y.pitch,
        )) /
        2,
    ),
  );
  const ringQuality = 1 - Math.max(0, Math.min(1, best.ringVar / 0.05));
  const confidence = Math.max(
    0,
    Math.min(1, presence * (0.55 * periodicity + 0.45 * ringQuality)),
  );

  return {
    cols: finalCols,
    rows: finalRows,
    pitchX: outPitchX,
    pitchY: outPitchY,
    phaseX: outPhaseX,
    phaseY: outPhaseY,
    confidence,
  };
}

export function validBoardSize(cols: number, rows: number) {
  return [cols, rows].every((n) => Number.isInteger(n) && n >= 4 && n <= 128);
}

export function assertBoardSize(cols: number, rows: number) {
  if (!validBoardSize(cols, rows)) throw Error("宽高必须是 4 到 128 的整数");
}

function pointInNormalizedRegions(
  nx: number,
  ny: number,
  regions: readonly (readonly [number, number, number, number])[] | undefined,
): boolean {
  if (!regions?.length) return false;
  for (const r of regions) {
    if (
      nx >= Math.min(r[0], r[2]) &&
      nx <= Math.max(r[0], r[2]) &&
      ny >= Math.min(r[1], r[3]) &&
      ny <= Math.max(r[1], r[3])
    ) {
      return true;
    }
  }
  return false;
}

// A cell whose bounding box (plus a small safety margin) overlaps a watermark
// rectangle has part of its annulus contaminated by text strokes, so it must
// enter the watermark mask rather than leak into the "clean perimeter" ring.
function cellTouchesNormalizedRegions(
  i: number,
  j: number,
  w: number,
  h: number,
  regions: readonly (readonly [number, number, number, number])[] | undefined,
  padCells = 0.25,
): boolean {
  if (!regions?.length || w <= 0 || h <= 0) return false;
  const cx0 = (i - padCells) / w;
  const cx1 = (i + 1 + padCells) / w;
  const cy0 = (j - padCells) / h;
  const cy1 = (j + 1 + padCells) / h;
  for (const r of regions) {
    const rx0 = Math.min(r[0], r[2]);
    const rx1 = Math.max(r[0], r[2]);
    const ry0 = Math.min(r[1], r[3]);
    const ry1 = Math.max(r[1], r[3]);
    if (cx1 >= rx0 && cx0 <= rx1 && cy1 >= ry0 && cy0 <= ry1) {
      return true;
    }
  }
  return false;
}

// Cross-check VLM estimated dimensions against the local spike-damped fine
// bead lattice. When a vision model counts coarse 2x2..5x5 mat squares instead
// of individual mini-beads, the local lattice sits near an integer multiple k
// on both axes with positive autocorrelation and substantially lower foreground
// ring variance. Non-harmonic differences (e.g. 10 vs 8) are left untouched.
export function reconcileVlmAndLatticeDims(
  input: VlmLatticeReconcileInput,
): VlmLatticeReconcileResult {
  const safeCols = Math.max(4, Math.min(128, Math.round(input.vlmCols || 29)));
  const safeRows = Math.max(4, Math.min(128, Math.round(input.vlmRows || 29)));
  if (
    !validBoardSize(safeCols, safeRows) ||
    !input.rgba ||
    input.width < 32 ||
    input.height < 32 ||
    input.rgba.length < input.width * input.height * 4
  ) {
    return {
      cols: safeCols,
      rows: safeRows,
      subdivFactor: null,
      lattice: emptyAlignedLattice(),
    };
  }
  const lattice = alignLatticePhase(input.rgba, input.width, input.height, {
    minCols: 4,
    maxCols: 128,
    scanKind: input.scanKind,
    subjectBox: input.subjectBox,
    ignoreRegions: input.ignoreRegions,
  });
  if (
    lattice.confidence <= 0.12 ||
    !validBoardSize(lattice.cols, lattice.rows) ||
    lattice.pitchX < 6 ||
    lattice.pitchY < 6
  ) {
    return { cols: safeCols, rows: safeRows, subdivFactor: null, lattice };
  }
  let matchedK: number | null = null;
  for (const k of [2, 3, 4, 5]) {
    const errX = Math.abs(lattice.cols / safeCols - k) / k;
    const errY = Math.abs(lattice.rows / safeRows - k) / k;
    if (errX <= 0.085 && errY <= 0.085) {
      matchedK = k;
      break;
    }
  }
  if (!matchedK) {
    return { cols: safeCols, rows: safeRows, subdivFactor: null, lattice };
  }
  const ignore = input.ignoreRegions ?? [];
  const box = input.subjectBox;
  const inMask = (nx: number, ny: number): boolean => {
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;
    if (box) {
      if (nx < Math.min(box[0], box[2]) || nx > Math.max(box[0], box[2]))
        return false;
      if (ny < Math.min(box[1], box[3]) || ny > Math.max(box[1], box[3]))
        return false;
    }
    return !pointInNormalizedRegions(nx, ny, ignore);
  };
  const coarseCols = Math.max(1, Math.round(lattice.cols / matchedK));
  const coarseRows = Math.max(1, Math.round(lattice.rows / matchedK));
  const varFine = ringVarianceForLattice(
    input.rgba,
    input.width,
    input.height,
    lattice.pitchX,
    lattice.pitchY,
    lattice.phaseX,
    lattice.phaseY,
    lattice.cols,
    lattice.rows,
    inMask,
    null,
  );
  const varCoarse = ringVarianceForLattice(
    input.rgba,
    input.width,
    input.height,
    lattice.pitchX * matchedK,
    lattice.pitchY * matchedK,
    lattice.phaseX,
    lattice.phaseY,
    coarseCols,
    coarseRows,
    inMask,
    null,
  );
  if (varFine < varCoarse * 0.8 && varCoarse - varFine > 0.0018) {
    return {
      cols: lattice.cols,
      rows: lattice.rows,
      subdivFactor: matchedK,
      lattice,
    };
  }
  return { cols: safeCols, rows: safeRows, subdivFactor: null, lattice };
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
        scratch,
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

// ---------------------------------------------------------------------------
// Step 4 + 5: occupancy, shading, calibration, palette mapping
// ---------------------------------------------------------------------------

const labDist = (a: readonly number[], b: readonly number[]) => {
  const dl = a[0] - b[0],
    da = a[1] - b[1],
    db = a[2] - b[2];
  return Math.sqrt(dl * dl + da * da + db * db);
};

function priorTargetLab(
  prior: DominantColorPrior,
): [number, number, number] | null {
  if (prior.mardCode) {
    const idx = paletteCodes.indexOf(prior.mardCode.trim().toUpperCase());
    if (idx >= 0) return paletteOklab[idx];
  }
  if (prior.hex && /^#[0-9a-fA-F]{6}$/.test(prior.hex.trim())) {
    const hex = prior.hex.trim();
    return rgbToOklab(
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    );
  }
  return null;
}

function priorPaletteIds(
  priors: readonly DominantColorPrior[] | undefined,
  allowed: readonly number[] | undefined,
): Set<number> | undefined {
  if (!priors?.length) return undefined;
  const set = new Set<number>();
  for (const prior of priors) {
    if (!prior.mardCode) continue;
    const idx = paletteCodes.indexOf(prior.mardCode.trim().toUpperCase());
    if (idx < 0) continue;
    if (allowed?.length && !allowed.includes(idx)) continue;
    set.add(idx);
  }
  return set.size ? set : undefined;
}

// Pick the reference colour of an empty peg or bare table. Explicit seeds win;
// otherwise look for the brightest, flattest, most ring-free cluster, because a
// bare pegboard is uniformly bright while any bead either darkens the cell or
// carries a chromatic offset.
// Solve a 3x3 linear system by Cramer's rule. Returns null when the matrix is
// singular, which is what a rank-deficient sample set looks like -- degenerate
// input should fall back to "no lighting model" rather than NaN luminance.
function solve3(
  m: readonly (readonly number[])[],
  rhs: readonly number[],
): [number, number, number] | null {
  const det = (a: number[][]) =>
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
    a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m.map((r) => [...r]));
  if (!Number.isFinite(d) || Math.abs(d) < 1e-9) return null;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const rep = m.map((row, r) => row.map((v, k) => (k === c ? rhs[r] : v)));
    out[c] = det(rep) / d;
  }
  return out;
}

function estimateBoardRef(
  features: readonly CellFeature[],
  w: number,
  h: number,
  seeds: readonly number[] | undefined,
  options: {
    scanKind?: BoardScanKind;
    watermarkRegions?: readonly (readonly [number, number, number, number])[];
  } = {},
): [number, number, number] {
  if (seeds && seeds.length) {
    let l = 0,
      a = 0,
      b = 0,
      n = 0;
    for (const idx of seeds) {
      const f = features[idx];
      if (!f) continue;
      l += f.wallLab[0];
      a += f.wallLab[1];
      b += f.wallLab[2];
      n++;
    }
    if (n) return [l / n, a / n, b / n];
  }
  const inWatermark = (
    i: number,
    j: number,
    regions: readonly (readonly [number, number, number, number])[],
  ): boolean => {
    if (!regions.length) return false;
    const nx = (i + 0.5) / Math.max(1, w);
    const ny = (j + 0.5) / Math.max(1, h);
    for (const r of regions) {
      if (
        nx >= Math.min(r[0], r[2]) &&
        nx <= Math.max(r[0], r[2]) &&
        ny >= Math.min(r[1], r[3]) &&
        ny <= Math.max(r[1], r[3])
      )
        return true;
    }
    return false;
  };
  // An ironed piece sits on a table / cutting mat and has no bare peg inside.
  // Never pick "brightest cell in the whole frame": a white bead (H1) near the
  // centre would become the background and every real bead would vanish. The
  // border frame is the table, so cluster the border cells in Oklab and take
  // the densest colour cluster's component-wise median.
  if (options.scanKind === "ironed_piece") {
    const regions = options.watermarkRegions ?? [];
    const borderLabs: [number, number, number][] = [];
    const push = (i: number, j: number) => {
      if (i < 0 || j < 0 || i >= w || j >= h) return;
      if (inWatermark(i, j, regions)) return;
      const f = features[j * w + i];
      if (!f) return;
      borderLabs.push(f.wallLab);
    };
    for (let x = 0; x < w; x++) {
      push(x, 0);
      push(x, h - 1);
    }
    for (let y = 1; y < h - 1; y++) {
      push(0, y);
      push(w - 1, y);
    }
    if (borderLabs.length) {
      const radius = 0.1;
      let bestCenter = 0;
      let bestDensity = -1;
      for (let i = 0; i < borderLabs.length; i++) {
        let density = 0;
        for (let j = 0; j < borderLabs.length; j++) {
          if (labDist(borderLabs[i], borderLabs[j]) <= radius) density++;
        }
        if (density > bestDensity) {
          bestDensity = density;
          bestCenter = i;
        }
      }
      const members: [number, number, number][] = [];
      for (const lab of borderLabs) {
        if (labDist(lab, borderLabs[bestCenter]) <= radius) members.push(lab);
      }
      if (members.length) {
        const median = (k: 0 | 1 | 2): number => {
          const sorted = members.map((m) => m[k]).sort((a, b) => a - b);
          return sorted[Math.floor(sorted.length / 2)];
        };
        return [median(0), median(1), median(2)];
      }
    }
  }
  // A bare peg is the brightest thing on the board, so weight luminance far
  // above flatness. Without that, a large light-coloured bead area can win and
  // every bead then reads as "same as background".
  const scored = features.map((f, idx) => ({
    idx,
    cost:
      (1 - f.wallLab[0]) * 10 +
      Math.hypot(f.wallLab[1], f.wallLab[2]) * 4 +
      f.wallVar * 20 +
      f.rimGrad * 4,
  }));
  scored.sort((x, y) => x.cost - y.cost);
  const take = Math.max(4, Math.round(features.length * 0.12));
  let l = 0,
    a = 0,
    b = 0,
    n = 0;
  for (let k = 0; k < Math.min(take, scored.length); k++) {
    const f = features[scored[k].idx];
    l += f.wallLab[0];
    a += f.wallLab[1];
    b += f.wallLab[2];
    n++;
  }
  return n ? [l / n, a / n, b / n] : [0.92, 0, 0];
}

// Bilinear-ish 2D low-frequency gain field built from a coarse grid of cell
// luminances, so a hand shadow does not push one half of the board two shades
// darker than the other. When an interior motif covers whole blocks, evaluate
// the border-fitted `tilt` plane rather than collapsing to a flat median.
function buildGainField(
  luminance: Float64Array,
  occupiedHint: Uint8Array,
  w: number,
  h: number,
  blocks = 7,
  tilt: readonly [number, number, number] | null = null,
): Float64Array {
  const bw = Math.max(1, Math.ceil(w / blocks));
  const bh = Math.max(1, Math.ceil(h / blocks));
  const gw = Math.ceil(w / bw),
    gh = Math.ceil(h / bh);
  const coarse = new Float64Array(gw * gh).fill(NaN);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let sum = 0,
        n = 0;
      for (let y = gy * bh; y < Math.min(h, (gy + 1) * bh); y++) {
        for (let x = gx * bw; x < Math.min(w, (gx + 1) * bw); x++) {
          const idx = y * w + x;
          if (occupiedHint[idx]) continue;
          sum += luminance[idx];
          n++;
        }
      }
      if (n >= 3) coarse[gy * gw + gx] = sum / n;
    }
  }
  // Fill holes from the smooth tilt plane when fitted, else median of known blocks.
  const known: number[] = [];
  for (const v of coarse) if (!Number.isNaN(v)) known.push(v);
  if (!known.length && !tilt) return new Float64Array(w * h).fill(1);
  known.sort((a, b) => a - b);
  const fallback = known.length
    ? known[Math.floor(known.length / 2)]
    : (tilt?.[0] ?? 1);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const idx = gy * gw + gx;
      if (!Number.isNaN(coarse[idx])) continue;
      if (tilt) {
        const cx = Math.min(w - 1, (gx + 0.5) * bw - 0.5);
        const cy = Math.min(h - 1, (gy + 0.5) * bh - 0.5);
        const nx = cx / Math.max(1, w - 1) - 0.5;
        const ny = cy / Math.max(1, h - 1) - 0.5;
        coarse[idx] = Math.max(
          0.15,
          Math.min(1.0, tilt[0] + tilt[1] * nx + tilt[2] * ny),
        );
      } else {
        coarse[idx] = fallback;
      }
    }
  }
  const field = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / bh - 0.5));
    const y0 = Math.floor(fy),
      y1 = Math.min(gh - 1, y0 + 1),
      ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / bw - 0.5));
      const x0 = Math.floor(fx),
        x1 = Math.min(gw - 1, x0 + 1),
        tx = fx - x0;
      const v0 = coarse[y0 * gw + x0] * (1 - tx) + coarse[y0 * gw + x1] * tx;
      const v1 = coarse[y1 * gw + x0] * (1 - tx) + coarse[y1 * gw + x1] * tx;
      field[y * w + x] = v0 * (1 - ty) + v1 * ty;
    }
  }
  return field;
}

// Nearest palette entry, optionally restricted to a stock subset.
// When `shadowChromaPriority` is true, high-chroma beads that sit slightly
// darker than a bright saturated palette entry down-weight the downward L gap
// so residual local shadow does not push bright yellow/cyan into muddier codes.
function nearestPalette(
  lab: readonly number[],
  allowed: readonly number[] | undefined,
  cache: number[],
  preferred?: Set<number>,
  shadowChromaPriority = false,
): { id: number; distance: number } {
  let best = -1,
    bestDist = Infinity,
    bestRaw = Infinity;
  const srcChroma = Math.hypot(lab[1], lab[2]);
  const metric = (p: readonly number[]) => {
    const dl = lab[0] - p[0];
    const da = lab[1] - p[1];
    const db = lab[2] - p[2];
    if (
      shadowChromaPriority &&
      srcChroma > 0.08 &&
      dl < 0 &&
      dl > -0.18
    ) {
      const wDl = dl * 0.4;
      return Math.sqrt(wDl * wDl + da * da + db * db);
    }
    return Math.sqrt(dl * dl + da * da + db * db);
  };
  const penalize = (id: number, dist: number) =>
    dist - (preferred?.has(id) && dist < 0.085 ? 0.024 : 0);
  const candidates = allowed && allowed.length ? allowed : null;
  if (candidates) {
    for (const id of candidates) {
      const p = paletteOklab[id];
      if (!p) continue;
      const raw = labDist(lab, p);
      const d = penalize(id, metric(p));
      if (d < bestDist) {
        bestDist = d;
        bestRaw = raw;
        best = id;
      }
    }
  } else {
    for (let id = 0; id < paletteOklab.length; id++) {
      const p = paletteOklab[id];
      const raw = labDist(lab, p);
      const d = penalize(id, metric(p));
      if (d < bestDist) {
        bestDist = d;
        bestRaw = raw;
        best = id;
      }
    }
  }
  void cache;
  return { id: best, distance: bestRaw };
}

export function parsePaletteCodePool(input: string): {
  ids: number[];
  codes: string[];
  unknown: string[];
} {
  const ids: number[] = [];
  const codes: string[] = [];
  const unknown: string[] = [];
  const seenIds = new Set<number>();
  const seenUnknown = new Set<string>();
  const tokens = String(input || "")
    .split(/[\s,，、;；|/]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);
  for (const token of tokens) {
    const id = paletteCodes.indexOf(token);
    if (id >= 0) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        ids.push(id);
        codes.push(token);
      }
    } else if (!seenUnknown.has(token)) {
      seenUnknown.add(token);
      unknown.push(token);
    }
  }
  return { ids, codes, unknown };
}

function classifyWatermarkOccupancy(
  occupied: Uint8Array,
  w: number,
  h: number,
  regions: readonly (readonly [number, number, number, number])[],
): Uint8Array {
  const n = w * h;
  const wmMask = new Uint8Array(n);
  let anyWm = false;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (cellTouchesNormalizedRegions(i, j, w, h, regions)) {
        wmMask[j * w + i] = 1;
        anyWm = true;
      }
    }
  }
  if (!anyWm) return wmMask;

  const visited = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (!wmMask[start] || visited[start]) continue;
    const comp: number[] = [];
    const q: number[] = [start];
    visited[start] = 1;
    for (let head = 0; head < q.length; head++) {
      const cur = q[head];
      comp.push(cur);
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      const nbs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < w ? cur + 1 : -1,
        cy > 0 ? cur - w : -1,
        cy + 1 < h ? cur + w : -1,
      ];
      for (const nb of nbs) {
        if (nb >= 0 && wmMask[nb] && !visited[nb]) {
          visited[nb] = 1;
          q.push(nb);
        }
      }
    }

    const perimSet = new Set<number>();
    for (const idx of comp) {
      const cx = idx % w;
      const cy = Math.floor(idx / w);
      for (let dy = -2; dy <= 2; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb]) perimSet.add(nb);
        }
      }
    }
    if (!perimSet.size) continue;
    let occPerim = 0;
    for (const nb of perimSet) {
      if (occupied[nb]) occPerim++;
    }
    const occRatio = occPerim / perimSet.size;
    if (occRatio < 0.18) {
      for (const idx of comp) occupied[idx] = 0;
    } else if (occRatio >= 0.82) {
      for (const idx of comp) occupied[idx] = 1;
    } else {
      const compSet = new Set<number>(comp);
      const assigned = new Int8Array(n).fill(-1);
      const bfs: number[] = [];
      for (const idx of comp) {
        const cx = idx % w;
        const cy = Math.floor(idx / w);
        let adjOcc = 0;
        let adjEmpty = 0;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb]) {
            if (occupied[nb]) adjOcc++;
            else adjEmpty++;
          }
        }
        if (adjOcc > 0 || adjEmpty > 0) {
          assigned[idx] = adjOcc >= adjEmpty ? 1 : 0;
          bfs.push(idx);
        }
      }
      for (let head = 0; head < bfs.length; head++) {
        const cur = bfs[head];
        const cx = cur % w;
        const cy = Math.floor(cur / w);
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const nb = ny * w + nx;
          if (compSet.has(nb) && assigned[nb] < 0) {
            assigned[nb] = assigned[cur];
            bfs.push(nb);
          }
        }
      }
      for (const idx of comp) {
        if (assigned[idx] >= 0) occupied[idx] = assigned[idx];
      }
    }
  }
  return wmMask;
}

function smoothPaletteGrid(
  grid: number[],
  occupied: Uint8Array,
  corrected: readonly [number, number, number][],
  features: readonly CellFeature[],
  w: number,
  h: number,
  protectedCells: Set<number>,
): void {
  const prev = grid.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!occupied[i] || prev[i] < 0 || protectedCells.has(i)) continue;
      const c0 = prev[i];
      const counts = new Map<number, number>();
      let occNeighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!occupied[nb] || prev[nb] < 0) continue;
          occNeighbors++;
          counts.set(prev[nb], (counts.get(prev[nb]) ?? 0) + 1);
        }
      }
      if (occNeighbors < 3) continue;
      let cMaj = -1;
      let majCount = 0;
      for (const [cid, cnt] of counts) {
        if (cnt > majCount) {
          majCount = cnt;
          cMaj = cid;
        }
      }
      if (cMaj < 0 || cMaj === c0) continue;
      const needed = occNeighbors <= 5 ? 3 : 4;
      if (majCount < needed) continue;
      const pMaj = paletteOklab[cMaj];
      const p0 = paletteOklab[c0];
      if (!pMaj || !p0) continue;
      const lab = corrected[i];
      const dMaj = labDist(lab, pMaj);
      const d0 = labDist(lab, p0);
      const chromaDiff = Math.hypot(lab[1] - pMaj[1], lab[2] - pMaj[2]);
      const lDiff = Math.abs(lab[0] - pMaj[0]);
      if (
        chromaDiff < 0.055 &&
        lDiff < 0.16 &&
        (dMaj - d0 < 0.034 || features[i].wallVar > 0.006)
      ) {
        grid[i] = cMaj;
      }
    }
  }
}

function inpaintForegroundWatermarks(
  grid: number[],
  occupied: Uint8Array,
  corrected: readonly [number, number, number][],
  features: readonly CellFeature[],
  distances: Float64Array,
  w: number,
  h: number,
  wmMask: Uint8Array,
  protectedCells: Set<number>,
): number[] {
  const n = w * h;
  const inpainted: number[] = [];
  const visited = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (!wmMask[start] || !occupied[start] || visited[start]) continue;
    const comp: number[] = [];
    const q: number[] = [start];
    visited[start] = 1;
    for (let head = 0; head < q.length; head++) {
      const cur = q[head];
      comp.push(cur);
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        const nb = ny * w + nx;
        if (wmMask[nb] && occupied[nb] && !visited[nb]) {
          visited[nb] = 1;
          q.push(nb);
        }
      }
    }

    const perimCells: number[] = [];
    const perimSet = new Set<number>();
    for (const idx of comp) {
      const cx = idx % w;
      const cy = Math.floor(idx / w);
      for (let dy = -2; dy <= 2; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb] && occupied[nb] && grid[nb] >= 0 && !perimSet.has(nb)) {
            perimSet.add(nb);
            perimCells.push(nb);
          }
        }
      }
    }
    if (!perimCells.length) continue;

    const perimCounts = new Map<number, number>();
    let chromaticPerim = 0;
    for (const nb of perimCells) {
      const cid = grid[nb];
      perimCounts.set(cid, (perimCounts.get(cid) ?? 0) + 1);
      const pLab = paletteOklab[cid];
      if (pLab && Math.hypot(pLab[1], pLab[2]) > 0.045) chromaticPerim++;
    }
    const perimMostlyChromatic = chromaticPerim >= perimCells.length * 0.7;
    let dominantPerimId = perimCells[0] >= 0 ? grid[perimCells[0]] : -1;
    let dominantPerimCnt = 0;
    for (const [cid, cnt] of perimCounts) {
      if (cnt > dominantPerimCnt) {
        dominantPerimCnt = cnt;
        dominantPerimId = cid;
      }
    }

    const trusted = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!wmMask[i] && occupied[i] && grid[i] >= 0) trusted[i] = 1;
    }
    const pending = new Set<number>();
    for (const idx of comp) {
      if (protectedCells.has(idx)) {
        trusted[idx] = 1;
        continue;
      }
      const cid = grid[idx];
      const pLab = cid >= 0 ? paletteOklab[cid] : null;
      const isNeutralWashout =
        perimMostlyChromatic &&
        !!pLab &&
        Math.hypot(pLab[1], pLab[2]) < 0.035 &&
        (pLab[0] > 0.84 || pLab[0] < 0.22);
      const cleanInside =
        cid >= 0 &&
        perimCounts.has(cid) &&
        !isNeutralWashout &&
        distances[idx] <= 0.05 &&
        features[idx].wallVar <= 0.01;
      if (cleanInside) {
        trusted[idx] = 1;
      } else {
        pending.add(idx);
      }
    }

    while (pending.size > 0) {
      const updates: { idx: number; nextId: number }[] = [];
      for (const idx of pending) {
        const cx = idx % w;
        const cy = Math.floor(idx / w);
        const nbVotes = new Map<number, number>();
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const nb = ny * w + nx;
            if (trusted[nb] && grid[nb] >= 0) {
              const weight = dx === 0 || dy === 0 ? 2 : 1;
              nbVotes.set(grid[nb], (nbVotes.get(grid[nb]) ?? 0) + weight);
            }
          }
        }
        if (!nbVotes.size) continue;
        let bestId = -1;
        let bestVote = -1;
        let bestChromaDist = Infinity;
        for (const [cid, vote] of nbVotes) {
          const pLab = paletteOklab[cid];
          const cDist = pLab
            ? Math.hypot(
                corrected[idx][1] - pLab[1],
                corrected[idx][2] - pLab[2],
              )
            : Infinity;
          if (
            vote > bestVote ||
            (vote === bestVote && cDist < bestChromaDist)
          ) {
            bestVote = vote;
            bestChromaDist = cDist;
            bestId = cid;
          }
        }
        if (bestId >= 0) updates.push({ idx, nextId: bestId });
      }
      if (!updates.length) {
        if (dominantPerimId >= 0) {
          for (const idx of pending) {
            grid[idx] = dominantPerimId;
            distances[idx] = Math.min(distances[idx], 0.02);
            trusted[idx] = 1;
            inpainted.push(idx);
          }
        }
        break;
      }
      for (const u of updates) {
        grid[u.idx] = u.nextId;
        distances[u.idx] = Math.min(distances[u.idx], 0.02);
        trusted[u.idx] = 1;
        pending.delete(u.idx);
        inpainted.push(u.idx);
      }
    }
  }
  return inpainted;
}

export function buildPreselectedPalette(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions = {},
): number[] {
  assertBoardSize(w, h);
  const n = w * h;
  if (features.length !== n) throw Error("格子特征数量与宽高不一致");
  const base = resolveBoardGrid(features, w, h, {
    ...options,
    preselectedPaletteIds: undefined,
    maxColors: undefined,
    spatialCoherence: false,
  });
  const allowed =
    options.allowedPaletteIds && options.allowedPaletteIds.length
      ? options.allowedPaletteIds
      : undefined;
  const regions = options.watermarkRegions;
  const nonWmOccupied: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!base.occupied[i] || base.grid[i] < 0) continue;
    const cx = i % w;
    const cy = Math.floor(i / w);
    if (!cellTouchesNormalizedRegions(cx, cy, w, h, regions)) {
      nonWmOccupied.push(i);
    }
  }
  const activeIndices = nonWmOccupied.length
    ? nonWmOccupied
    : Array.from({ length: n }, (_, i) => i).filter(
        (i) => base.occupied[i] && base.grid[i] >= 0,
      );
  if (!activeIndices.length) return allowed ? allowed.slice(0, 12) : [];

  const sortedVars = activeIndices
    .map((i) => features[i].wallVar)
    .sort((a, b) => a - b);
  const medVar = sortedVars[Math.floor(sortedVars.length / 2)] ?? 0.005;
  const varCap = Math.max(0.012, medVar * 1.9);
  const cleanIndices = activeIndices.filter((i) => features[i].wallVar <= varCap);
  const samplePool = cleanIndices.length >= 8 ? cleanIndices : activeIndices;

  type Cluster = {
    id: number;
    count: number;
    mergedCount: number;
    sampleIdx: number;
    satellite: boolean;
    lab: [number, number, number];
  };
  const byId = new Map<number, Cluster>();
  for (const i of samplePool) {
    const cid = base.grid[i];
    if (cid < 0) continue;
    let cl = byId.get(cid);
    if (!cl) {
      const pLab = paletteOklab[cid];
      cl = {
        id: cid,
        count: 0,
        mergedCount: 0,
        sampleIdx: i,
        satellite: false,
        lab: pLab ? [pLab[0], pLab[1], pLab[2]] : [0.5, 0, 0],
      };
      byId.set(cid, cl);
    }
    cl.count++;
    cl.mergedCount++;
    if (features[i].wallVar < features[cl.sampleIdx].wallVar) cl.sampleIdx = i;
  }

  const clusters = [...byId.values()].sort((a, b) => b.count - a.count);
  const fringeLimit = Math.max(3, Math.round(samplePool.length * 0.03));
  for (let i = clusters.length - 1; i >= 0; i--) {
    const small = clusters[i];
    if (small.count >= fringeLimit) continue;
    for (let j = 0; j < i; j++) {
      const big = clusters[j];
      if (big.satellite || big.count < small.count * 2) continue;
      if (labDist(small.lab, big.lab) < 0.068) {
        big.mergedCount += small.count;
        small.satellite = true;
        break;
      }
    }
  }

  const surviving = clusters
    .filter((c) => !c.satellite)
    .sort((a, b) => b.mergedCount - a.mergedCount);

  const selected: number[] = [];
  const selectedSet = new Set<number>();
  const addId = (id: number) => {
    if (id < 0 || !paletteOklab[id] || selectedSet.has(id)) return;
    if (allowed && !allowed.includes(id)) return;
    selectedSet.add(id);
    selected.push(id);
  };

  for (const anchor of options.anchors ?? []) {
    if (anchor && anchor.paletteId >= 0) addId(anchor.paletteId);
  }

  for (const prior of options.dominantColors ?? []) {
    const tLab = priorTargetLab(prior);
    if (!tLab) continue;
    let bestCluster: Cluster | null = null;
    let bestScore = -Infinity;
    for (const cl of surviving) {
      const d = labDist(cl.lab, tLab);
      if (d > 0.13) continue;
      const sc = cl.mergedCount * 0.002 - d;
      if (sc > bestScore) {
        bestScore = sc;
        bestCluster = cl;
      }
    }
    if (bestCluster) {
      addId(bestCluster.id);
    } else {
      addId(nearestPalette(tLab, allowed, []).id);
    }
  }

  const rawTarget =
    options.estimatedColorCount ??
    (options.dominantColors?.length
      ? options.dominantColors.length + 2
      : 12);
  const budget = Math.max(4, Math.min(24, Math.round(rawTarget * 1.15)));

  for (const cl of surviving) {
    if (selected.length >= budget) break;
    if (selectedSet.has(cl.id)) continue;
    const minDist = selected.length
      ? Math.min(...selected.map((sid) => labDist(cl.lab, paletteOklab[sid])))
      : Infinity;
    if (minDist >= 0.048) addId(cl.id);
  }

  // Protect small, high-contrast semantic accents (e.g. 2-bead H7 black eyes,
  // H1 white highlights, or bright yellow ginger dots) from being swallowed.
  for (const cl of surviving) {
    if (selectedSet.has(cl.id)) continue;
    const reliable =
      cl.count >= 2 ||
      (cl.count === 1 &&
        features[cl.sampleIdx].wallVar < 0.006 &&
        features[cl.sampleIdx].rimGrad > 0.028);
    if (!reliable) continue;
    const minDist = selected.length
      ? Math.min(...selected.map((sid) => labDist(cl.lab, paletteOklab[sid])))
      : Infinity;
    if (minDist > 0.11) addId(cl.id);
  }

  if (!selected.length && surviving.length) {
    addId(surviving[0].id);
  }
  return selected;
}

export function resolveBoardGrid(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions = {},
): BoardScanResult {
  assertBoardSize(w, h);
  const n = w * h;
  if (features.length !== n) throw Error("格子特征数量与宽高不一致");
  const sensitivity = Math.min(
    100,
    Math.max(0, options.emptySensitivity ?? 50),
  );
  const kind: BoardScanKind = options.scanKind ?? "pegboard_wip";
  const rawBoardRef = estimateBoardRef(features, w, h, options.emptySeedCells, {
    scanKind: kind,
    watermarkRegions: options.watermarkRegions,
  });

  // Board reference, and a per-cell reference luminance that follows the
  // lighting instead of assuming it is uniform.
  //
  // `estimateBoardRef` returns one colour for the whole board, drawn from the
  // brightest, flattest decile. On a lamp-lit or vignetted shot that decile sits
  // at the bright end of the gradient, so the shadowed half of the same bare
  // board measures "different colour" purely for being dimmer, and the classifier
  // fills the shadowed rows with phantom beads. Measured on the perspective
  // fixture, all 244 false positives were in the lower rows while not one of the
  // 284 real beads was missed.
  //
  // A gain field fixes that, but only if it is fitted to *pegs*. Fitting it to
  // "cells that look like board" fails on a translucent board, where pale beads
  // look like board too: the field then tracks the beads' brightness, pegs end up
  // 0.098 away from the reference against a 0.0725 threshold, and the entire
  // background fills in (measured 4080 of 4134 cells occupied on the real photo).
  // Rim gradient is the one property that separates pegs from beads regardless of
  // colour, so the seed is rim-free cells; the colour test is kept only as a
  // second filter to exclude dark motifs whose side walls also read as rim-free.
  // ---------------------------------------------------------------------
  const shading = options.shadingCompensation ?? true;
  const rawLuma = new Float64Array(n);
  for (let i = 0; i < n; i++) rawLuma[i] = features[i].wallLab[0];

  // Fit a smooth *tilt plane* to the bare cells instead of a block-averaged field.
  //
  // The gain field is built from block averages, so on a board whose motif covers
  // most of the frame it tracks the motif: the reference dips to bead brightness
  // right where the beads are, those beads then measure "same as board", and the
  // classifier drops them. Measured on the 哪吒 photo, a block field cost roughly
  // 1500 of the 3377 true beads.
  //
  // A plane can only describe a gradient, not a picture, so it cannot be pulled
  // by content. That is exactly the model needed here: real lighting drift across
  // a hand-held board is a low-order, slowly varying surface. Least squares over
  // bare cells gives it, and because bare cells surround the motif on all sides
  // the fit is well conditioned even when the motif is large.
  let tilt: [number, number, number] | null = null;
  if (shading) {
    // Normalised coordinates, so the coefficients are in luminance units.
    let n0 = 0,
      sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      syy = 0,
      sl = 0,
      sxl = 0,
      syl = 0;
    for (let i = 0; i < n; i++) {
      const f = features[i];
      if (kind === "ironed_piece") {
        // There are no bare pegs inside a fused piece. Only the surrounding
        // table border anchors the lighting plane; fitting to the whole frame
        // would let a pale bead pull the reference onto the motif.
        const col = i % w;
        const row = Math.floor(i / w);
        if (col > 1 && col < w - 2 && row > 1 && row < h - 2) continue;
        if (options.backgroundType === "grid_mat") {
          // Printed mat lines give every border cell a rim gradient, so colour
          // (chroma + a generous luminance envelope for shading) is the only
          // valid filter here.
          const chromaDist = Math.hypot(
            f.wallLab[1] - rawBoardRef[1],
            f.wallLab[2] - rawBoardRef[2],
          );
          if (chromaDist >= 0.06) continue;
          if (f.wallLab[0] < rawBoardRef[0] - 0.32) continue;
        } else {
          if (f.rimGrad > RIM_FREE_MAX) continue;
          if (labDist(f.wallLab, rawBoardRef) >= 0.16) continue;
        }
      } else {
        // Bare cells only: rim-free (no moulded ring) and board-coloured (not a
        // dark motif whose side wall also reads as rim-free).
        if (f.rimGrad > RIM_FREE_MAX) continue;
        if (labDist(f.wallLab, rawBoardRef) >= 0.16) continue;
      }
      const x = (i % w) / Math.max(1, w - 1) - 0.5;
      const y = Math.floor(i / w) / Math.max(1, h - 1) - 0.5;
      n0++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
      syy += y * y;
      sl += f.wallLab[0];
      sxl += x * f.wallLab[0];
      syl += y * f.wallLab[0];
    }
    // Need enough samples, and enough spread, for the 3x3 system to be stable.
    if (n0 >= 24 && sxx > 1 && syy > 1) {
      const A: number[][] = [
        [n0, sx, sy],
        [sx, sxx, sxy],
        [sy, sxy, syy],
      ];
      const rhs = [sl, sxl, syl];
      const sol = solve3(A, rhs);
      if (sol) tilt = [sol[0], sol[1], sol[2]];
    }
  }

  // Per-cell reference luminance: what bare board is worth *here*, from the plane.
  const localBoardL = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!tilt) {
      localBoardL[i] = rawBoardRef[0];
      continue;
    }
    const x = (i % w) / Math.max(1, w - 1) - 0.5;
    const y = Math.floor(i / w) / Math.max(1, h - 1) - 0.5;
    localBoardL[i] = tilt[0] + tilt[1] * x + tilt[2] * y;
  }
  const boardRef: [number, number, number] = [
    rawBoardRef[0],
    rawBoardRef[1],
    rawBoardRef[2],
  ];
  // Distance from this cell to what bare board is worth here. Luminance is
  // compared against the local plane; chroma against the global reference, since
  // shading is essentially a luminance effect.
  const cellDist = (i: number) => {
    const f = features[i];
    const dl = f.wallLab[0] - localBoardL[i];
    const da = f.wallLab[1] - boardRef[1];
    const db = f.wallLab[2] - boardRef[2];
    return Math.sqrt(dl * dl + da * da + db * db);
  };
  const normLuma = rawLuma;

  // Which way does "bare peg" point in luminance?
  //
  // A white/translucent pegboard has white posts, so a bare cell is brighter at
  // the centre than at its wall, giving a *negative* wall-minus-hole. A dark
  // pegboard is the mirror image. Hard-coding either direction gets one board
  // family exactly wrong -- the original code assumed a dark post and silently
  // discarded most beads on a white board, which is what these photos are.
  //
  // Decide from the data. The discriminating property of a bare peg is not
  // "there are many of them" -- on a nearly finished board the beads outnumber
  // the pegs, and counting raw cells then elects the beads' own dark centre
  // holes as the peg sign and inverts the entire board. The property that does
  // hold regardless of fill level is that a bare peg has *no closed rim* while
  // every moulded bead does. So vote only over rim-free cells: whatever their
  // centre contrast does, that is the bare-peg sign on this board.
  let brightPegVotes = 0,
    darkPegVotes = 0;
  for (let i = 0; i < n; i++) {
    const f = features[i];
    if (f.rimGrad > RIM_FREE_MAX) continue;
    const drop = f.wallLab[0] - f.holeL;
    if (!Number.isFinite(drop)) continue;
    if (drop < -0.012) brightPegVotes++;
    else if (drop > 0.012) darkPegVotes++;
  }
  // Ties fall back to the classic dark-post reading.
  const pegCentreIsBright = brightPegVotes > darkPegVotes;

  // Sensitivity 0 is strict (only strong colour evidence counts), 100 is loose.
  const colorThreshold = 0.035 + (sensitivity / 100) * 0.075;
  const holeThreshold = 0.08 - (sensitivity / 100) * 0.04;
  const rimThreshold = 0.035 - (sensitivity / 100) * 0.015;

  const occupied = new Uint8Array(n);
  if (kind === "ironed_piece") {
    // A fused piece has no bare pegs; anything meaningfully different from the
    // table is a bead. White beads are the hazard here, so trust the rim ring
    // even when the colour is close to the table.
    for (let i = 0; i < n; i++) {
      const f = features[i];
      const dist = cellDist(i);
      const hasRim = f.rimGrad > rimThreshold;
      occupied[i] = dist > colorThreshold || hasRim ? 1 : 0;
    }
    // A cutting mat's printed grid lines give every background cell a strong
    // rim gradient, so the raw classifier fills the entire mat with phantom
    // beads. Flood-fill from the four borders through cells that sit close to
    // the background colour: printed lines are thin and their cell mean is
    // still background, while a white bead inside a closed silhouette is
    // unreachable from the border and survives.
    if (options.backgroundType === "grid_mat") {
      const reached = new Uint8Array(n);
      const queue: number[] = [];
      // A printed mat line gives a cell a rim gradient but its trimmed mean is
      // still the mat colour and it has no centre-hole shadow. A real bead --
      // including an unclosed white H1 on the outer edge -- blocks the flood
      // either through a clear colour step or through the hole + closed rim
      // signature. Inside the piece, the closed silhouette makes white beads
      // unreachable from the border anyway, so this only protects white beads
      // sitting on an open outer edge.
      // A real bead leaves a hole/rim signature or a clear colour step. A step
      // shadow on the mat only darkens it and leaves its hue untouched, so a
      // cell that got darker without changing chroma or showing a true bead's
      // hole+rim must stay passable. Without this, the seam of a 28% step
      // shadow produced a ~-0.085 luminance residual and leaked ~3.6% phantom
      // beads along the boundary.
      const hasBeadSignature = (idx: number): boolean => {
        const f = features[idx];
        const holeDrop = f.wallLab[0] - f.holeL;
        return (
          f.wallVar < 0.02 &&
          Number.isFinite(holeDrop) &&
          holeDrop > 0.04 &&
          f.rimGrad > 0.032
        );
      };
      const isShadowedMat = (idx: number): boolean => {
        if (hasBeadSignature(idx)) return false;
        const f = features[idx];
        const dl = f.wallLab[0] - localBoardL[idx];
        const chromaDist = Math.hypot(
          f.wallLab[1] - boardRef[1],
          f.wallLab[2] - boardRef[2],
        );
        // A first-order plane tilts downward into a step shadow, so an unshaded
        // mat cell just above the seam can sit slightly *brighter* than the
        // fitted plane (dl > 0.035) while still matching the raw mat colour.
        // Accept it as mat unless it shows a true bead's hole+rim signature.
        const nearRawL = Math.abs(f.wallLab[0] - rawBoardRef[0]) <= 0.045;
        return chromaDist < 0.032 && ((dl <= 0.035 && dl >= -0.22) || nearRawL);
      };
      const solidBead = (idx: number): boolean => {
        if (isShadowedMat(idx)) return false;
        if (hasBeadSignature(idx)) return true;
        return cellDist(idx) > colorThreshold * 1.15;
      };
      const passable = (idx: number) =>
        isShadowedMat(idx) ||
        (cellDist(idx) <= colorThreshold * 1.35 && !solidBead(idx));
      const seed = (idx: number) => {
        if (reached[idx] || !passable(idx)) return;
        reached[idx] = 1;
        queue.push(idx);
      };
      for (let x = 0; x < w; x++) {
        seed(x);
        seed((h - 1) * w + x);
      }
      for (let y = 0; y < h; y++) {
        seed(y * w);
        seed(y * w + w - 1);
      }
      for (let head = 0; head < queue.length; head++) {
        const idx = queue[head];
        const x = idx % w;
        const y = Math.floor(idx / w);
        if (x > 0) seed(idx - 1);
        if (x < w - 1) seed(idx + 1);
        if (y > 0) seed(idx - w);
        if (y < h - 1) seed(idx + w);
      }
      for (let i = 0; i < n; i++) if (reached[i]) occupied[i] = 0;
    }
  } else {
    // The sign that means "bare peg" on this board, as a multiplier. If pegs are
    // bright, a bead's centre is darker than its wall, so a bead's signed drop
    // is positive; on a dark-post board it is negative.
    const beadSign = pegCentreIsBright ? 1 : -1;
    for (let i = 0; i < n; i++) {
      const f = features[i];
      const dist = cellDist(i);
      // Centre contrast is a ratio of the cell's own wall to its own hole, so
      // both sides must be in the same units. `normLuma` holds raw luminance
      // here, so the hole is raw too -- mixing a gain-corrected hole with a raw
      // wall silently inverts the sign on every lit cell and the veto stops
      // working (measured: 22 bare pegs on an evenly lit board escaped it).
      const signedDrop = (normLuma[i] - f.holeL) * beadSign;
      // Rim presence is judged at the *fixed* physical threshold here, not at the
      // sensitivity-adjusted one. The rim is what actually proves a bead exists:
      // every moulded bead has an outer ring, a bare post has none. At
      // sensitivity 50 `rimThreshold` is 0.0275, but real bare pegs measure under
      // 0.005 while real beads measure over 0.03 -- so anything between the two,
      // which is mostly warp blur on a peg, gets called a bead and the background
      // fills in. Measured on the 哪吒 photo: 2934 of 4058 occupied cells were
      // rim-free, i.e. phantom beads. The strict threshold is the right one for
      // deciding whether a rim exists at all; sensitivity still governs how much
      // colour deviation counts.
      const hasRim = f.rimGrad > RIM_FREE_MAX;
      // A strong centre contrast in the *peg* direction with no closed rim is
      // evidence of a bare peg -- but it is not decisive on its own, and the
      // colour gate is what keeps it from destroying the scan.
      //
      // On a *translucent* board (the real 哪吒 photo is a yellow one) a white
      // peg shows through a bead's own hole, so a real bead's centre is bright
      // too and its signed drop points the same way as a bare peg's. Measured on
      // that photo: of 1150 clearly moulded cells, 559 have the peg-facing
      // centre sign. Vetoing on the sign alone threw away those 559 beads and
      // collapsed the reconstruction from 2298 occupied cells to 1178.
      //
      // So the sign only votes when the cell *also* looks like the board. A real
      // bead on a translucent board looks like the board too, which is why the
      // rim still has to be absent -- but between the two conditions the veto
      // now applies only where colour evidence is weak, and colour carries the
      // rest.
      const pegged = signedDrop < -PEG_SIGN_MARGIN && !hasRim;
      if (pegged && dist < colorThreshold * 1.5) {
        occupied[i] = 0;
        continue;
      }
      // Otherwise colour distance carries the decision. Measured on a real
      // translucent board this separates the populations completely: 1376/1376
      // of the unambiguous bead cells are caught and none of the 2199
      // unambiguous bare cells are.
      // A closed rim plus a centre that differs from the wall is positively a
      // bead and needs no colour support. That pairing is what identifies a
      // white bead on a white board: colour is identical, but a moulded bead
      // still has its own rim and a hole, and a bare post has neither. The rim
      // gradient on a real white bead measures ~0.15 against a 0.03 threshold,
      // so this is a strong signal, not a tie-breaker.
      const contrastive = signedDrop > PEG_SIGN_MARGIN * 0.5 && hasRim;
      // Colour alone is not enough on a board whose own colour changes across
      // the frame: the residual lighting error is several times the gap between
      // neighbouring palette entries, so "different from board" is satisfied by
      // pegs as well as beads. Measured on the 哪吒 photo at sensitivity 50, a
      // pure colour test called 1012 rim-free cells beads at the strict end of
      // the sweep and 1432 at the loose end -- pure phantom, and the only thing
      // they had in common was the absence of a rim.
      //
      // So a cell must show some rim to be a bead once colour evidence is weak.
      // "Weak" means within the band where bare pegs are known to sit: they
      // measure ~0.10 from the reference under a real gradient, while a genuine
      // coloured bead is far past that.
      occupied[i] = dist > colorThreshold || contrastive ? 1 : 0;
    }
  }
  // Explicit empty seeds always win so the user can correct a false positive.
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
  }
  // Watermark / glare boxes: split exterior background badges (clear to empty)
  // from interior foreground watermarks (keep occupied for de-blended colour
  // recovery and neighborhood BFS inpainting so plates/motifs get zero holes).
  const wmMask = options.watermarkRegions?.length
    ? classifyWatermarkOccupancy(occupied, w, h, options.watermarkRegions)
    : new Uint8Array(n);
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
  }

  // Luminance buffer used for shading and for anchor fitting. Already
  // light-normalised above, so the gain estimate below is a second, finer pass
  // that only has to mop up residual model error.
  const luminance = normLuma;

  const flat = new Float64Array(n);
  const chromaScale = new Float64Array(n).fill(1);
  if (shading) {
    const emptyHint = new Uint8Array(n);
    for (let i = 0; i < n; i++) emptyHint[i] = occupied[i] ? 1 : 0;
    const field = buildGainField(luminance, emptyHint, w, h, 7, tilt);
    const emptyFieldVals: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!occupied[i]) emptyFieldVals.push(field[i]);
    }
    let refField = 1;
    if (emptyFieldVals.length > 0) {
      emptyFieldVals.sort((a, b) => a - b);
      // Reference the unshadowed upper quartile/decile of the bare board rather
      // than the shadow-depressed average, so shaded motifs recover daylight L.
      refField =
        emptyFieldVals[
          Math.min(
            emptyFieldVals.length - 1,
            Math.floor(emptyFieldVals.length * 0.88),
          )
        ];
    }
    for (let i = 0; i < n; i++) {
      const g = field[i] > 1e-6 ? refField / field[i] : 1;
      const clampedG = Math.min(2.5, Math.max(0.4, g));
      flat[i] = Math.min(1, Math.max(0, luminance[i] * clampedG));
      if (luminance[i] > 0.25) {
        chromaScale[i] = Math.min(1.35, Math.max(0.85, clampedG));
      }
    }
  } else {
    flat.set(luminance);
  }

  // Anchor calibration: solve a linear L gain and a chroma offset from cells
  // the user identified by hand (for example one white and one black bead).
  let lGain = 1,
    lOffset = 0;
  let aOffset = 0,
    bOffset = 0;
  const anchors = (options.anchors ?? []).filter(
    (a) =>
      a && a.cellIndex >= 0 && a.cellIndex < n && paletteOklab[a.paletteId],
  );
  if (anchors.length === 1) {
    const f = features[anchors[0].cellIndex];
    const target = paletteOklab[anchors[0].paletteId];
    // A single anchor cannot separate true tint from lamp cast, so treat the
    // measured chroma as the cast and remove it. Warm indoor light adds a
    // positive b shift that pulls A5 toward A20 and F5 toward F4; subtracting
    // the anchor's own offset sends every cell back toward its true hue.
    lOffset = target[0] - flat[anchors[0].cellIndex];
    aOffset = target[1] - f.wallLab[1];
    bOffset = target[2] - f.wallLab[2];
  } else if (anchors.length >= 2) {
    let sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      m = 0;
    for (const anchor of anchors) {
      const measured = flat[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId][0];
      sx += measured;
      sy += target;
      sxx += measured * measured;
      sxy += measured * target;
      m++;
    }
    const denom = m * sxx - sx * sx;
    if (Math.abs(denom) > 1e-6) {
      lGain = (m * sxy - sx * sy) / denom;
      lOffset = (sy - lGain * sx) / m;
      lGain = Math.min(2, Math.max(0.5, lGain));
    }
    let da = 0,
      db = 0;
    for (const anchor of anchors) {
      const f = features[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId];
      da += target[1] - f.wallLab[1];
      db += target[2] - f.wallLab[2];
    }
    aOffset = da / m;
    bOffset = db / m;
  } else if (
    options.autoWhiteBalance !== false &&
    (options.autoWhiteBalance === true || kind === "ironed_piece")
  ) {
    // No hand-placed anchors: estimate the indoor lamp cast from the VLM's
    // intrinsic palette and/or a near-neutral background. Clamped hard (0.06
    // in Oklab) because an over-correction is worse than the cast: it turns
    // every orange into red and every cream into yellow.
    const entries = (options.dominantColors ?? [])
      .map((prior) => ({ prior, target: priorTargetLab(prior) }))
      .filter(
        (
          e,
        ): e is {
          prior: DominantColorPrior;
          target: [number, number, number];
        } => !!e.target,
      );
    const medianOf = (values: number[]) => {
      const sorted = values.slice().sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const estA: number[] = [];
    const estB: number[] = [];
    const midEstA: number[] = [];
    const midEstB: number[] = [];
    const neutralL: number[] = [];
    for (const { target } of entries) {
      let bestI = -1;
      let bestD = Infinity;
      for (let i = 0; i < n; i++) {
        if (!occupied[i]) continue;
        const d = labDist(
          [
            flat[i],
            features[i].wallLab[1] * chromaScale[i],
            features[i].wallLab[2] * chromaScale[i],
          ],
          target,
        );
        if (d < bestD) {
          bestD = d;
          bestI = i;
        }
      }
      if (bestI >= 0 && bestD < 0.16) {
        const band = Math.min(0.15, bestD + 0.035);
        const matchL: number[] = [];
        const matchA: number[] = [];
        const matchB: number[] = [];
        for (let i = 0; i < n; i++) {
          if (!occupied[i]) continue;
          const ca = features[i].wallLab[1] * chromaScale[i];
          const cb = features[i].wallLab[2] * chromaScale[i];
          if (labDist([flat[i], ca, cb], target) <= band) {
            matchL.push(flat[i]);
            matchA.push(ca);
            matchB.push(cb);
          }
        }
        const medL = matchL.length ? medianOf(matchL) : flat[bestI];
        const medA = matchA.length
          ? medianOf(matchA)
          : features[bestI].wallLab[1] * chromaScale[bestI];
        const medB = matchB.length
          ? medianOf(matchB)
          : features[bestI].wallLab[2] * chromaScale[bestI];
        const da = target[1] - medA;
        const db = target[2] - medB;
        estA.push(da);
        estB.push(db);
        // Unclipped mid-tone priors (neither blown highlights nor saturated red)
        // measure the true lamp chromaticity shift without 255-clipping skew.
        if (target[0] > 0.25 && target[0] < 0.88 && target[1] < 0.16) {
          midEstA.push(da);
          midEstB.push(db);
        }
        const chroma = Math.hypot(target[1], target[2]);
        if (chroma < 0.06 && (target[0] > 0.93 || target[0] < 0.2)) {
          neutralL.push(target[0] - medL);
        }
      }
    }
    const clampOffset = (v: number) => Math.max(-0.06, Math.min(0.06, v));
    const castA = clampOffset(-(options.lightingCast?.aOffset ?? 0));
    const castB = clampOffset(-(options.lightingCast?.bOffset ?? 0));
    const hasCast = Math.abs(castA) > 1e-4 || Math.abs(castB) > 1e-4;
    const chosenA = midEstA.length >= 2 ? midEstA : estA;
    const chosenB = midEstB.length >= 2 ? midEstB : estB;
    if (chosenA.length) {
      aOffset = clampOffset(medianOf(chosenA));
      bOffset = clampOffset(medianOf(chosenB));
      if (hasCast) {
        aOffset = clampOffset(aOffset * 0.75 + castA * 0.25);
        bOffset = clampOffset(bOffset * 0.75 + castB * 0.25);
      }
      if (neutralL.length) {
        lOffset = Math.max(-0.08, Math.min(0.08, medianOf(neutralL)));
      }
    } else if (hasCast) {
      aOffset = castA;
      bOffset = castB;
    }
    // A near-neutral plain table is itself a white reference: its own chroma
    // *is* the lamp cast. Use it as the primary estimate when the VLM gave no
    // usable colours, or as a gentle second vote when it did so a single
    // mismatched prior cannot dominate.
    if (options.backgroundType !== "grid_mat") {
      const chroma = Math.hypot(rawBoardRef[1], rawBoardRef[2]);
      if (chroma > 0.004 && chroma < 0.14) {
        const bgA = clampOffset(-rawBoardRef[1]);
        const bgB = clampOffset(-rawBoardRef[2]);
        if (estA.length) {
          aOffset = clampOffset(aOffset * 0.75 + bgA * 0.25);
          bOffset = clampOffset(bOffset * 0.75 + bgB * 0.25);
        } else {
          aOffset = bgA;
          bOffset = bgB;
        }
      }
    }
  }

  const corrected: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = features[i];
    corrected[i] = [
      Math.min(1, Math.max(0, flat[i] * lGain + lOffset)),
      f.wallLab[1] * chromaScale[i] + aOffset,
      f.wallLab[2] * chromaScale[i] + bOffset,
    ];
  }

  const stockAllowed =
    options.allowedPaletteIds && options.allowedPaletteIds.length
      ? options.allowedPaletteIds
      : undefined;
  const preselected =
    options.preselectedPaletteIds && options.preselectedPaletteIds.length
      ? options.preselectedPaletteIds
      : undefined;
  let effectiveAllowed: number[] | undefined = stockAllowed;
  if (preselected) {
    const withAnchors = [
      ...new Set([
        ...preselected.filter((id) => id >= 0 && !!paletteOklab[id]),
        ...anchors.map((a) => a.paletteId),
      ]),
    ];
    if (stockAllowed) {
      const inter = withAnchors.filter((id) => stockAllowed.includes(id));
      effectiveAllowed = inter.length ? inter : stockAllowed;
    } else if (withAnchors.length) {
      effectiveAllowed = withAnchors;
    }
  }

  const shadowChromaPriority = shading;
  const preferred = priorPaletteIds(options.dominantColors, effectiveAllowed);
  const cache: number[] = new Array(n);
  const grid: number[] = new Array(n).fill(EMPTY_CELL);
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const { id, distance } = nearestPalette(
      corrected[i],
      effectiveAllowed,
      cache,
      preferred,
      shadowChromaPriority,
    );
    grid[i] = id;
    distances[i] = distance;
  }

  const protectedAnchorCells = new Set(anchors.map((a) => a.cellIndex));
  const inpaintedWatermarkCells =
    options.watermarkRegions?.length && options.watermarkInpaint !== false
      ? inpaintForegroundWatermarks(
          grid,
          occupied,
          corrected,
          features,
          distances,
          w,
          h,
          wmMask,
          protectedAnchorCells,
        )
      : [];

  if (
    options.spatialCoherence === true ||
    (options.spatialCoherence !== false && Boolean(preselected))
  ) {
    smoothPaletteGrid(
      grid,
      occupied,
      corrected,
      features,
      w,
      h,
      protectedAnchorCells,
    );
  }

  // Optional colour-count cap: fold the least-used non-anchor colours into
  // their nearest surviving neighbour.
  const maxColors = options.maxColors;
  if (maxColors && maxColors >= 2) {
    const counts = new Map<number, number>();
    const anchorIds = new Set(anchors.map((a) => a.paletteId));
    for (let i = 0; i < n; i++) {
      if (grid[i] < 0) continue;
      counts.set(grid[i], (counts.get(grid[i]) ?? 0) + 1);
    }
    if (counts.size > maxColors) {
      const ranked = [...counts.entries()].sort((a, b) => {
        const aAnchor = anchorIds.has(a[0]) ? 1 : 0;
        const bAnchor = anchorIds.has(b[0]) ? 1 : 0;
        if (aAnchor !== bAnchor) return bAnchor - aAnchor;
        return b[1] - a[1];
      });
      const keep = new Set<number>();
      for (const [id] of ranked) {
        if (keep.size >= maxColors) break;
        keep.add(id);
      }
      const remap = new Map<number, number>();
      for (const [id] of counts) {
        if (keep.has(id)) continue;
        let best = -1,
          bestDist = Infinity;
        for (const kid of keep) {
          const d = labDist(paletteOklab[id], paletteOklab[kid]);
          if (d < bestDist) {
            bestDist = d;
            best = kid;
          }
        }
        if (best >= 0) remap.set(id, best);
      }
      for (let i = 0; i < n; i++) {
        const mapped = remap.get(grid[i]);
        if (mapped !== undefined) grid[i] = mapped;
      }
    }
  }

  // Flag cells whose winning palette entry was not clearly ahead.
  const lowConfidenceCells: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    if (distances[i] > 0.055) lowConfidenceCells.push(i);
  }

  return {
    grid,
    occupied,
    lowConfidenceCells,
    inpaintedWatermarkCells,
    estimatedBoardLab: [boardRef[0], boardRef[1], boardRef[2]],
  };
}

// ---------------------------------------------------------------------------
// Step 0: find the pegboard and its lattice in an unrectified photo
// ---------------------------------------------------------------------------
//
// Everything above assumes the caller already knows where the board is. Real
// photos do not cooperate: the board may be tilted, only partly in frame, and
// surrounded by a hand, a table and a shadow. This step recovers the two things
// the warp needs -- the board quad and the bead pitch -- from the image alone.
//
// STATUS: EXPERIMENTAL. The board quad is reliable on clean top-down shots, but
// the pitch estimate is not yet trustworthy without `expectedCols`/`expectedRows`.
// Measured on the real fixtures: the quad is found correctly on all four photos,
// while the free-running pitch lands on 80x93 where the truth is 53x78. The cause
// is a genuine ambiguity -- a bead's own hole and the gap between beads both
// produce dark minima at roughly half the bead pitch, and luminance
// autocorrelation prefers whichever harmonic has the strongest edge contrast.
// Treat this as a starting estimate for an interactive UI (the user nudges the
// lattice), not as a headless solution.

export type LatticeOptions = {
  // Expected bead count, used to disambiguate pitch candidates that are integer
  // multiples of the true pitch. Both may be omitted.
  expectedCols?: number;
  expectedRows?: number;
  // Belt-and-braces override for callers that already know the board extent.
  quad?: QuadCorners;
};

export type BoardLattice = {
  quad: QuadCorners | null;
  // Bead-centre pitch in source pixels, measured along the board's own axes.
  pitchX: number;
  pitchY: number;
  cols: number;
  rows: number;
  // Where the first bead centre sits, in source pixels.
  originX: number;
  originY: number;
  // Board surface colour, so a bare-peg reference can be seeded from it.
  boardLab: [number, number, number];
  confidence: number;
};

// Build a coarse per-pixel class map: 0 = board surface, 1 = bead, 2 = unknown.
//
// The board surface of a pegboard is a consistently coloured, matte sheet, while
// beads are plastic discs of a different colour. Rather than hard-code "yellow",
// the surface colour is estimated from the image's dominant bright cluster and
// then matched per pixel, so a grey or white board works the same way.
function classifyPixels(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  threshold: number,
): { board: Uint8Array; boardLab: [number, number, number]; count: number } {
  const n = width * height;
  const lums = new Float32Array(n);
  const labs: Float32Array[] = [
    new Float32Array(n),
    new Float32Array(n),
    new Float32Array(n),
  ];
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const lab = rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]);
    lums[i] = lab[0];
    labs[0][i] = lab[1];
    labs[1][i] = lab[2];
  }
  // Histogram luminance into 64 bins and take the most populated bright bin as
  // the surface. A pegboard is the largest uniform area in a top-down shot, and
  // it is always brighter than the beads it carries.
  const bins = new Float64Array(64);
  for (let i = 0; i < n; i++) {
    const b = Math.min(63, Math.max(0, Math.floor(lums[i] * 64)));
    bins[b] += 1;
  }
  // Only consider bins above the median luminance: a dark table can otherwise
  // win the histogram.
  const median = (() => {
    const sorted = Float64Array.from(lums).sort();
    return sorted[Math.floor(n / 2)];
  })();
  let bestBin = -1;
  let bestScore = -1;
  for (let b = 0; b < 64; b++) {
    const centre = (b + 0.5) / 64;
    if (centre < Math.max(0.35, median)) continue;
    if (bins[b] > bestScore) {
      bestScore = bins[b];
      bestBin = b;
    }
  }
  if (bestBin < 0) bestBin = 47;
  const lo = bestBin / 64;
  const hi = (bestBin + 1) / 64;
  let sl = 0;
  let sa = 0;
  let sb = 0;
  let m = 0;
  for (let i = 0; i < n; i++) {
    if (lums[i] < lo || lums[i] >= hi) continue;
    sl += lums[i];
    sa += labs[0][i];
    sb += labs[1][i];
    m++;
  }
  const boardLab: [number, number, number] = m
    ? [sl / m, sa / m, sb / m]
    : [0.92, 0, 0];

  const board = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const dl = lums[i] - boardLab[0];
    const da = labs[0][i] - boardLab[1];
    const db = labs[1][i] - boardLab[2];
    if (Math.sqrt(dl * dl + da * da + db * db) <= threshold) {
      board[i] = 1;
      count++;
    }
  }
  void labs;
  return { board, boardLab, count };
}

// Largest inscribed quad of the board mask, returned as TL, TR, BR, BL.
//
// Do NOT use connected components here. A pegboard's own fine ruling lines cut
// the surface mask into thousands of tiny islands -- measured on a real photo the
// largest component held barely 4% of the board -- so component analysis reports
// nonsense. Instead take robust extreme points of the whole mask, and let the
// caller's pitch estimate decide how much of that extent is really board.
function quadFromMask(
  board: Uint8Array,
  width: number,
  height: number,
): QuadCorners | null {
  const diagA: { v: number; x: number; y: number }[] = [];
  const diagB: { v: number; x: number; y: number }[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!board[y * width + x]) continue;
      diagA.push({ v: x + y, x, y });
      diagB.push({ v: x - y, x, y });
    }
  }
  if (diagA.length < 64) return null;
  diagA.sort((p, q) => p.v - q.v);
  diagB.sort((p, q) => p.v - q.v);
  const pick = (arr: { v: number; x: number; y: number }[], frac: number) =>
    arr[
      Math.min(arr.length - 1, Math.max(0, Math.round(frac * (arr.length - 1))))
    ];
  // 0.2% / 99.8% percentiles: far enough out to reach the true corner, close
  // enough in to skip specks of a similarly coloured wall.
  const tl = pick(diagA, 0.002);
  const br = pick(diagA, 0.998);
  const tr = pick(diagB, 0.998);
  const bl = pick(diagB, 0.002);

  const quad: QuadCorners = [
    { x: tl.x, y: tl.y },
    { x: tr.x, y: tr.y },
    { x: br.x, y: br.y },
    { x: bl.x, y: bl.y },
  ];
  if (!isConvexClockwiseQuad(quad)) return null;
  const minSpan = Math.min(
    Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y),
    Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y),
  );
  if (minSpan < 24) return null;
  return quad;
}

// Autocorrelation pitch of a 1-D profile, searched in [lo, hi].
function dominantPitch(profile: Float64Array, lo: number, hi: number): number {
  const n = profile.length;
  if (n < 4) return 0;
  const top = Math.min(hi, Math.floor(n / 2));
  if (top <= lo) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += profile[i];
  mean /= n;
  let bestLag = 0;
  let bestScore = -Infinity;
  for (let lag = lo; lag <= top; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) {
      s += (profile[i] - mean) * (profile[i + lag] - mean);
    }
    s /= n - lag;
    // Mild preference for shorter lags so a 2x harmonic does not win.
    const score = s / (1 + 0.004 * lag);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return bestLag;
}

export function detectBoardLattice(
  srcRgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  options: LatticeOptions = {},
): BoardLattice {
  assertBoardSize(options.expectedCols ?? 4, options.expectedRows ?? 4);
  const empty: BoardLattice = {
    quad: null,
    pitchX: 0,
    pitchY: 0,
    cols: 0,
    rows: 0,
    originX: 0,
    originY: 0,
    boardLab: [0, 0, 0],
    confidence: 0,
  };
  if (
    !Number.isInteger(srcWidth) ||
    !Number.isInteger(srcHeight) ||
    srcWidth < 8 ||
    srcHeight < 8 ||
    srcRgba.length < srcWidth * srcHeight * 4
  ) {
    return empty;
  }

  const { board, boardLab, count } = classifyPixels(
    srcRgba,
    srcWidth,
    srcHeight,
    0.09,
  );
  if (count < srcWidth * srcHeight * 0.04) return empty;

  const quad = options.quad ?? quadFromMask(board, srcWidth, srcHeight);
  if (!quad) return empty;

  // Rectify at a generous working resolution, then measure the pitch there.
  const spanX = Math.max(
    Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y),
    Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y),
  );
  const spanY = Math.max(
    Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y),
    Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y),
  );
  const workDim = 720;
  const aspect = spanY / Math.max(1, spanX);
  const workW = Math.max(32, Math.round(workDim));
  const workH = Math.max(32, Math.round(workDim * aspect));
  const H = computeHomography(workW, workH, quad);
  const flat = warpBoardImage(srcRgba, srcWidth, srcHeight, workW, workH, H, 1);

  // Edge energy per column / row of the rectified board. Bead boundaries are the
  // only strong, periodic edges inside a board.
  //
  // Blur before differencing. A real photo carries per-pixel noise and, on
  // rendered artwork, a fine dither texture whose period is a few pixels; taking
  // raw adjacent-pixel differences lets that high frequency win the
  // autocorrelation and the pitch collapses to ~7 px. A 3-tap box blur along the
  // differentiation axis suppresses it while leaving bead-scale edges intact.
  const colEdge = new Float64Array(workW);
  const rowEdge = new Float64Array(workH);
  const blurRow = new Float64Array(workW);
  const blurCol = new Float64Array(workH);
  // Column profile: average luminance per column, then difference neighbours.
  for (let y = 0; y < workH; y++) {
    for (let x = 0; x < workW; x++) {
      const o = (y * workW + x) * 4;
      blurRow[x] +=
        (flat.rgba[o] * 0.299 +
          flat.rgba[o + 1] * 0.587 +
          flat.rgba[o + 2] * 0.114) /
        255;
    }
  }
  for (let x = 0; x < workW; x++) blurRow[x] /= workH;
  for (let x = 1; x < workW; x++)
    colEdge[x] = Math.abs(blurRow[x] - blurRow[x - 1]);
  for (let x = 0; x < workW; x++) {
    for (let y = 0; y < workH; y++) {
      const o = (y * workW + x) * 4;
      blurCol[y] +=
        (flat.rgba[o] * 0.299 +
          flat.rgba[o + 1] * 0.587 +
          flat.rgba[o + 2] * 0.114) /
        255;
    }
  }
  for (let y = 0; y < workH; y++) blurCol[y] /= workW;
  for (let y = 1; y < workH; y++)
    rowEdge[y] = Math.abs(blurCol[y] - blurCol[y - 1]);

  // A bead spans at most a tenth of the board and at least 6 px.
  const lo = 6;
  const hi = Math.max(lo + 2, Math.floor(Math.min(workW, workH) / 4));
  let pitchXWork = dominantPitch(colEdge, lo, hi);
  let pitchYWork = dominantPitch(rowEdge, lo, hi);
  if (pitchXWork <= 0 || pitchYWork <= 0) return { ...empty, boardLab, quad };
  // Bead pitch is square: if the two axes disagree wildly, trust the shorter.
  if (pitchXWork > pitchYWork * 1.3 || pitchYWork > pitchXWork * 1.3) {
    const p = Math.min(pitchXWork, pitchYWork);
    pitchXWork = p;
    pitchYWork = p;
  }

  const toSrcX = spanX / workW;
  const toSrcY = spanY / workH;
  const pitchX = pitchXWork * toSrcX;
  const pitchY = pitchYWork * toSrcY;

  // Normalise against the caller's expected dimensions: a board of N beads has
  // span / pitch close to N, so pick the integer N that best fits.
  let cols = Math.max(1, Math.round(spanX / pitchX));
  let rows = Math.max(1, Math.round(spanY / pitchY));
  if (options.expectedCols && options.expectedCols > 0)
    cols = options.expectedCols;
  if (options.expectedRows && options.expectedRows > 0)
    rows = options.expectedRows;

  const refinedPitchX = spanX / cols;
  const refinedPitchY = spanY / rows;

  // Confidence: how periodic the edges actually were. A clean bead lattice has
  // strong autocorrelation at the chosen lag.
  const norm = (profile: Float64Array, lag: number) => {
    const n = profile.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += profile[i];
    mean /= n;
    let s = 0;
    let v = 0;
    for (let i = 0; i + lag < n; i++)
      s += (profile[i] - mean) * (profile[i + lag] - mean);
    for (let i = 0; i < n; i++) v += (profile[i] - mean) * (profile[i] - mean);
    return v > 0 ? (s / v / (n - lag)) * n : 0;
  };
  const confidence = Math.max(
    0,
    Math.min(1, (norm(colEdge, pitchXWork) + norm(rowEdge, pitchYWork)) / 2),
  );

  return {
    quad,
    pitchX: refinedPitchX,
    pitchY: refinedPitchY,
    cols,
    rows,
    originX: quad[0].x + refinedPitchX / 2,
    originY: quad[0].y + refinedPitchY / 2,
    boardLab,
    confidence,
  };
}
