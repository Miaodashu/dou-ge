import { rgbToOklab } from "./color";
import {
  DEFAULT_CELL_PX,
  isConvexClockwiseQuad,
  type Point2D,
  type QuadCorners,
} from "./homography";
import { validBoardSize } from "./board-scan-shared";

type Photo = { rgba: Uint8ClampedArray; width: number; height: number };
type Peak = Point2D & { c: number; r: number; score: number };

export type HoleAxisRecovery = {
  xSlope: number;
  ySlope: number;
  xBest: number;
  yBest: number;
  xPitch: number;
  yPitch: number;
};

// Primary slope-concentration gate: lowered from 0.08 to 0.06 so partial/WIP
// pegboards (such as Nezha with x.best ≈ 0.06755) recover their true clockwise
// tilt instead of dropping to zero-slope axis tracking.
const AXIS_SLOPE_GATE = 0.06;

// Effective outer bead radius relative to lattice pitch (R ≈ 0.481 * pitch).
// Three concentric sampling rings at [0.57R, 0.69R, 0.77R] -> [0.275, 0.33, 0.37]
// × 24 angles = 72 bilinear sample points per cell, avoiding the inner hole
// (< 0.28R) and neighbouring bead walls (> 0.85R).
export const WALL_SAMPLE_RING_FACTORS = [0.57, 0.69, 0.77] as const;
const WALL_SAMPLE_PITCH_RINGS = [0.275, 0.33, 0.37] as const;

// Autocorrelate high-pass rows/columns separately: projecting the entire photo
// first cancels the signal when pitch or phase drifts along the other axis.
function period(gray: Float32Array, w: number, h: number, vertical: boolean) {
  const stride = vertical ? w : 1,
    line = vertical ? 1 : w;
  const length = vertical ? h : w,
    count = vertical ? w : h;
  const max = Math.min(96, Math.floor(length / 5));
  const corr: number[] = [];
  for (let lag = 0; lag <= max; lag++) {
    let ab = 0,
      aa = 0,
      bb = 0;
    for (
      let j = Math.floor(count * 0.18);
      j < count * 0.82;
      j += Math.max(1, Math.floor(count / 90))
    ) {
      for (let i = Math.floor(length * 0.18); i < length * 0.82 - lag; i += 2) {
        const k = j * line + i * stride;
        const a = gray[k],
          b = gray[k + lag * stride];
        ab += a * b;
        aa += a * a;
        bb += b * b;
      }
    }
    corr.push(ab / Math.sqrt(aa * bb || 1));
  }
  let best = 0;
  for (let i = 7; i < max; i++) {
    if (
      corr[i] > 0.09 &&
      corr[i] >= corr[i - 1] &&
      corr[i] > corr[i + 1] &&
      (!best || corr[i] > corr[best] * 1.4)
    )
      best = i;
  }
  return best;
}

function ringOffsets(px: number, py: number, w: number, r: number, n: number) {
  return Int32Array.from({ length: n }, (_, i) => {
    const t = (i * 2 * Math.PI) / n;
    return (
      Math.round(Math.cos(t) * px * r) + w * Math.round(Math.sin(t) * py * r)
    );
  });
}

// Signed, variance-normalised contrast keeps dark beads and rejects edges.
function holeMap(
  gray: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number,
) {
  const inside = ringOffsets(px, py, w, 0.1, 8),
    wall = ringOffsets(px, py, w, 0.34, 20);
  const scores = new Float32Array(w * h);
  for (let y = py >> 1; y < h - (py >> 1); y++)
    for (let x = px >> 1; x < w - (px >> 1); x++) {
      const k = y * w + x;
      let a = 0,
        b = 0,
        aa = 0,
        bb = 0;
      for (let i = 0; i < inside.length; i++) {
        const v = gray[k + inside[i]];
        a += v;
        aa += v * v;
      }
      for (let i = 0; i < wall.length; i++) {
        const v = gray[k + wall[i]];
        b += v;
        bb += v * v;
      }
      a /= inside.length;
      b /= wall.length;
      if (b > a)
        scores[k] = Math.min(
          5,
          (b - a) /
            (5 +
              Math.sqrt(Math.max(0, aa / inside.length - a * a)) +
              Math.sqrt(Math.max(0, bb / wall.length - b * b))),
        );
    }
  return scores;
}

// Assign integer coordinates by walking the strongest connected lattice.
// A missing or obscured hole cannot shift the rest of its row by one column.
function lattice(
  scores: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number,
) {
  const index = new Int32Array(w * h);
  const points: Peak[] = [];
  const dx = Math.round(px * 0.24),
    dy = Math.round(py * 0.24);
  for (let y = dy; y < h - dy; y++)
    for (let x = dx; x < w - dx; x++) {
      const k = y * w + x,
        s = scores[k];
      if (s < 1.12) continue;
      let peak = true;
      for (let v = -dy; v <= dy && peak; v++)
        for (let u = -dx; u <= dx; u++) {
          const j = k + v * w + u;
          if (scores[j] > s || (scores[j] === s && j < k)) {
            peak = false;
            break;
          }
        }
      if (peak) index[k] = points.push({ x, y, score: s, c: NaN, r: NaN });
    }
  let best: Peak[] = [];
  for (const seed of points.slice().sort((a, b) => b.score - a.score)) {
    if (Number.isFinite(seed.c)) continue;
    seed.c = seed.r = 0;
    const group = [seed];
    for (const p of group) {
      for (const [dc, dr] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const x = p.x + dc * px,
          y = p.y + dr * py;
        let closest: Peak | undefined,
          dist = 0.15 ** 2;
        for (let v = Math.max(0, y - dy); v <= Math.min(h - 1, y + dy); v++)
          for (let u = Math.max(0, x - dx); u <= Math.min(w - 1, x + dx); u++) {
            const id = index[v * w + u];
            if (!id) continue;
            const d = ((u - x) / px) ** 2 + ((v - y) / py) ** 2;
            if (d < dist) {
              dist = d;
              closest = points[id - 1];
            }
          }
        if (closest && !Number.isFinite(closest.c)) {
          closest.c = p.c + dc;
          closest.r = p.r + dr;
          group.push(closest);
        }
      }
    }
    if (group.length > best.length) best = group;
  }
  return best;
}

function basis(c: number, r: number) {
  return [1, c, r, c * r, c * c, r * r];
}

// Least-squares second order surface for perspective and lens drift.
function fit(points: Peak[]) {
  const a = Array.from({ length: 6 }, () => new Float64Array(8));
  for (const { x, y, c, r } of points) {
    const v = [...basis(c, r), x, y];
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 8; j++) a[i][j] += v[i] * v[j];
  }
  for (let i = 0; i < 6; i++) {
    let pivot = i;
    for (let k = i + 1; k < 6; k++)
      if (Math.abs(a[k][i]) > Math.abs(a[pivot][i])) pivot = k;
    [a[i], a[pivot]] = [a[pivot], a[i]];
    const diag = a[i][i];
    if (Math.abs(diag) < 1e-7) return null;
    for (let j = i; j < 8; j++) a[i][j] /= diag;
    for (let k = 0; k < 6; k++)
      if (k !== i) {
        const f = a[k][i];
        for (let j = i; j < 8; j++) a[k][j] -= f * a[i][j];
      }
  }
  return (c: number, r: number) => {
    const v = basis(c, r);
    let x = 0,
      y = 0;
    for (let i = 0; i < 6; i++) {
      x += a[i][6] * v[i];
      y += a[i][7] * v[i];
    }
    return { x, y };
  };
}

// A connected patch can end at a dark seam or a run of specular highlights.
// Never extrapolate a quadratic fitted to that patch across the whole photo.
// Instead trace the strongest cross-section of the hole response on each axis.
// A bounded step cost lets pitch drift but prevents half-period switches to
// inter-bead gaps. Weak stretches inherit the periodicity of their neighbours.
function traceAxis(votes: Float64Array, pitch: number) {
  const n = votes.length;
  const quality = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  let end = n - 1;
  const radius = Math.max(1, Math.round(pitch * 0.1));
  for (let x = 0; x < n; x++) {
    let local = 0,
      sum = 0;
    for (
      let j = Math.max(0, x - pitch * 2);
      j <= Math.min(n - 1, x + pitch * 2);
      j++
    ) {
      sum += votes[j];
      if (Math.abs(x - j) <= radius) local += votes[j];
    }
    const score = Math.min(3, (4 * local) / (sum + 1));
    let best = x < pitch ? 0 : -Infinity;
    for (let d = Math.ceil(pitch * 0.77); d <= pitch * 1.23 && d <= x; d++) {
      const q = quality[x - d] - ((d - pitch) / (pitch * 0.16)) ** 2;
      if (q > best) {
        best = q;
        back[x] = x - d;
      }
    }
    quality[x] = best + score;
  }
  for (let x = n - pitch; x < n; x++) if (quality[x] > quality[end]) end = x;
  const axis = [];
  for (let i = end; i >= 0; i = back[i]) axis.push(i);
  axis.reverse();
  return [axis[0] - pitch, ...axis, axis[axis.length - 1] + pitch];
}

// Bare pegs are independent of the motif. Accept a new period only when both
// sides have a clear, consistent peak, away from the texture of the artwork.
function pegPitch(
  high: Float32Array,
  w: number,
  h: number,
  pitch: number,
  vertical: boolean,
) {
  const peaks: number[] = [];
  const strip = Math.floor(w * 0.14);
  const min = Math.max(6, Math.floor(pitch * 0.78));
  const max = Math.ceil(pitch * 1.18);
  if (strip < 4 * max) return pitch;
  for (const start of [0, w - strip]) {
    for (let band = 0; band < 6; band++) {
      const top = Math.floor((h * band) / 6);
      const bottom = Math.floor((h * (band + 1)) / 6);
      const corr: number[] = [];
      for (let d = min; d <= max; d++) {
        let ab = 0,
          aa = 0,
          bb = 0;
        for (let y = top; y < bottom - (vertical ? d : 0); y += 2)
          for (let x = start; x < start + strip - (vertical ? 0 : d); x++) {
            const k = y * w + x;
            const a = high[k],
              b = high[k + (vertical ? w * d : d)];
            ab += a * b;
            aa += a * a;
            bb += b * b;
          }
        corr[d] = ab / Math.sqrt(aa * bb || 1);
      }
      let peak = min;
      for (let d = min + 1; d <= max; d++) if (corr[d] > corr[peak]) peak = d;
      if (peak > min && peak < max && corr[peak] > 0.16) peaks.push(peak);
    }
    if (peaks.length < (start ? 8 : 4)) return pitch;
  }
  peaks.sort((a, b) => a - b);
  const mid = peaks[peaks.length >> 1];
  return peaks.filter((p) => Math.abs(p - mid) <= 1).length >=
    peaks.length * 0.8
    ? mid
    : pitch;
}

// Estimate the direction of rows/columns independently of the motif bounding
// box. Maximise circular concentration of separated hole centres, not a linear
// regression over guessed row numbers (a half-cycle phase error can otherwise
// survive every iteration). The side-strip period fixes the harmonic.
function recoverAxes(
  gray: Float32Array,
  scores: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number,
  paper: number,
) {
  const peaks: Point2D[] = [];
  const radius = Math.max(2, Math.round(Math.min(px, py) * 0.29));
  for (let y = radius; y < h - radius; y++) {
    next: for (let x = radius; x < w - radius; x++) {
      const i = y * w + x,
        s = scores[i];
      if (s < 0.88 || gray[i] > paper * 0.62) continue;
      for (let dy = -radius; dy <= radius; dy++)
        for (let dx = -radius; dx <= radius; dx++) {
          const j = i + dy * w + dx;
          if (scores[j] > s || (scores[j] === s && j < i)) continue next;
        }
      peaks.push({ x: x - w / 2, y: y - h / 2 });
    }
  }
  if (peaks.length < 80) return null;
  function axis(
    vertical: boolean,
    period: number,
    span: number,
    cross: number,
  ) {
    let best = 0,
      slope = 0,
      pitch = period,
      phase = 0;
    const stride = Math.max(1, Math.ceil(peaks.length / 1800));
    const dSlope = period / (3 * cross),
      dPitch = (period * period) / (3 * span);
    const count = Math.ceil(peaks.length / stride);
    for (let level = 0; level < 2; level++) {
      const deltaP = dPitch / (level ? 4 : 1),
        deltaS = dSlope / (level ? 4 : 1);
      const p0 = pitch,
        s0 = slope;
      const np = level ? 3 : Math.min(10, Math.ceil((0.028 * period) / deltaP));
      const ns = level ? 3 : Math.min(22, Math.ceil(0.055 / deltaS));
      for (let a = -np; a <= np; a++)
        for (let b = -ns; b <= ns; b++) {
          const p = p0 + a * deltaP,
            s = s0 + b * deltaS;
          let re = 0,
            im = 0;
          for (let k = 0; k < peaks.length; k += stride) {
            const { x, y } = peaks[k];
            const angle =
              (2 * Math.PI * (vertical ? y - s * x : x - s * y)) / p;
            re += Math.cos(angle);
            im += Math.sin(angle);
          }
          const strength = Math.hypot(re, im) / count;
          const score =
            strength /
            (1 +
              0.22 * ((p - period) / (period * 0.025)) ** 2 +
              0.25 * (s / 0.045) ** 2);
          if (score > best) {
            best = score;
            pitch = p;
            slope = s;
            phase = (Math.atan2(im, re) * p) / (2 * Math.PI);
          }
        }
    }
    return { slope, pitch, phase, best };
  }
  const x = axis(false, px, w, h),
    y = axis(true, py, h, w);
  if (Math.max(x.best, y.best) < AXIS_SLOPE_GATE) return null;
  // A weak axis borrows only rotation, never phase, from a stronger one.
  if (x.best < AXIS_SLOPE_GATE) x.slope = -y.slope;
  if (y.best < AXIS_SLOPE_GATE) y.slope = -x.slope;
  return { x, y };
}

function extendedWindow(
  gray: Float32Array,
  scores: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number,
) {
  if (w / px > 180 || h / py > 180) return null;
  const border = [];
  for (let y = 0; y < h; y += 3) {
    for (let x = 0; x < w; x += 3) {
      if (x < px || x >= w - px || y < py || y >= h - py)
        border.push(gray[y * w + x]);
    }
  }
  border.sort((a, b) => a - b);
  const paper = border[border.length >> 1];
  // Only recover a high-contrast object on a fairly uniform light board.
  if (paper < 145 || border[Math.floor(border.length * 0.2)] < paper * 0.78)
    return null;
  const axes = recoverAxes(gray, scores, w, h, px, py, paper);
  const sx = axes?.x.slope ?? 0,
    sy = axes?.y.slope ?? 0;
  const xv = new Float64Array(w),
    yv = new Float64Array(h);
  for (let i = 0; i < scores.length; i++) {
    if (gray[i] > paper * 0.8 || scores[i] < 0.55) continue;
    const value = Math.min(3, scores[i]) ** 2;
    const x = i % w,
      y = Math.floor(i / w);
    const u = Math.round(x - sx * (y - h / 2)),
      v = Math.round(y - sy * (x - w / 2));
    if (u >= 0 && u < w) xv[u] += value;
    if (v >= 0 && v < h) yv[v] += value;
  }
  function guided(
    votes: Float64Array,
    period: number,
    fit?: { best: number; phase: number; pitch: number },
  ) {
    const path = traceAxis(votes, period);
    if (!fit || fit.best < AXIS_SLOPE_GATE) return path;
    const mid = votes.length / 2 + fit.phase;
    const start = mid - Math.ceil(mid / fit.pitch) * fit.pitch;
    return Array.from(
      { length: Math.ceil((votes.length - start) / fit.pitch) + 2 },
      (_, i) => {
        const expected = start + i * fit.pitch;
        const nearest = path.reduce((a, b) =>
          Math.abs(b - expected) < Math.abs(a - expected) ? b : a,
        );
        return (
          expected +
          Math.max(
            -period * 0.12,
            Math.min(period * 0.12, (nearest - expected) * 0.32),
          )
        );
      },
    );
  }
  const xs = guided(xv, px, axes?.x),
    ys = guided(yv, py, axes?.y);
  const at = (axis: number[], x: number) => {
    const i = Math.floor(x);
    return axis[i] + (x - i) * ((axis[i + 1] ?? axis[i]) - axis[i]);
  };
  return {
    cw: xs.length,
    ch: ys.length,
    paper,
    axes: axes
      ? {
          xSlope: axes.x.slope,
          ySlope: axes.y.slope,
          xBest: axes.x.best,
          yBest: axes.y.best,
          xPitch: axes.x.pitch,
          yPitch: axes.y.pitch,
        }
      : undefined,
    predict: (c: number, r: number) => {
      const u = at(xs, c) - w / 2,
        v = at(ys, r) - h / 2,
        det = 1 - sx * sy;
      return { x: w / 2 + (u + sx * v) / det, y: h / 2 + (v + sy * u) / det };
    },
  };
}

export function detectBeadHoles(photo: Photo) {
  const { rgba, width: w, height: h } = photo;
  if (w < 48 || h < 48 || rgba.length !== w * h * 4) return null;
  const gray = new Float32Array(w * h),
    high = new Float32Array(w * h);
  for (let k = 0; k < gray.length; k++)
    gray[k] = (rgba[4 * k] + rgba[4 * k + 1] + rgba[4 * k + 2]) / 3;
  for (let y = 3; y < h - 3; y++)
    for (let x = 3; x < w - 3; x++) {
      const i = y * w + x;
      high[i] = Math.max(
        -40,
        Math.min(
          40,
          gray[i] -
            (gray[i - 3] + gray[i + 3] + gray[i - 3 * w] + gray[i + 3 * w]) *
              0.25,
        ),
      );
    }
  const px = period(high, w, h, false),
    py = period(high, w, h, true);
  if (!px || !py || Math.abs(px - py) > 0.25 * Math.max(px, py)) return null;
  const scores = holeMap(gray, w, h, px, py);
  let points = lattice(scores, w, h, px, py);
  if (points.length < 24 || points.length > 22000) return null;
  for (const limit of [0.45, 0.26]) {
    const predict = fit(points);
    if (!predict) return null;
    points = points.filter((p) => {
      const q = predict(p.c, p.r);
      return Math.hypot((q.x - p.x) / px, (q.y - p.y) / py) < limit;
    });
  }
  const predict = fit(points);
  if (!predict || points.length < 24) return null;
  const cs = points.map((p) => p.c),
    rs = points.map((p) => p.r);
  const left = Math.min(...cs),
    top = Math.min(...rs),
    cols = Math.max(...cs) - left + 1,
    rows = Math.max(...rs) - top + 1;

  if (cols > 140 || rows > 140 || points.length < cols * rows * 0.22)
    return null;
  const patch = {
    cw: cols + 8,
    ch: rows + 8,
    predict: (c: number, r: number) => predict(left - 4 + c, top - 4 + r),
  };
  const first = measureWindow(photo, gray, scores, px, py, cols, rows, patch);
  if (first !== "truncated") return first;
  if (points.length < 80) return null;
  const pegX = pegPitch(high, w, h, px, false);
  const pegY = pegPitch(high, w, h, py, true);
  const localScores =
    pegX === px && pegY === py ? scores : holeMap(gray, w, h, pegX, pegY);
  const expanded = extendedWindow(gray, localScores, w, h, pegX, pegY);
  if (!expanded) return null;
  const recovered = measureWindow(
    photo,
    gray,
    localScores,
    pegX,
    pegY,
    cols,
    rows,
    expanded,
  );
  return recovered === "truncated" ? null : recovered;
}

function measureWindow(
  photo: Photo,
  gray: Float32Array,
  scores: Float32Array,
  px: number,
  py: number,
  cols: number,
  rows: number,
  window: {
    cw: number;
    ch: number;
    predict: (c: number, r: number) => Point2D;
    paper?: number;
    axes?: HoleAxisRecovery;
  },
) {
  const { width: w, height: h } = photo;
  const { cw, ch, predict, paper } = window;
  const centers = Array.from({ length: cw * ch }, (_, i) =>
    predict(i % cw, Math.floor(i / cw)),
  );
  const strength = refine(centers, cw, ch, scores, w, h, px, py);

  const spread = new Float32Array(centers.length);
  const colors = sampleWalls(photo, centers, px, py, cw, spread);
  const marginColors = paper
    ? colors.filter((_, i) => i % cw < 4 || i % cw >= cw - 4)
    : [];
  const cast = [0, 1, 2].map((ch) => {
    const channel = marginColors
      .map((rgb) => rgb[ch] - (rgb[0] + rgb[1] + rgb[2]) / 3)
      .sort((a, b) => a - b);
    return channel[channel.length >> 1] ?? 0;
  });
  const inkRing = ringOffsets(px, py, w, 0.32, 24);
  const light = colors.map(([r, g, b]) => (r + g + b) / 3);
  const margin = light
    .filter(
      (_, i) =>
        i % cw < 3 || i % cw >= cw - 3 || i < 3 * cw || i >= (ch - 3) * cw,
    )
    .sort((a, b) => a - b);
  const board = paper ?? margin[Math.floor(margin.length * 0.5)];
  const rim = ringOffsets(px, py, w, 0.49, 24);
  const localSupport = new Uint8Array(cw * ch);
  const candidates = colors.map((rgb, i) => {
    const { x, y } = centers[i];
    if (x < px * 0.5 || x >= w - px * 0.5 || y < py * 0.5 || y >= h - py * 0.5)
      return 0;
    const k = Math.round(y) * w + Math.round(x);
    const drop =
      light[i] - rim.reduce((sum, d) => sum + gray[k + d], 0) / rim.length;
    const chroma = Math.max(...rgb) - Math.min(...rgb);
    if (paper) {
      let painted = 0;
      for (const offset of inkRing) {
        const j = k + offset;
        const L = gray[j];
        if (
          L < board * 0.68 ||
          Math.hypot(
            ...cast.map((bias, ch) => photo.rgba[4 * j + ch] - L - bias),
          ) > 46
        )
          painted++;
      }
      const white = light[i] > board + 18 && chroma < 26;
      let pairs = 0;
      for (let t = 0; t < rim.length / 2; t++) {
        const a = gray[k + inkRing[t]] - gray[k + rim[t]];
        const b = gray[k + inkRing[t + 12]] - gray[k + rim[t + 12]];
        if (Math.abs(a) > 9 && Math.abs(b) > 9 && a * b > 0) pairs++;
      }
      const dx = Math.max(1, Math.round(px * 0.18));
      const dy = Math.max(1, Math.round(py * 0.18));
      let peak = strength[i];
      for (let v = -dy; v <= dy && peak < 0.55; v++)
        for (let u = -dx; u <= dx; u++)
          peak = Math.max(peak, scores[k + v * w + u]);
      localSupport[i] = +(peak > 0.48 || pairs >= 3);
      if (painted >= 15 || white) return localSupport[i] ? 2 : 1;
      if (painted >= 6 || (strength[i] > 0.7 && drop > 7)) return 1;
      return 0;
    }
    const vivid = chroma > 29;
    const distinct =
      light[i] < board * 0.58 || (light[i] > board + 30 && strength[i] > 0.8);
    if (vivid || distinct || (strength[i] > 1.25 && drop > 14)) return 2;
    if (strength[i] > 0.8 || light[i] < board * 0.74) return 1;
    return 0;
  });
  const mask = candidates.map((v, i) => {
    if (v === 2) return true;
    let support = 0;
    around(i, cw, ch, (j) => {
      if (candidates[j] === 2) support++;
    });
    return v === 1 && support >= (paper && !localSupport[i] ? 6 : 5);
  });
  const seen = new Set<number>();
  let subject: number[] = [];
  const islands: number[][] = [];
  mask.forEach((value, i) => {
    if (!value || seen.has(i)) return;
    const group = [i];
    seen.add(i);
    for (const j of group)
      around(j, cw, ch, (k) => {
        if (mask[k] && !seen.has(k)) {
          seen.add(k);
          group.push(k);
        }
      });
    if (group.length > subject.length) subject = group;
    if (group.length >= 3 && group.every((i) => strength[i] > 0.85))
      islands.push(group);
  });
  if (subject.length < 24) return null;
  if (
    paper &&
    subject.filter((i) => strength[i] > 0.55).length < subject.length * 0.18
  )
    return null;
  if (
    subject.some((i) => {
      if (i % cw === 0 || i % cw === cw - 1 || i < cw || i >= cw * (ch - 1))
        return true;
      return (
        centers[i - 1].x < px / 2 ||
        centers[i + 1].x >= w - px / 2 ||
        centers[i - cw].y < py / 2 ||
        centers[i + cw].y >= h - py / 2
      );
    })
  )
    return "truncated" as const;
  // Detached ornaments on a measured lattice require confirmation. Only
  // include islands with corroborating peaks, never arbitrary border padding.
  const detached = islands.filter(
    (g) =>
      g !== subject &&
      g.every(
        (i) => i >= cw && i < cw * (ch - 1) && i % cw > 0 && i % cw < cw - 1,
      ),
  );
  if (paper) for (const group of detached) subject.push(...group);
  const xs = subject.map((i) => i % cw),
    ys = subject.map((i) => Math.floor(i / cw));
  const x0 = Math.min(...xs),
    y0 = Math.min(...ys),
    width = Math.max(...xs) - x0 + 1,
    height = Math.max(...ys) - y0 + 1;
  if (
    !validBoardSize(width, height) ||
    subject.length < width * height * 0.25 ||
    width < cols * 0.8 ||
    height < rows * 0.8
  )
    return null;
  const at = (x: number, y: number) => predict(x0 + x, y0 + y);
  const corners: QuadCorners = [
    at(-0.5, -0.5),
    at(width - 0.5, -0.5),
    at(width - 0.5, height - 0.5),
    at(-0.5, height - 0.5),
  ];
  if (!isConvexClockwiseQuad(corners)) return null;
  const ids = Array.from(
    { length: width * height },
    (_, i) => (y0 + Math.floor(i / width)) * cw + x0 + (i % width),
  );
  const active = new Set(subject);
  const outside = new Set<number>();
  const queue: number[] = [];
  function enqueue(i: number) {
    if (!outside.has(i) && !active.has(i)) {
      outside.add(i);
      queue.push(i);
    }
  }
  for (let i = 0; i < cw * ch; i++)
    if (i < cw || i >= cw * (ch - 1) || i % cw === 0 || i % cw === cw - 1)
      enqueue(i);
  for (const i of queue) around(i, cw, ch, enqueue);
  const evidence = ids.map((i) => {
    const filled = active.has(i);
    const weak = filled
      ? candidates[i] < 2 || strength[i] < 0.35
      : candidates[i] > 0;
    const enclosed = !outside.has(i) && !filled;
    const plausible =
      enclosed &&
      (paper
        ? !!localSupport[i] && candidates[i] > 0
        : strength[i] > 0.32 || candidates[i] === 2);
    return {
      wallLab: rgbToOklab(colors[i][0], colors[i][1], colors[i][2]),
      wallRgb: colors[i] as [number, number, number],
      spread: spread[i],
      center: centers[i],
      occupied: filled || plausible,
      weak: weak || plausible,
    };
  });
  const size = DEFAULT_CELL_PX,
    outW = width * size,
    outH = height * size;
  const output = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const v = (y + 0.5) / size - 0.5 + y0,
      ty = v % 1;
    for (let x = 0; x < outW; x++) {
      const u = (x + 0.5) / size - 0.5 + x0,
        tx = u % 1;
      const i = Math.floor(v) * cw + Math.floor(u);
      const a = centers[i],
        b = centers[i + 1],
        c = centers[i + cw],
        d = centers[i + cw + 1];
      const sx =
        (a.x * (1 - tx) + b.x * tx) * (1 - ty) +
        (c.x * (1 - tx) + d.x * tx) * ty;
      const sy =
        (a.y * (1 - tx) + b.y * tx) * (1 - ty) +
        (c.y * (1 - tx) + d.y * tx) * ty;
      read(photo, sx, sy, output, (y * outW + x) * 4);
    }
  }
  return {
    cols: width,
    rows: height,
    expanded: Boolean(paper),
    detachedCandidates: detached.length,
    axes: window.axes,
    corners,
    evidence,
    rgba: output,
    width: outW,
    height: outH,
  };
}

export type HoleScan = NonNullable<ReturnType<typeof detectBeadHoles>>;

function around(i: number, w: number, h: number, visit: (j: number) => void) {
  const c = i % w,
    r = Math.floor(i / w);
  for (let y = Math.max(0, r - 1); y <= Math.min(h - 1, r + 1); y++)
    for (let x = Math.max(0, c - 1); x <= Math.min(w - 1, c + 1); x++)
      visit(y * w + x);
}

function refine(
  centers: Point2D[],
  cols: number,
  rows: number,
  scores: Float32Array,
  w: number,
  h: number,
  px: number,
  py: number,
) {
  const initial = centers.map((p) => ({ ...p }));
  const strength = (x: number, y: number) =>
    x >= 0 && x < w && y >= 0 && y < h ? scores[y * w + x] : 0;
  for (const radius of [0.27, 0.14]) {
    const shift = centers.map((_, i) => {
      let best = -Infinity,
        dx = 0,
        dy = 0;
      const nearby: number[] = [];
      around(i, cols, rows, (j) => {
        const { x, y } = centers[j];
        if (x > px && x < w - px && y > py && y < h - py)
          nearby.push(Math.round(y) * w + Math.round(x));
      });
      const rx = Math.round(radius * px),
        ry = Math.round(radius * py);
      const step = Math.max(1, Math.round(rx / 4));
      for (let v = -Math.floor(ry / step) * step; v <= ry; v += step)
        for (let u = -Math.floor(rx / step) * step; u <= rx; u += step) {
          let sum = 0;
          for (const k of nearby) sum += scores[k + v * w + u] || 0;
          const s =
            sum / (nearby.length || 1) - 1.8 * ((u / px) ** 2 + (v / py) ** 2);
          if (s > best) {
            best = s;
            dx = u;
            dy = v;
          }
        }
      return { dx, dy };
    });
    centers.forEach((p, i) => {
      let dx = 0,
        dy = 0,
        n = 0;
      around(i, cols, rows, (j) => {
        dx += shift[j].dx;
        dy += shift[j].dy;
        n++;
      });
      p.x += dx / n;
      p.y += dy / n;
    });
  }
  centers.forEach((p, i) => {
    const q = initial[i];
    p.x = q.x + Math.max(-px * 0.19, Math.min(px * 0.19, p.x - q.x));
    p.y = q.y + Math.max(-py * 0.19, Math.min(py * 0.19, p.y - q.y));
  });
  return centers.map(({ x, y }) => strength(Math.round(x), Math.round(y)));
}

function read(
  photo: Photo,
  x: number,
  y: number,
  out: Uint8ClampedArray,
  k: number,
) {
  const { width: w, height: h, rgba } = photo;
  x = Math.max(0, Math.min(w - 1.001, x));
  y = Math.max(0, Math.min(h - 1.001, y));
  const i = (Math.floor(y) * w + Math.floor(x)) * 4;
  const u = x % 1,
    v = y % 1;
  for (let ch = 0; ch < 4; ch++) {
    const j = i + ch;
    out[k + ch] =
      (1 - v) * ((1 - u) * rgba[j] + u * rgba[j + 4]) +
      v * ((1 - u) * rgba[j + w * 4] + u * rgba[j + w * 4 + 4]);
  }
}

function sampleWalls(
  photo: Photo,
  centers: Point2D[],
  px: number,
  py: number,
  adaptiveCols: number,
  spread: Float32Array,
) {
  const offsets = WALL_SAMPLE_PITCH_RINGS.flatMap((r) =>
    Array.from({ length: 24 }, (_, i) => {
      const t = (i * Math.PI) / 12;
      return [Math.cos(t) * px * r, Math.sin(t) * py * r];
    }),
  );
  const samples = new Uint8ClampedArray(72 * 4),
    values = new Uint8Array(72);
  return centers.map(({ x, y }, index) => {
    // Use the local tangent frame, including shear, with bounded one-sided
    // differences at the edges. Bad neighbours cannot drag the ring off a bead.
    const col = index % adaptiveCols;
    const left = centers[index - Number(col > 0)];
    const right = centers[index + Number(col + 1 < adaptiveCols)];
    const up = centers[index - (index >= adaptiveCols ? adaptiveCols : 0)];
    const down =
      centers[
        index + (index + adaptiveCols < centers.length ? adaptiveCols : 0)
      ];
    const bounded = (v: number, base: number) =>
      Math.abs(v - base) <= 0.18 ? v : base;
    const dx =
      px * (left === centers[index] || right === centers[index] ? 1 : 2);
    const dy = py * (up === centers[index] || down === centers[index] ? 1 : 2);
    const xx = bounded((right.x - left.x) / dx, 1);
    const xy = bounded((right.y - left.y) / dx, 0);
    const yx = bounded((down.x - up.x) / dy, 0);
    const yy = bounded((down.y - up.y) / dy, 1);
    offsets.forEach(([u, v], i) =>
      read(photo, x + u * xx + v * yx, y + u * xy + v * yy, samples, i * 4),
    );
    return [0, 1, 2].map((ch) => {
      for (let i = 0; i < 72; i++) values[i] = samples[4 * i + ch];
      values.sort();
      spread[index] += (values[54] - values[17]) / (3 * 255);
      return Math.round((values[35] + values[36]) / 2);
    });
  });
}
