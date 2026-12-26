import { rgbToOklab, paletteCodes, paletteOklab } from "./color";
import type {
  CellFeature,
  BoardScanKind,
  DominantColorPrior,
} from "./board-scan-types";

// ---------------------------------------------------------------------------
// Step 4 + 5: occupancy, shading, calibration, palette mapping
// ---------------------------------------------------------------------------

export const labDist = (a: readonly number[], b: readonly number[]) => {
  const dl = a[0] - b[0],
    da = a[1] - b[1],
    db = a[2] - b[2];
  return Math.sqrt(dl * dl + da * da + db * db);
};

export function priorTargetLab(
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

export function priorPaletteIds(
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
export function solve3(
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

export function estimateBoardRef(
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
export function buildGainField(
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
export function nearestPalette(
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
