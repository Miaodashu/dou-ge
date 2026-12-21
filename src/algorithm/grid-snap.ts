// Grid detection & adaptive walk-cut snapping for AI pseudo-pixel art ("AI Mixels")
// and pre-pixelated sprites. Pure array math, safe in Web Workers and Node.

export type GridEstimate = {
  detected: boolean;
  cols: number;
  rows: number;
  stepX: number;
  stepY: number;
  phaseX: number;
  phaseY: number;
  confidence: number;
};

function edgeProfiles(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): { col: Float64Array; row: Float64Array } {
  const col = new Float64Array(width),
    row = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 1; x < width; x++) {
      const p = rowOff + x * 4,
        q = p - 4;
      const a1 = rgba[p + 3],
        a0 = rgba[q + 3];
      if (a1 < 32 && a0 < 32) continue;
      const dr = rgba[p] - rgba[q],
        dg = rgba[p + 1] - rgba[q + 1],
        db = rgba[p + 2] - rgba[q + 2],
        da = (a1 - a0) * 1.5;
      col[x] += Math.sqrt(
        0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + da * da,
      );
    }
  }
  for (let y = 1; y < height; y++) {
    const rowOff = y * width * 4,
      prevOff = (y - 1) * width * 4;
    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 4,
        q = prevOff + x * 4;
      const a1 = rgba[p + 3],
        a0 = rgba[q + 3];
      if (a1 < 32 && a0 < 32) continue;
      const dr = rgba[p] - rgba[q],
        dg = rgba[p + 1] - rgba[q + 1],
        db = rgba[p + 2] - rgba[q + 2],
        da = (a1 - a0) * 1.5;
      row[y] += Math.sqrt(
        0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + da * da,
      );
    }
  }
  return { col, row };
}

function highPassProfile(profile: Float64Array, radius: number): Float64Array {
  const n = profile.length,
    out = new Float64Array(n),
    prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + profile[i];
  for (let i = 1; i < n; i++) {
    const lo = Math.max(1, i - radius),
      hi = Math.min(n - 1, i + radius);
    const localMean = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
    out[i] = Math.max(0, profile[i] - localMean * 0.85);
  }
  return out;
}

function bestAxisPeriod(
  rawProfile: Float64Array,
  minCells = 8,
  maxCells = 128,
): { cells: number; step: number; phase: number; score: number } {
  const len = rawProfile.length;
  const hp = highPassProfile(rawProfile, 3);
  let totalEnergy = 0;
  for (let i = 1; i < len; i++) totalEnergy += hp[i];
  const meanEnergy = totalEnergy / Math.max(1, len - 1);
  if (meanEnergy <= 1e-6)
    return { cells: minCells, step: len / minCells, phase: 0, score: 0 };

  let bestCells = minCells,
    bestPhase = 0,
    bestScore = 0;
  const loCells = Math.max(minCells, Math.ceil(len / 48)),
    hiCells = Math.min(maxCells, Math.floor(len / 4));
  for (let cells = loCells; cells <= hiCells; cells++) {
    const step = len / cells;
    const phaseSamples = Math.min(16, Math.max(4, Math.round(step)));
    for (let p = 0; p < phaseSamples; p++) {
      const phase = (p / phaseSamples - 0.5) * step;
      let onCut = 0,
        midCell = 0,
        cuts = 0,
        mids = 0;
      for (let k = 1; k < cells; k++) {
        const cutIdx = Math.round(k * step + phase);
        if (cutIdx >= 1 && cutIdx < len) {
          onCut +=
            hp[cutIdx] +
            0.5 *
              ((cutIdx > 1 ? hp[cutIdx - 1] : 0) +
                (cutIdx + 1 < len ? hp[cutIdx + 1] : 0));
          cuts++;
        }
      }
      for (let k = 0; k < cells; k++) {
        const midIdx = Math.round((k + 0.5) * step + phase);
        if (midIdx >= 1 && midIdx < len) {
          midCell += hp[midIdx];
          mids++;
        }
      }
      if (!cuts || !mids) continue;
      const avgCut = onCut / cuts,
        avgMid = midCell / mids;
      const precision =
        Math.max(0, avgCut - avgMid) / (avgCut + avgMid + meanEnergy + 1e-6);
      const coverage = Math.min(1, onCut / (totalEnergy * 0.6 + 1e-6));
      const harmonicPenalty = 1 - 0.0018 * cells;
      const score = precision * (0.4 + 0.6 * coverage) * harmonicPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestCells = cells;
        bestPhase = ((phase % step) + step) % step;
      }
    }
  }
  return {
    cells: bestCells,
    step: len / bestCells,
    phase: bestPhase,
    score: Math.max(0, Math.min(1, bestScore * 1.35)),
  };
}

// Detect whether an input RGBA buffer comes from pixel / AI-mixel artwork and
// estimate its logical grid resolution.
export function detectPixelGrid(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): GridEstimate {
  if (width < 32 || height < 32) {
    return {
      detected: false,
      cols: width,
      rows: height,
      stepX: 1,
      stepY: 1,
      phaseX: 0,
      phaseY: 0,
      confidence: 0,
    };
  }
  const { col, row } = edgeProfiles(rgba, width, height);
  const xEst = bestAxisPeriod(col),
    yEst = bestAxisPeriod(row);
  // Square pixel blocks should have roughly consistent X and Y step sizes.
  const stepRatio =
    Math.min(xEst.step, yEst.step) / Math.max(xEst.step, yEst.step);
  const confidence = Math.min(xEst.score, yEst.score) * (0.5 + 0.5 * stepRatio);
  return {
    detected: confidence >= 0.34 && stepRatio >= 0.72,
    cols: xEst.cells,
    rows: yEst.cells,
    stepX: xEst.step,
    stepY: yEst.step,
    phaseX: xEst.phase,
    phaseY: yEst.phase,
    confidence,
  };
}

function walkAxisCuts(
  profile: Float64Array,
  cells: number,
  scale: number,
): Int32Array {
  const len = cells * scale;
  const cuts = new Int32Array(cells + 1);
  cuts[0] = 0;
  cuts[cells] = len;
  if (cells <= 1) return cuts;

  let sum = 0;
  for (let i = 1; i < len; i++) sum += profile[i];
  const mean = sum / Math.max(1, len - 1);
  if (mean <= 1e-6) {
    for (let k = 1; k < cells; k++) cuts[k] = k * scale;
    return cuts;
  }

  // 1. Global sub-cell phase alignment in [-6, +6] subpixels.
  let bestShift = 0,
    bestEnergy = -Infinity,
    zeroEnergy = 0;
  for (let shift = -6; shift <= 6; shift++) {
    let onCut = 0,
      mid = 0,
      n = 0;
    for (let k = 1; k < cells; k++) {
      const c = k * scale + shift;
      const m = c - (scale >> 1);
      if (c >= 1 && c < len) {
        onCut +=
          profile[c] +
          0.35 * (profile[c - 1] + (c + 1 < len ? profile[c + 1] : 0));
        n++;
      }
      if (m >= 1 && m < len) mid += profile[m];
    }
    const score = n ? (onCut - mid) / n - 0.015 * Math.abs(shift) * mean : 0;
    if (shift === 0) zeroEnergy = score;
    if (score > bestEnergy) {
      bestEnergy = score;
      bestShift = shift;
    }
  }
  // Only apply global phase shift if periodicity clearly beats nominal alignment.
  const shift =
    bestEnergy > Math.max(zeroEnergy + mean * 0.12, mean * 0.18)
      ? bestShift
      : 0;

  // Snap outer boundary cuts if phase shift indicates a leading/trailing partial block seam.
  if (shift > 0 && shift <= 6 && profile[shift] > mean * 1.25) {
    cuts[0] = shift;
  }
  if (
    shift < 0 &&
    len + shift >= len - 6 &&
    profile[len + shift] > mean * 1.25
  ) {
    cuts[cells] = len + shift;
  }

  // 2. Bounded local Walk-Cuts: walk each cut within +-5 subpixels toward local gradient peak.
  const minSpan = Math.max(6, Math.floor(scale * 0.55));
  for (let k = 1; k < cells; k++) {
    const nominal = k * scale + shift;
    const minPos = Math.max(cuts[k - 1] + minSpan, nominal - 5);
    const maxPos = Math.min(cuts[cells] - (cells - k) * minSpan, nominal + 5);
    let bestPos = Math.max(minPos, Math.min(maxPos, nominal)),
      bestVal = -Infinity;
    for (let pos = minPos; pos <= maxPos; pos++) {
      const val = profile[pos] - 0.14 * Math.abs(pos - nominal) * mean;
      if (val > bestVal) {
        bestVal = val;
        bestPos = pos;
      }
    }
    // Snap only if local edge is genuinely sharper than surrounding baseline.
    cuts[k] =
      profile[bestPos] > mean * 1.25
        ? bestPos
        : Math.max(minPos, Math.min(maxPos, nominal));
  }
  return cuts;
}

// Resample a (w*16)x(h*16) supersampled RGBA buffer by snapping grid cuts onto
// actual pixel-block transitions and trimming 1-subpixel anti-aliased cut blur.
export function snapSupersampledDetail(
  detail: Uint8ClampedArray,
  w: number,
  h: number,
  scale = 16,
): Uint8ClampedArray {
  const W = w * scale,
    H = h * scale;
  if (detail.length !== W * H * 4 || (w <= 1 && h <= 1)) return detail;
  const { col, row } = edgeProfiles(detail, W, H);
  const xCuts = walkAxisCuts(col, w, scale),
    yCuts = walkAxisCuts(row, h, scale);

  // Fast exit if all cuts remained at exact uniform nominal positions and no strong grid edges exist.
  let moved = false;
  for (let k = 1; k < w; k++) if (xCuts[k] !== k * scale) moved = true;
  for (let m = 1; m < h; m++) if (yCuts[m] !== m * scale) moved = true;

  const out = new Uint8ClampedArray(detail.length);
  const srcX = new Int32Array(W),
    srcY = new Int32Array(H);

  for (let k = 0; k < w; k++) {
    const x0 = xCuts[k],
      x1 = xCuts[k + 1],
      span = x1 - x0;
    // Trim 1 subpixel at snapped boundaries to reject AI upscaler anti-alias blur.
    const trim = moved && span >= 10 ? 1 : 0;
    const a = x0 + trim,
      b = Math.max(a, x1 - 1 - trim);
    for (let i = 0; i < scale; i++) {
      srcX[k * scale + i] = a + Math.round(((i + 0.5) / scale) * (b - a));
    }
  }
  for (let m = 0; m < h; m++) {
    const y0 = yCuts[m],
      y1 = yCuts[m + 1],
      span = y1 - y0;
    const trim = moved && span >= 10 ? 1 : 0;
    const a = y0 + trim,
      b = Math.max(a, y1 - 1 - trim);
    for (let j = 0; j < scale; j++) {
      srcY[m * scale + j] = a + Math.round(((j + 0.5) / scale) * (b - a));
    }
  }

  for (let Y = 0; Y < H; Y++) {
    const sy = srcY[Y] * W;
    const dstRow = Y * W;
    for (let X = 0; X < W; X++) {
      const sp = (sy + srcX[X]) * 4,
        dp = (dstRow + X) * 4;
      out[dp] = detail[sp];
      out[dp + 1] = detail[sp + 1];
      out[dp + 2] = detail[sp + 2];
      out[dp + 3] = detail[sp + 3];
    }
  }
  return out;
}
