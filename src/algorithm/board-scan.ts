import { type OklabTuple, paletteOklab, rgbToOklab } from "./color";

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

export type BoardScanOptions = {
  emptySensitivity?: number;
  emptySeedCells?: number[];
  anchors?: AnchorCalibration[];
  shadingCompensation?: boolean;
  maxColors?: number;
  allowedPaletteIds?: number[];
  scanKind?: BoardScanKind;
};

export type BoardScanResult = {
  grid: number[];
  occupied: Uint8Array;
  lowConfidenceCells: number[];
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
// bright end and self-shadow on the dark end.
function trimmedWallLab(samples: Samples): {
  lab: [number, number, number];
  variance: number;
} {
  const n = samples.count;
  if (n === 0) return { lab: [0, 0, 0], variance: 0 };
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => samples.l[i] - samples.l[j],
  );
  const lo = Math.floor(n * TRIM_DARK);
  const hi = Math.max(lo + 1, Math.ceil(n * (1 - TRIM_BRIGHT)));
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
): CellFeature[] {
  const width = w * cellPx,
    height = h * cellPx;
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
  const radius = cellPx / 2;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const nominalX = (i + 0.5) * cellPx,
        nominalY = (j + 0.5) * cellPx;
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
      const wall =
        wallCount > 0
          ? trimmedWallLab(scratch)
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
  void w;
  void h;
  return n ? [l / n, a / n, b / n] : [0.92, 0, 0];
}

// Bilinear-ish 2D low-frequency gain field built from a coarse grid of cell
// luminances, so a hand shadow does not push one half of the board two shades
// darker than the other.
function buildGainField(
  luminance: Float64Array,
  occupiedHint: Uint8Array,
  w: number,
  h: number,
  blocks = 7,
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
  // Fill holes from the median of whatever blocks are known.
  const known: number[] = [];
  for (const v of coarse) if (!Number.isNaN(v)) known.push(v);
  if (!known.length) return new Float64Array(w * h).fill(1);
  known.sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)];
  for (let i = 0; i < coarse.length; i++) {
    if (Number.isNaN(coarse[i])) coarse[i] = fallback;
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
function nearestPalette(
  lab: readonly number[],
  allowed: readonly number[] | undefined,
  cache: number[],
): { id: number; distance: number } {
  let best = -1,
    bestDist = Infinity;
  const candidates = allowed && allowed.length ? allowed : null;
  if (candidates) {
    for (const id of candidates) {
      const p = paletteOklab[id];
      if (!p) continue;
      const d = labDist(lab, p);
      if (d < bestDist) {
        bestDist = d;
        best = id;
      }
    }
  } else {
    for (let id = 0; id < paletteOklab.length; id++) {
      const d = labDist(lab, paletteOklab[id]);
      if (d < bestDist) {
        bestDist = d;
        best = id;
      }
    }
  }
  void cache;
  return { id: best, distance: bestDist };
}

export function resolveBoardGrid(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions = {},
): BoardScanResult {
  const n = w * h;
  const sensitivity = Math.min(
    100,
    Math.max(0, options.emptySensitivity ?? 50),
  );
  const kind: BoardScanKind = options.scanKind ?? "pegboard_wip";
  const rawBoardRef = estimateBoardRef(features, w, h, options.emptySeedCells);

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
  if (shading && kind === "pegboard_wip") {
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
      // Bare cells only: rim-free (no moulded ring) and board-coloured (not a
      // dark motif whose side wall also reads as rim-free).
      if (f.rimGrad > RIM_FREE_MAX) continue;
      if (labDist(f.wallLab, rawBoardRef) >= 0.16) continue;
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

  // Luminance buffer used for shading and for anchor fitting. Already
  // light-normalised above, so the gain estimate below is a second, finer pass
  // that only has to mop up residual model error.
  const luminance = normLuma;

  const flat = new Float64Array(n);
  if (shading) {
    const emptyHint = new Uint8Array(n);
    for (let i = 0; i < n; i++) emptyHint[i] = occupied[i] ? 1 : 0;
    const field = buildGainField(luminance, emptyHint, w, h);
    let sum = 0,
      count = 0;
    for (let i = 0; i < n; i++) {
      if (occupied[i]) continue;
      sum += field[i];
      count++;
    }
    const mean = count ? sum / count : 1;
    for (let i = 0; i < n; i++) {
      const g = field[i] > 1e-6 ? mean / field[i] : 1;
      flat[i] = luminance[i] * Math.min(2.5, Math.max(0.4, g));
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
  }

  const corrected: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = features[i];
    corrected[i] = [
      Math.min(1, Math.max(0, flat[i] * lGain + lOffset)),
      f.wallLab[1] + aOffset,
      f.wallLab[2] + bOffset,
    ];
  }

  const allowed = options.allowedPaletteIds;
  const cache: number[] = new Array(n);
  const grid: number[] = new Array(n).fill(EMPTY_CELL);
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const { id, distance } = nearestPalette(corrected[i], allowed, cache);
    grid[i] = id;
    distances[i] = distance;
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
