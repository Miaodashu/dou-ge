import { rgbToOklab } from "./color";
import type {
  VlmLatticeReconcileInput,
  VlmLatticeReconcileResult,
  AlignedLattice,
  LatticeResidualStats,
  PhaseAlignmentOptions,
} from "./board-scan-types";
import {
  validBoardSize,
  assertBoardSize,
  pointInNormalizedRegions,
} from "./board-scan-shared";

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

  const snapExpectedAxis = (
    measured: number,
    phase: number,
    pitch: number,
    spanPx: number,
    expected: number | undefined,
  ): { count: number; phase: number } => {
    if (
      expected &&
      expected > 0 &&
      measured > 0 &&
      Math.abs(measured - expected) / expected <= 0.25
    ) {
      const snapped = Math.max(1, Math.min(maxCols, expected));
      let nextPhase = phase;
      if (snapped > measured && pitch > 0) {
        const delta = snapped - measured;
        const kBefore = Math.max(
          0,
          Math.min(delta, Math.round(phase / pitch)),
        );
        nextPhase = phase - kBefore * pitch;
      } else if (snapped < measured && pitch > 0 && phase < -0.4 * pitch) {
        const delta = measured - snapped;
        const kShift = Math.max(
          0,
          Math.min(delta, Math.round(-phase / pitch)),
        );
        nextPhase = phase + kShift * pitch;
      }
      void spanPx;
      return { count: snapped, phase: nextPhase };
    }
    return { count: Math.max(1, Math.min(maxCols, measured)), phase };
  };
  const snappedX = snapExpectedAxis(
    outCols,
    outPhaseX,
    outPitchX,
    width,
    options.expectedCols,
  );
  const snappedY = snapExpectedAxis(
    outRows,
    outPhaseY,
    outPitchY,
    height,
    options.expectedRows,
  );
  const finalCols = snappedX.count;
  const finalRows = snappedY.count;
  outPhaseX = snappedX.phase;
  outPhaseY = snappedY.phase;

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

  const candidate: AlignedLattice = {
    cols: finalCols,
    rows: finalRows,
    pitchX: outPitchX,
    pitchY: outPitchY,
    phaseX: outPhaseX,
    phaseY: outPhaseY,
    confidence,
  };

  // Residual Improvement Gate: when the caller already supplied expectedCols &
  // expectedRows on a rectified buffer, only depart from the canonical (0, 0)
  // lattice if the candidate strictly reduces cell-ring residual variance.
  if (
    options.expectedCols &&
    options.expectedRows &&
    finalCols === options.expectedCols &&
    finalRows === options.expectedRows &&
    !shouldAcceptLatticeCalibration(
      warpedRgba,
      width,
      height,
      finalCols,
      finalRows,
      candidate,
      {
        subjectBox: options.subjectBox,
        ignoreRegions: options.ignoreRegions,
      },
    )
  ) {
    return {
      cols: finalCols,
      rows: finalRows,
      pitchX: width / finalCols,
      pitchY: height / finalRows,
      phaseX: 0,
      phaseY: 0,
      confidence,
    };
  }

  return candidate;
}

export function evaluateLatticeResidual(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  lattice: Pick<
    AlignedLattice,
    "cols" | "rows" | "phaseX" | "phaseY" | "pitchX" | "pitchY"
  >,
  options: {
    subjectBox?: readonly [number, number, number, number];
    ignoreRegions?: readonly (readonly [number, number, number, number])[];
  } = {},
): LatticeResidualStats {
  const { cols, rows, phaseX, phaseY, pitchX, pitchY } = lattice;
  if (
    !rgba ||
    width < 8 ||
    height < 8 ||
    rgba.length < width * height * 4 ||
    !(cols > 0) ||
    !(rows > 0) ||
    !(pitchX > 0) ||
    !(pitchY > 0) ||
    !Number.isFinite(phaseX) ||
    !Number.isFinite(phaseY)
  ) {
    return {
      valid: false,
      meanVar: 1,
      meanSeam: 0,
      pitchAniso: 0,
      oobCells: Infinity,
      cost: Infinity,
      fgCount: 0,
    };
  }

  const pitchAniso = Math.abs(Math.log(pitchX / pitchY));
  const overLeft = Math.max(0, -phaseX) / pitchX;
  const overTop = Math.max(0, -phaseY) / pitchY;
  const overRight = Math.max(0, phaseX + cols * pitchX - width) / pitchX;
  const overBottom = Math.max(0, phaseY + rows * pitchY - height) / pitchY;
  const oobCells = overLeft + overTop + overRight + overBottom;
  if (oobCells > 0.4) {
    return {
      valid: false,
      meanVar: 1,
      meanSeam: 0,
      pitchAniso,
      oobCells,
      cost: 1 + oobCells,
      fgCount: 0,
    };
  }

  const box = options.subjectBox;
  const ignore = options.ignoreRegions ?? [];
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

  // Estimate frame-border background Lab directly in pixel space so baseline
  // and candidate lattices share an identical foreground threshold reference.
  const bgSamples: [number, number, number][] = [];
  const bStepX = Math.max(1, Math.floor(width / 48));
  const bStepY = Math.max(1, Math.floor(height / 48));
  const insetX = Math.min(3, Math.floor(width / 8));
  const insetY = Math.min(3, Math.floor(height / 8));
  const pushBg = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const o = (py * width + px) * 4;
    if (rgba[o + 3] < 32) return;
    bgSamples.push(rgbToOklab(rgba[o], rgba[o + 1], rgba[o + 2]));
  };
  for (let x = 0; x < width; x += bStepX) {
    pushBg(x, insetY);
    pushBg(x, height - 1 - insetY);
  }
  for (let y = bStepY; y < height - bStepY; y += bStepY) {
    pushBg(insetX, y);
    pushBg(width - 1 - insetX, y);
  }
  const medOf = (vals: number[]): number => {
    if (!vals.length) return 0;
    const s = vals.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const bgLab: [number, number, number] = bgSamples.length
    ? [
        medOf(bgSamples.map((s) => s[0])),
        medOf(bgSamples.map((s) => s[1])),
        medOf(bgSamples.map((s) => s[2])),
      ]
    : [0.88, 0, 0];

  const stride = Math.max(1, Math.ceil(Math.sqrt((cols * rows) / 400)));
  let sumVar = 0;
  let sumSeam = 0;
  let fgCount = 0;
  let allVar = 0;
  let allSeam = 0;
  let allCount = 0;

  for (let j = 0; j < rows; j += stride) {
    for (let i = 0; i < cols; i += stride) {
      const cx = phaseX + (i + 0.5) * pitchX;
      const cy = phaseY + (j + 0.5) * pitchY;
      if (cx < 1 || cy < 1 || cx >= width - 1 || cy >= height - 1) continue;
      if (!inMask(cx / width, cy / height)) continue;

      let sl = 0,
        sa = 0,
        sb = 0,
        sl2 = 0,
        sa2 = 0,
        sb2 = 0,
        n = 0;
      for (let a = 0; a < 12; a++) {
        const ang = (a / 12) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sAng = Math.sin(ang);
        for (const rf of [0.26, 0.34]) {
          const px = Math.floor(cx + ca * pitchX * rf);
          const py = Math.floor(cy + sAng * pitchY * rf);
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
      if (n < 8) continue;
      const ml = sl / n;
      const ma = sa / n;
      const mb = sb / n;
      const variance = Math.max(
        0,
        sl2 / n - ml * ml + (sa2 / n - ma * ma) + (sb2 / n - mb * mb),
      );

      let seamDiff = 0;
      let sn = 0;
      for (const [dx, dy] of [
        [0.5, 0],
        [-0.5, 0],
        [0, 0.5],
        [0, -0.5],
      ]) {
        const sx = Math.floor(cx + dx * pitchX);
        const sy = Math.floor(cy + dy * pitchY);
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        const so = (sy * width + sx) * 4;
        if (rgba[so + 3] < 32) continue;
        const slab = rgbToOklab(rgba[so], rgba[so + 1], rgba[so + 2]);
        seamDiff += Math.abs(ml - slab[0]);
        sn++;
      }
      const seam = sn ? seamDiff / sn : 0;

      allVar += variance;
      allSeam += seam;
      allCount++;

      const dBg = Math.hypot(ml - bgLab[0], ma - bgLab[1], mb - bgLab[2]);
      if (dBg > 0.045 || seam > 0.025) {
        sumVar += variance;
        sumSeam += seam;
        fgCount++;
      }
    }
  }

  if (allCount === 0) {
    return {
      valid: false,
      meanVar: 1,
      meanSeam: 0,
      pitchAniso,
      oobCells,
      cost: 1 + oobCells,
      fgCount: 0,
    };
  }

  const meanVar = fgCount >= 8 ? sumVar / fgCount : allVar / allCount;
  const meanSeam = fgCount >= 8 ? sumSeam / fgCount : allSeam / allCount;
  const cost =
    meanVar - 0.08 * meanSeam + 0.015 * pitchAniso + 0.05 * oobCells;
  return {
    valid: true,
    meanVar,
    meanSeam,
    pitchAniso,
    oobCells,
    cost,
    fgCount,
  };
}

export function shouldAcceptLatticeCalibration(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  baseCols: number,
  baseRows: number,
  candidate: AlignedLattice,
  options: {
    subjectBox?: readonly [number, number, number, number];
    ignoreRegions?: readonly (readonly [number, number, number, number])[];
  } = {},
): boolean {
  if (
    !validBoardSize(baseCols, baseRows) ||
    !validBoardSize(candidate.cols, candidate.rows) ||
    candidate.confidence <= 0.18 ||
    !(candidate.pitchX > 0) ||
    !(candidate.pitchY > 0)
  ) {
    return false;
  }
  const candStats = evaluateLatticeResidual(
    rgba,
    width,
    height,
    candidate,
    options,
  );
  if (!candStats.valid) return false;

  const baseStats = evaluateLatticeResidual(
    rgba,
    width,
    height,
    {
      cols: baseCols,
      rows: baseRows,
      phaseX: 0,
      phaseY: 0,
      pitchX: width / baseCols,
      pitchY: height / baseRows,
    },
    options,
  );
  if (!baseStats.valid) return true;

  if (candidate.cols === baseCols && candidate.rows === baseRows) {
    return (
      candStats.cost <= baseStats.cost - 0.0008 &&
      candStats.meanVar <= baseStats.meanVar * 0.94
    );
  }
  return (
    candStats.cost <= baseStats.cost - 0.0008 &&
    candStats.meanVar <= baseStats.meanVar * 0.96
  );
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
