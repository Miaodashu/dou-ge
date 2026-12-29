import {
  CORE_PALETTE_COUNT,
  rgbToOklab,
  paletteCodes,
  paletteOklab,
} from "./color";
import type {
  CellFeature,
  BoardScanKind,
  BoardScanOptions,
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
  preserveWallChroma = false,
): { id: number; distance: number } {
  let best = -1,
    bestDist = Infinity,
    bestRaw = Infinity;
  const srcChroma = Math.hypot(lab[1], lab[2]);
  const metric = (p: readonly number[]) => {
    const dl = lab[0] - p[0];
    const da = lab[1] - p[1];
    const db = lab[2] - p[2];
    if (preserveWallChroma && srcChroma > 0.035 && srcChroma <= 0.08) {
      return Math.sqrt(dl * dl * 0.36 + da * da + db * db);
    }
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
    for (let id = 0; id < CORE_PALETTE_COUNT; id++) {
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

// Valley-aware piecewise-linear black-point & white-point levels normalization.
// Compensates plastic diffuse veiling glare on real photographed black beads
// (which lifts H7 from L=0.067 to ~0.20 and traps it in H16/H6) while keeping
// pastel-only or H6-only synthetic boards untouched via strict chroma + P10 gates.
export function normalizeDynamicLevels(
  flat: Float64Array,
  occupied: Uint8Array,
  features: readonly CellFeature[],
  chromaScale: Float64Array,
): { leveledL: Float64Array; darkChromaBoost: Float64Array } {
  const n = flat.length;
  const leveledL = new Float64Array(flat);
  const darkChromaBoost = new Float64Array(n).fill(1);

  const darkNeutralL: number[] = [];
  const brightLowChromaL: number[] = [];
  let totalCleanOcc = 0;

  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const f = features[i];
    if (f.wallVar > 0.018) continue;
    totalCleanOcc++;
    const L = flat[i];
    const ca = f.wallLab[1] * chromaScale[i];
    const cb = f.wallLab[2] * chromaScale[i];
    const C = Math.hypot(ca, cb);
    if (C <= 0.05 && L >= 0.05 && L <= 0.42) darkNeutralL.push(L);
    if (Math.abs(ca) <= 0.022 && C <= 0.055 && L >= 0.85) {
      brightLowChromaL.push(L);
    }
  }
  if (!totalCleanOcc) return { leveledL, darkChromaBoost };

  darkNeutralL.sort((a, b) => a - b);
  brightLowChromaL.sort((a, b) => a - b);

  const minDarkCount = Math.max(2, Math.floor(totalCleanOcc * 0.004));
  let lBlack: number | null = null;
  let lKneeSrc = 0.46;
  let lKneeDst = 0.46;

  if (darkNeutralL.length >= minDarkCount) {
    const numBins = 37; // [0.05 .. 0.42] in 0.01 steps
    const hist = new Float64Array(numBins);
    for (const v of darkNeutralL) {
      const b = Math.max(0, Math.min(numBins - 1, Math.floor((v - 0.05) / 0.01)));
      hist[b]++;
    }
    const sh = new Float64Array(numBins);
    for (let b = 0; b < numBins; b++) {
      sh[b] =
        0.25 * hist[Math.max(0, b - 1)] +
        0.5 * hist[b] +
        0.25 * hist[Math.min(numBins - 1, b + 1)];
    }
    let p1Bin = 0;
    for (let b = 1; b <= 21; b++) {
      if (sh[b] > sh[p1Bin]) p1Bin = b;
    }
    const p1L = 0.05 + (p1Bin + 0.5) * 0.01;
    const p10 = darkNeutralL[Math.floor(darkNeutralL.length * 0.1)];

    if (p10 <= 0.265 && p1L > 0.11 && p1L <= 0.275) {
      let vBin = p1Bin;
      let minVal = sh[p1Bin];
      let p2Bin = -1;
      for (let b = p1Bin + 2; b <= 35; b++) {
        if (sh[b] < minVal) {
          minVal = sh[b];
          vBin = b;
        }
        if (
          b >= vBin + 1 &&
          sh[b] > 0.5 &&
          sh[b] >= minVal * 1.15 &&
          sh[b] >= sh[p1Bin] * 0.2
        ) {
          if (p2Bin < 0 || sh[b] > sh[p2Bin]) p2Bin = b;
        }
      }
      if (p2Bin >= 0) {
        // Bimodal dark neutral populations (e.g. H7 black + H6 dark grey)
        lBlack = p1L;
        lKneeSrc = Math.min(0.44, 0.05 + (p2Bin + 0.5) * 0.01);
        lKneeDst = 0.293;
      } else {
        // Unimodal black population (H7 only): follow continuous outline-blur
        // skirt above p1Bin without expanding across an empty gap into H6 grey.
        let skirtBin = p1Bin;
        const skirtFloor = Math.max(1.2, sh[p1Bin] * 0.12);
        for (let b = p1Bin + 1; b <= 28; b++) {
          if (sh[b] >= skirtFloor) skirtBin = b;
          else break;
        }
        const skirtEndL = 0.05 + (skirtBin + 1) * 0.01;
        lBlack = Math.min(0.335, Math.max(p1L + 0.03, skirtEndL));
        lKneeSrc = 0.46;
        lKneeDst = 0.46;
      }
    }
  }

  const minWhiteCount = Math.max(2, Math.floor(totalCleanOcc * 0.004));
  let lWhite: number | null = null;
  if (brightLowChromaL.length >= minWhiteCount) {
    const p75 = brightLowChromaL[Math.floor(brightLowChromaL.length * 0.75)];
    if (p75 >= 0.85 && p75 < 0.975) lWhite = p75;
  }

  if (lBlack === null && lWhite === null) {
    return { leveledL, darkChromaBoost };
  }

  const targetBlack = 0.095;
  const targetWhite = 0.98;
  const lShoulderSrc = 0.8;
  const lShoulderDst = 0.8;

  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const L = flat[i];
    let outL = L;
    if (lBlack !== null && L < lKneeSrc) {
      if (L <= lBlack) {
        outL = (L / Math.max(1e-4, lBlack)) * targetBlack;
      } else {
        const t = (L - lBlack) / Math.max(1e-4, lKneeSrc - lBlack);
        outL = targetBlack + t * (lKneeDst - targetBlack);
      }
      const rawC = Math.hypot(features[i].wallLab[1], features[i].wallLab[2]);
      if (rawC < 0.055 && outL < 0.185) {
        darkChromaBoost[i] = 0.22;
      } else if (rawC >= 0.065) {
        darkChromaBoost[i] = 1.15;
      }
    } else if (lWhite !== null && L > lShoulderSrc) {
      if (L >= lWhite) {
        outL =
          targetWhite +
          ((L - lWhite) / Math.max(1e-4, 1 - lWhite)) * (1 - targetWhite);
      } else {
        const t = (L - lShoulderSrc) / Math.max(1e-4, lWhite - lShoulderSrc);
        outL = lShoulderDst + t * (targetWhite - lShoulderDst);
      }
    } else if (lBlack !== null && L >= lKneeSrc && L <= lShoulderSrc) {
      const t = (L - lKneeSrc) / Math.max(1e-4, lShoulderSrc - lKneeSrc);
      outL = lKneeDst + t * (lShoulderDst - lKneeDst);
    }
    leveledL[i] = Math.min(1, Math.max(0, outL));
  }

  return { leveledL, darkChromaBoost };
}

// Gated chromaticity white balance: never assumes `rawBoardRef` (which may be a
// yellow pegboard, human skin, or wooden wall/table) is a neutral white target.
export function estimateNeutralWhiteBalance(
  flat: Float64Array,
  leveledL: Float64Array,
  occupied: Uint8Array,
  features: readonly CellFeature[],
  chromaScale: Float64Array,
  options: BoardScanOptions,
): { lOffset: number; aOffset: number; bOffset: number } {
  let lOffset = 0;
  let aOffset = 0;
  let bOffset = 0;
  if (options.autoWhiteBalance === false) {
    return { lOffset, aOffset, bOffset };
  }

  const n = flat.length;
  const medianOf = (values: number[]) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  if (options.dominantColors?.length) {
    const entries = options.dominantColors
      .map((prior) => ({ prior, target: priorTargetLab(prior) }))
      .filter(
        (
          e,
        ): e is {
          prior: DominantColorPrior;
          target: [number, number, number];
        } => !!e.target,
      );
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
            leveledL[i],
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
          if (labDist([leveledL[i], ca, cb], target) <= band) {
            matchL.push(leveledL[i]);
            matchA.push(ca);
            matchB.push(cb);
          }
        }
        const medL = matchL.length ? medianOf(matchL) : leveledL[bestI];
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

    const clampPriorOffset = (v: number) => Math.max(-0.05, Math.min(0.05, v));
    const castA = clampPriorOffset(-(options.lightingCast?.aOffset ?? 0));
    const castB = clampPriorOffset(-(options.lightingCast?.bOffset ?? 0));
    const hasCast = Math.abs(castA) > 1e-4 || Math.abs(castB) > 1e-4;
    const chosenA = midEstA.length >= 2 ? midEstA : estA;
    const chosenB = midEstB.length >= 2 ? midEstB : estB;
    if (chosenA.length) {
      aOffset = clampPriorOffset(medianOf(chosenA));
      bOffset = clampPriorOffset(medianOf(chosenB));
      if (hasCast) {
        aOffset = clampPriorOffset(aOffset * 0.75 + castA * 0.25);
        bOffset = clampPriorOffset(bOffset * 0.75 + castB * 0.25);
      }
      if (neutralL.length) {
        lOffset = Math.max(-0.08, Math.min(0.08, medianOf(neutralL)));
      }
    } else if (hasCast) {
      aOffset = castA;
      bOffset = castB;
    }
    return { lOffset, aOffset, bOffset };
  }

  if (options.autoWhiteBalance === true) {
    // Offline consensus neutral gate: require BOTH bright near-neutral and
    // dark/mid near-neutral bead populations to agree in chromaticity sign.
    const hiA: number[] = [];
    const hiB: number[] = [];
    const loA: number[] = [];
    const loB: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!occupied[i] || features[i].wallVar > 0.012) continue;
      const ca = features[i].wallLab[1] * chromaScale[i];
      const cb = features[i].wallLab[2] * chromaScale[i];
      const c = Math.hypot(ca, cb);
      if (flat[i] >= 0.88 && c <= 0.025) {
        hiA.push(ca);
        hiB.push(cb);
      } else if (flat[i] <= 0.35 && c <= 0.028) {
        loA.push(ca);
        loB.push(cb);
      }
    }
    const clampNeutral = (v: number) => Math.max(-0.018, Math.min(0.018, v));
    if (hiA.length >= 6 && loA.length >= 6) {
      const maHi = medianOf(hiA);
      const mbHi = medianOf(hiB);
      const maLo = medianOf(loA);
      const mbLo = medianOf(loB);
      if (maHi * maLo > 0) aOffset = clampNeutral(-0.5 * (maHi + maLo));
      if (mbHi * mbLo > 0) bOffset = clampNeutral(-0.5 * (mbHi + mbLo));
    }
  }

  return { lOffset, aOffset, bOffset };
}
