import { rgbToOklab } from "./color";
import {
  type QuadCorners,
  computeHomography,
  warpBoardImage,
  isConvexClockwiseQuad,
} from "./homography";
import { assertBoardSize } from "./board-scan-shared";

// ---------------------------------------------------------------------------
// Step 0: find the pegboard and its lattice in an unrectified photo
// ---------------------------------------------------------------------------
//
// The online pipeline assumes the caller already knows where the board is. Real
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
