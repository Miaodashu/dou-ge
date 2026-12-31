import {
  ciede2000Lab,
  paletteCalibrated,
  paletteCieLab,
  paletteHex,
  paletteOklab,
  rgbToCieLab,
  oklabDistSq,
} from "./color";
import {
  oklabToSrgbTuple,
  type Lab,
  type clusterWalls,
} from "./board-scan-wall-colors";
import type { AnchorCalibration, CellFeature } from "./board-scan-types";

export type ScanAppearance = {
  version: 1;
  // IDs below index display groups, not the purchasing catalog.
  groups: number[];
  swatches: string[];
};

const median = (a: number[]) =>
  a.slice().sort((x, y) => x - y)[a.length >> 1] ?? 0;
const center = (cells: number[], labs: readonly Lab[]): Lab =>
  [0, 1, 2].map((k) => median(cells.map((i) => labs[i][k]))) as Lab;
const asHex = (lab: Lab) =>
  "#" +
  oklabToSrgbTuple(lab)
    .map((c) => c.toString(16).padStart(2, "0"))
    .join("");
const cie = (v: Lab) => rgbToCieLab(...oklabToSrgbTuple(v));
const clamp = (v: number, limit: number) =>
  Math.max(-limit, Math.min(limit, v));

// Parametric CIEDE2000 with configurable lightness parametric factor kL.
function ciede2000WithKL(
  lab1: readonly number[],
  lab2: readonly number[],
  kL: number,
): number {
  const [L1, a1, b1] = lab1,
    [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1),
    C2 = Math.hypot(a2, b2);
  const meanC = (C1 + C2) * 0.5;
  const c7 = meanC ** 7;
  const G = 0.5 * (1 - Math.sqrt(c7 / (c7 + 6103515625)));
  const a1p = a1 * (1 + G),
    a2p = a2 * (1 + G);
  const C1p = Math.hypot(a1p, b1),
    C2p = Math.hypot(a2p, b2);
  const rad2deg = 180 / Math.PI,
    deg2rad = Math.PI / 180;
  const hue = (ap: number, b: number) => {
    if (ap === 0 && b === 0) return 0;
    const h = Math.atan2(b, ap) * rad2deg;
    return h < 0 ? h + 360 : h;
  };
  const h1p = hue(a1p, b1),
    h2p = hue(a2p, b2);
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    const diff = h2p - h1p;
    dhp = Math.abs(diff) <= 180 ? diff : diff > 180 ? diff - 360 : diff + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp * 0.5 * deg2rad);
  const meanLp = (L1 + L2) * 0.5;
  const meanCp = (C1p + C2p) * 0.5;
  let meanHp = h1p + h2p;
  if (C1p * C2p !== 0) {
    meanHp =
      Math.abs(h1p - h2p) <= 180
        ? (h1p + h2p) * 0.5
        : h1p + h2p < 360
          ? (h1p + h2p + 360) * 0.5
          : (h1p + h2p - 360) * 0.5;
  }
  const T =
    1 -
    0.17 * Math.cos((meanHp - 30) * deg2rad) +
    0.24 * Math.cos(2 * meanHp * deg2rad) +
    0.32 * Math.cos((3 * meanHp + 6) * deg2rad) -
    0.2 * Math.cos((4 * meanHp - 63) * deg2rad);
  const dTheta = 30 * Math.exp(-(((meanHp - 275) / 25) ** 2));
  const cp7 = meanCp ** 7;
  const RC = 2 * Math.sqrt(cp7 / (cp7 + 6103515625));
  const l50Sq = (meanLp - 50) ** 2;
  const SL = 1 + (0.015 * l50Sq) / Math.sqrt(20 + l50Sq);
  const SC = 1 + 0.045 * meanCp;
  const SH = 1 + 0.015 * meanCp * T;
  const RT = -Math.sin(2 * dTheta * deg2rad) * RC;
  const kl = dLp / (kL * SL),
    kc = dCp / SC,
    kh = dHp / SH;
  return Math.sqrt(Math.max(0, kl * kl + kc * kc + kh * kh + RT * kc * kh));
}

/** Residual colour field. Only pool repeatable, flat samples and reliable
 * background. Each bin needs independent support away from the local tile. */
export function correctLocalCast(
  labs: Lab[],
  features: readonly CellFeature[],
  occupied: Uint8Array,
  mask: Uint8Array,
  w: number,
  h: number,
) {
  const step = Math.max(6, Math.round(Math.sqrt(labs.length) / 6));
  const stride = Math.ceil(w / step) + 1;
  const tiles = Array.from(
    { length: stride * (Math.ceil(h / step) + 1) },
    () => [] as Lab[],
  );
  const buckets = new Map<number, number[]>();
  const tile = (i: number) =>
    Math.floor((i % w) / step) + stride * Math.floor(i / w / step);
  labs.forEach(([l, a, b], i) => {
    if (
      mask[i] ||
      features[i].holeEvidence?.weak ||
      (features[i].ringSpread ?? 0) > 0.085 ||
      l < 0.14 ||
      l > 0.992
    )
      return;
    if (
      occupied[i] &&
      (i % w === 0 ||
        i % w === w - 1 ||
        [-w, w, -1, 1].some(
          (d) =>
            !occupied[i + d] || oklabDistSq(labs[i + d], labs[i]) > 0.06 ** 2,
        ))
    )
      return;
    const key = occupied[i]
      ? 10000 * Math.round(l * 9) +
        100 * Math.round(a * 24) +
        Math.round(b * 24)
      : -1;
    const list = buckets.get(key) ?? [];
    list.push(i);
    buckets.set(key, list);
  });
  for (const cells of buckets.values()) {
    if (cells.length < 16 || new Set(cells.map(tile)).size < 3) continue;
    const m = center(cells, labs);
    for (const i of cells) {
      if (oklabDistSq(labs[i], m) > 0.06 ** 2) continue;
      tiles[tile(i)].push(m.map((v, k) => v - labs[i][k]) as Lab);
    }
  }
  const shifts = tiles.map((t) =>
    [0, 1, 2].map(
      (k) =>
        clamp(median(t.map((v) => v[k])), k ? 0.009 : 0.032) *
        Math.min(0.8, t.length / 24),
    ),
  );
  labs.forEach((lab, i) => {
    const x = Math.max(0, ((i % w) + 0.5) / step - 0.5),
      y = Math.max(0, (Math.floor(i / w) + 0.5) / step - 0.5);
    const a = Math.floor(x) + stride * Math.floor(y),
      u = x % 1,
      v = y % 1;
    for (let k = 0; k < 3; k++)
      lab[k] +=
        (1 - v) * ((1 - u) * shifts[a][k] + u * shifts[a + 1][k]) +
        v * ((1 - u) * shifts[a + stride][k] + u * shifts[a + stride + 1][k]);
  });
}

// Small boards and flat, ironed pieces may lack round-hole clusters.
// Use the robust calibrated samples behind each ID, never invented colours.
export function sampledAppearance(
  grid: number[],
  labs: Lab[],
  excluded: Set<number>,
): ScanAppearance {
  const groups = Array<number>(grid.length).fill(-1),
    swatches: string[] = [];
  const buckets = new Map<number, number[]>();
  grid.forEach((id, i) => {
    if (id < 0 || excluded.has(i)) return;
    const bucket = buckets.get(id) ?? [];
    bucket.push(i);
    buckets.set(id, bucket);
  });
  for (const members of buckets.values()) {
    const g = swatches.push(asHex(center(members, labs))) - 1;
    for (const i of members) groups[i] = g;
  }
  return { version: 1, groups, swatches };
}

type Fine = ReturnType<typeof clusterWalls>;
type Group = {
  source: number[];
  cells: number[];
  lab: Lab;
  rawLab: Lab;
  accent: boolean;
  line: boolean;
};
type CachedPartGeometry = {
  fine: number;
  cells: number[];
  trusted: number;
  lab: Lab;
  rawLab: Lab;
  weight: number;
  boundaries: number[];
  boundaryPartIndices: number[];
  baseDist: Float64Array;
  obsDist: Float64Array;
  strata: { mass: number; cost: Float64Array }[];
  fullRow: Float64Array;
  bigBoundaryIdx: Int32Array;
};
type CachedFinishGeometry = {
  veil: Uint8Array;
  labs: Lab[];
  rawCieLabs: (readonly [number, number, number])[];
  baseGroups: number[];
  baseSwatches: string[];
  parts: CachedPartGeometry[];
  adjBoundaryIdx: number[][];
  partCellCounts: Int32Array;
  partRawL: Float64Array;
  weights: Float64Array;
  floor: number;
};
const paletteL = Float64Array.from(paletteOklab, (p) => p[0]);
const costs = new WeakMap<Fine, Map<string, Float64Array>>();
const geometryCache = new WeakMap<Fine, CachedFinishGeometry>();

export type MaterialAudit = {
  pool: number[];
  steps: { add: number; drop?: number; gain: number }[];
  stopCost: number;
  groups: {
    fine: number;
    count: number;
    trusted: number;
    id: number;
    nearest: number;
    distance: number;
    cost: number;
    weight: number;
    edges: number[];
  }[];
  reasons: Record<number, string[]>;
};

// A measured group can share a purchasing ID without losing its own display colour.
export function finishMeasured(
  fine: Fine,
  rawLabs: Lab[],
  features: readonly CellFeature[],
  occupied: Uint8Array,
  manualMask: Uint8Array,
  w: number,
  pool: number[],
  anchors: AnchorCalibration[],
  limit: number | undefined,
  repair: boolean,
) {
  const n = rawLabs.length,
    h = n / w;
  const groups = Array.from(
    { length: fine.centers.length },
    () => [] as number[],
  );
  const locked = new Map(anchors.map((a) => [a.cellIndex, a.paletteId]));
  const suspect = new Set<number>();
  const mask = manualMask.slice();
  const at = (i: number, dx: number, dy: number) => {
    const x = (i % w) + dx,
      y = Math.floor(i / w) + dy;
    return x < 0 || x >= w || y < 0 || y >= h ? -1 : y * w + x;
  };
  const axes = [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  const dirs = axes.flatMap(([x, y]) => [
    [x, y],
    [-x, -y],
  ]);

  const cache = costs.get(fine) ?? new Map<string, Float64Array>();
  costs.set(fine, cache);

  // M3: Hue-primary lightness tolerance for uncalibrated community R-series
  // solids (calibrated === false) when hue angle & chroma agree tightly.
  const isHueMatchedUncal = (lab: Lab, id: number): boolean => {
    if (paletteCalibrated[id]) return false;
    const pOk = paletteOklab[id];
    const srcC = Math.hypot(lab[1], lab[2]),
      pC = Math.hypot(pOk[1], pOk[2]);
    if (
      lab[0] >= 0.55 &&
      lab[0] <= 0.78 &&
      pOk[0] <= 0.75 &&
      srcC >= 0.038 &&
      pC >= 0.038
    ) {
      const cosHue = (lab[1] * pOk[1] + lab[2] * pOk[2]) / (srcC * pC);
      const chromaErr = Math.hypot(lab[1] - pOk[1], lab[2] - pOk[2]);
      return (
        cosHue >= 0.972 &&
        chromaErr <= 0.017 &&
        Math.abs(lab[0] - pOk[0]) <= 0.175
      );
    }
    if (
      lab[0] >= 0.44 &&
      lab[0] <= 0.56 &&
      srcC <= 0.028 &&
      pC <= 0.015 &&
      lab[2] > 0.006 &&
      pOk[2] > 0.005
    ) {
      return Math.abs(lab[0] - pOk[0]) <= 0.085;
    }
    return false;
  };

  const distancesFor = (lab: Lab) => {
    const key = `${lab[0].toFixed(4)},${lab[1].toFixed(4)},${lab[2].toFixed(4)}`;
    let distances = cache.get(key);
    if (!distances) {
      const c = cie(lab);
      distances = Float64Array.from(paletteCieLab, (p, id) => {
        const std = ciede2000Lab(c, p);
        if (isHueMatchedUncal(lab, id))
          return Math.min(std, ciede2000WithKL(c, p, 3.8));
        return std;
      });
      if (cache.size > 512) cache.clear();
      cache.set(key, distances);
    }
    return distances;
  };
  const rank = (lab: Lab) => {
    const distances = distancesFor(lab);
    let best = -1,
      min = Infinity;
    for (const id of pool)
      if (distances[id] < min) {
        min = distances[id];
        best = id;
      }
    return best;
  };

  const cacheableGeometry =
    !anchors.length && !manualMask.some(Boolean) && repair;
  let cachedGeo = cacheableGeometry ? geometryCache.get(fine) : undefined;
  if (!cachedGeo) {
    // Detect suspect samples even when filling is disabled. A bright clean
    // highlight by itself is never sufficient evidence for a write.
    const veil = new Uint8Array(n);
    {
      const bright = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (
          !occupied[i] ||
          locked.has(i) ||
          (features[i].ringSpread ?? 0) < 0.085
        )
          continue;
        const [l, a, b] = rawLabs[i];
        let votes = 0;
        for (const [dx, dy] of dirs) {
          const j = at(i, dx, dy);
          if (
            occupied[j] &&
            l - rawLabs[j][0] > 0.065 &&
            (Math.hypot(a, b) < 0.78 * Math.hypot(rawLabs[j][1], rawLabs[j][2]) ||
              (Math.hypot(a, b) < 0.02 &&
                l - rawLabs[j][0] > 0.12 &&
                (features[i].ringSpread ?? 0) >= 0.16))
          )
            votes++;
        }
        if (votes >= 2 && (l < 0.97 || (features[i].ringSpread ?? 0) >= 0.16))
          bright[i] = 1;
      }
      bright.forEach((v, i) => {
        if (
          v &&
          (dirs.some(([x, y]) => bright[at(i, x, y)]) ||
            (features[i].ringSpread ?? 0) > 0.18)
        ) {
          veil[i] = 1;
        }
      });
    }

    const stepMask = manualMask.slice();
    if (repair) {
      for (let i = 0; i < n; i++) if (veil[i]) stepMask[i] = 1;
    }

    // M1: Subsurface chroma de-bleeding & 3D hole-shadow lightness recovery on
    // clean high-L low-chroma pale bands touching darker chromatic neighbours.
    const labs = rawLabs.map((l) => [l[0], l[1], l[2]] as Lab);
    if (!anchors.length) {
      let darkCount = 0;
      const hiA: number[] = [],
        hiB: number[] = [];
      for (let i = 0; i < n; i++) {
        if (!occupied[i] || stepMask[i] || veil[i]) continue;
        if (rawLabs[i][0] < 0.45) darkCount++;
        const [L, a, b] = rawLabs[i];
        if (
          L >= 0.925 &&
          Math.hypot(a, b) <= 0.036 &&
          !features[i].holeEvidence?.weak &&
          (features[i].ringSpread ?? 0) < 0.1
        ) {
          hiA.push(a);
          hiB.push(b);
        }
      }
      const whiteCastA = hiA.length >= 12 ? clamp(median(hiA), 0.024) : 0;
      const whiteCastB = hiB.length >= 12 ? clamp(median(hiB), 0.02) : 0;
      if (darkCount >= 8) {
        for (let i = 0; i < n; i++) {
          if (
            !occupied[i] ||
            stepMask[i] ||
            veil[i] ||
            (features[i].ringSpread ?? 0) >= 0.11
          )
            continue;
          const [L, a, b] = rawLabs[i];
          const C = Math.hypot(a, b);
          if (L < 0.875 || C > 0.046) continue;
          let sumA = 0,
            sumB = 0,
            cnt = 0;
          for (let r = -2; r <= 2; r++) {
            for (let c = -2; c <= 2; c++) {
              if (!r && !c) continue;
              const j = at(i, c, r);
              if (j < 0 || !occupied[j]) continue;
              const [nL, na, nb] = rawLabs[j];
              const nC = Math.hypot(na, nb);
              if (L - nL >= 0.07 && nC > 0.025) {
                const wgt = 1 / Math.hypot(r, c);
                sumA += na * wgt;
                sumB += nb * wgt;
                cnt += wgt;
              }
            }
          }
          if (L >= 0.925 && C <= 0.036 && cnt > 0 && C > 1e-4) {
            const avgA = sumA / cnt,
              avgB = sumB / cnt;
            const dot = (a * avgA + b * avgB) / C;
            if (dot > 0) {
              const remove = Math.min(C * 0.88, 0.8 * dot);
              labs[i][1] = a - remove * (a / C);
              labs[i][2] = b - remove * (b / C);
            }
            labs[i][0] = Math.min(0.99, L + 0.048 * ((0.995 - L) / 0.07));
          } else if (
            L >= 0.875 &&
            L < 0.925 &&
            b >= -0.002 &&
            (cnt > 0 || hiA.length >= 12)
          ) {
            const avgA = cnt > 0 ? sumA / cnt : 0;
            const avgB = cnt > 0 ? sumB / cnt : 0;
            labs[i][1] = a - clamp(0.45 * whiteCastA + 0.2 * avgA, 0.022);
            labs[i][2] = b - clamp(1.25 * whiteCastB + 0.35 * avgB, 0.022);
            labs[i][0] = Math.min(0.985, L + 0.072);
          }
        }
      }
    }

    fine.groupOfCell.forEach((g, i) => {
      if (g >= 0 && !stepMask[i] && !locked.has(i)) groups[g].push(i);
    });
    const baseGroups = Array<number>(n).fill(-1);
    const baseSwatches: string[] = [];
    const noise: number[] = [];
    const rawParts: Group[] = [];
    groups.forEach((cells, g) => {
      if (!cells.length) return;
      const clean = cells.filter(
        (i) =>
          !features[i].holeEvidence?.weak &&
          (features[i].ringSpread ?? 0) < 0.18,
      );
      const dispLab = center(clean.length ? clean : cells, rawLabs);
      const lab = center(clean.length ? clean : cells, labs);
      const residual = median(
        cells.map((i) => Math.sqrt(oklabDistSq(rawLabs[i], dispLab))),
      );
      noise.push(residual);
      const accent =
        cells.length < Math.sqrt(n) &&
        cells.some(
          (i) =>
            dirs.filter(([x, y]) => {
              const j = at(i, x, y);
              return (
                occupied[j] && oklabDistSq(rawLabs[j], dispLab) > 0.1 ** 2
              );
            }).length >= 5,
        );
      const swatch = baseSwatches.push(asHex(dispLab)) - 1;
      for (const i of cells) baseGroups[i] = swatch;
      const line = cells.some((i) =>
        axes.some(([dx, dy]) => {
          const a = at(i, dx, dy),
            b = at(i, -dx, -dy);
          if (
            fine.groupOfCell[a] !== fine.groupOfCell[i] ||
            fine.groupOfCell[b] !== fine.groupOfCell[i]
          )
            return false;
          const c = at(i, -dy, dx),
            d = at(i, dy, -dx);
          return (
            occupied[c] &&
            occupied[d] &&
            oklabDistSq(rawLabs[c], dispLab) > 0.05 ** 2 &&
            oklabDistSq(rawLabs[d], dispLab) > 0.05 ** 2
          );
        }),
      );
      rawParts.push({
        source: [g],
        cells: cells.slice(),
        lab,
        rawLab: dispLab,
        accent,
        line,
      });
    });

    const count = groups.length;
    const edges = new Uint16Array(count * count);
    const abrupt = new Uint16Array(count * count);
    fine.groupOfCell.forEach((g, i) => {
      if (g < 0 || stepMask[i] || locked.has(i)) return;
      for (const j of [at(i, 1, 0), at(i, 0, 1)]) {
        const other = fine.groupOfCell[j];
        if (j < 0 || other < 0 || other === g || stepMask[j] || locked.has(j))
          continue;
        const k = Math.min(g, other) * count + Math.max(g, other);
        edges[k]++;
        const contrast = oklabDistSq(rawLabs[i], rawLabs[j]);
        if (
          contrast > 0.038 ** 2 ||
          Math.hypot(
            rawLabs[i][1] - rawLabs[j][1],
            rawLabs[i][2] - rawLabs[j][2],
          ) > 0.021
        )
          abrupt[k]++;
      }
    });
    const edgeStats = (x: Group, y: Group) => {
      let contacts = 0,
        steps = 0;
      for (const a of x.source)
        for (const b of y.source) {
          const key = Math.min(a, b) * count + Math.max(a, b);
          contacts += edges[key];
          steps += abrupt[key];
        }
      return { contacts, steps };
    };
    const boundary = (x: Group, y: Group) => {
      const { contacts, steps } = edgeStats(x, y);
      return contacts >= 3 && steps >= Math.max(2, 0.58 * contacts);
    };

    // M2: Equal-hue proportional cross-shade pre-cohesion
    for (;;) {
      let bestD = Infinity,
        bi = -1,
        bj = -1;
      for (let i = 0; i < rawParts.length; i++) {
        for (let j = i + 1; j < rawParts.length; j++) {
          const x = rawParts[i],
            y = rawParts[j];
          if (x.accent || y.accent) continue;
          const { contacts, steps } = edgeStats(x, y);
          if (contacts < 2 || steps >= Math.max(2, 0.5 * contacts)) continue;
          const maxL = Math.max(x.rawLab[0], y.rawLab[0]);
          const minL = Math.min(x.rawLab[0], y.rawLab[0]);
          if (maxL > 0.79 && minL < 0.925) continue;
          const dl = Math.abs(x.rawLab[0] - y.rawLab[0]);
          if (dl > 0.085) continue;
          const c1 = Math.hypot(x.rawLab[1], x.rawLab[2]),
            c2 = Math.hypot(y.rawLab[1], y.rawLab[2]);
          const dc = Math.hypot(
            x.rawLab[1] - y.rawLab[1],
            x.rawLab[2] - y.rawLab[2],
          );
          const d = Math.sqrt(oklabDistSq(x.rawLab, y.rawLab));
          let sameHueShade = false;
          if (Math.max(c1, c2) < 0.034) {
            sameHueShade = dc < 0.017 && d < 0.072;
          } else if (Math.min(c1, c2) >= 0.048) {
            const dot =
              (x.rawLab[1] * y.rawLab[1] + x.rawLab[2] * y.rawLab[2]) /
              (c1 * c2);
            const hueChord =
              Math.sqrt(Math.max(0, 2 * (1 - Math.min(1, dot)))) *
              Math.sqrt(c1 * c2);
            const relDiff = Math.abs(
              c1 / Math.max(0.25, x.rawLab[0]) -
                c2 / Math.max(0.25, y.rawLab[0]),
            );
            sameHueShade = hueChord < 0.014 && relDiff < 0.042 && d < 0.085;
          }
          if (sameHueShade && d < bestD) {
            bestD = d;
            bi = i;
            bj = j;
          }
        }
      }
      if (bi < 0) break;
      const a = rawParts[bi],
        b = rawParts[bj];
      const bright = a.rawLab[0] >= b.rawLab[0] ? a : b;
      const dim = bright === a ? b : a;
      const isNeutralMid =
        Math.max(
          Math.hypot(a.rawLab[1], a.rawLab[2]),
          Math.hypot(b.rawLab[1], b.rawLab[2]),
        ) < 0.034 && bright.rawLab[0] < 0.65;
      const wB = bright.cells.length * (isNeutralMid ? 0.65 : 1.35);
      const wD = dim.cells.length * (isNeutralMid ? 1.35 : 0.65);
      a.lab = [0, 1, 2].map(
        (k) => (bright.lab[k] * wB + dim.lab[k] * wD) / (wB + wD),
      ) as Lab;
      const m = a.cells.length,
        k = b.cells.length;
      a.rawLab = [0, 1, 2].map(
        (t) => (a.rawLab[t] * m + b.rawLab[t] * k) / (m + k),
      ) as Lab;
      a.cells.push(...b.cells);
      a.source.push(...b.source);
      a.line ||= b.line;
      rawParts.splice(bj, 1);
    }

    const adjBoundaryIdx: number[][] = Array.from(
      { length: rawParts.length },
      () => [],
    );
    const builtParts: CachedPartGeometry[] = rawParts.map((p, index) => {
      const clean = p.cells.filter(
        (i) =>
          !features[i].holeEvidence?.weak &&
          (features[i].ringSpread ?? 0) < 0.16,
      );
      const reliable = clean.length ? clean : p.cells;
      const weight =
        Math.max(
          p.accent || p.line ? Math.sqrt(n) * 0.3 : 1,
          Math.sqrt(reliable.length * p.cells.length),
        ) * (p.accent && p.cells.length >= 8 ? 1.4 : p.line ? 1.18 : 1);
      const reference = p.lab.slice() as Lab;
      const boundaries: number[] = [];
      const boundaryPartIndices: number[] = [];
      let support = 0,
        offset = 0;
      for (let qIdx = 0; qIdx < rawParts.length; qIdx++) {
        if (qIdx === index) continue;
        const q = rawParts[qIdx];
        if (boundary(p, q)) {
          boundaries.push(q.source[0]);
          boundaryPartIndices.push(qIdx);
          adjBoundaryIdx[index].push(qIdx);
          continue;
        }
        const { contacts, steps } = edgeStats(p, q);
        const hue = Math.hypot(
          p.rawLab[1] - q.rawLab[1],
          p.rawLab[2] - q.rawLab[2],
        );
        const dl = q.rawLab[0] - p.rawLab[0];
        if (
          contacts >= 3 &&
          steps * 3 < contacts &&
          hue < 0.016 &&
          Math.abs(dl) < 0.085 &&
          Math.max(p.rawLab[0], q.rawLab[0]) < 0.8
        ) {
          const mass = Math.sqrt(q.cells.length * contacts);
          offset += mass * dl;
          support += mass;
        }
      }
      if (support) reference[0] += clamp((0.5 * offset) / support, 0.028);
      const sides = [
        reliable.filter((i) => labs[i][0] < p.lab[0]),
        reliable.filter((i) => labs[i][0] >= p.lab[0]),
      ];
      const strata = sides
        .filter((s) => s.length >= Math.max(3, reliable.length * 0.2))
        .map((s) => ({
          mass: s.length / reliable.length,
          cost: distancesFor(center(s, labs)),
        }));
      return {
        fine: p.source[0],
        cells: p.cells,
        trusted: clean.length,
        lab: p.lab,
        rawLab: p.rawLab,
        weight,
        boundaries,
        boundaryPartIndices,
        baseDist: distancesFor(reference),
        obsDist: distancesFor(p.lab),
        strata,
        fullRow: new Float64Array(paletteOklab.length),
        bigBoundaryIdx: new Int32Array(0),
      };
    });

    const palLen = paletteOklab.length;
    for (let idx = 0; idx < builtParts.length; idx++) {
      const p = builtParts[idx];
      const base = p.baseDist;
      const row = p.fullRow;
      const bigNeighbors =
        p.cells.length >= 30
          ? adjBoundaryIdx[idx].filter(
              (qIdx) => builtParts[qIdx].cells.length >= 30,
            )
          : [];
      p.bigBoundaryIdx = Int32Array.from(bigNeighbors);
      for (let id = 0; id < palLen; id++) {
        let cost = base[id];
        for (let sIdx = 0; sIdx < p.strata.length; sIdx++) {
          const s = p.strata[sIdx];
          cost += 0.32 * s.mass * (s.cost[id] - base[id]);
        }
        const target = paletteOklab[id];
        const uncalRelaxed = isHueMatchedUncal(p.lab, id);
        let loss = 0;
        for (let bIdx = 0; bIdx < p.boundaryPartIndices.length; bIdx++) {
          const other = builtParts[p.boundaryPartIndices[bIdx]].lab;
          const dl = p.lab[0] - other[0],
            chroma = Math.hypot(p.lab[1] - other[1], p.lab[2] - other[2]);
          if (!uncalRelaxed && Math.abs(dl) > 0.035)
            loss = Math.max(
              loss,
              Math.min(
                3,
                Math.max(
                  0,
                  0.32 * Math.abs(dl) - (target[0] - other[0]) * Math.sign(dl),
                ) * 62,
              ),
            );
          if (
            chroma > 0.016 &&
            Math.hypot(target[1] - other[1], target[2] - other[2]) <
              0.45 * chroma
          )
            loss = Math.max(loss, 3);
        }
        row[id] = p.weight * (cost + loss);
      }
    }

    const rawCieLabs = rawLabs.map((lab, i) =>
      occupied[i] ? cie(lab) : ([0, 0, 0] as const),
    );
    cachedGeo = {
      veil,
      labs,
      rawCieLabs,
      baseGroups,
      baseSwatches,
      parts: builtParts,
      adjBoundaryIdx,
      partCellCounts: Int32Array.from(builtParts, (p) => p.cells.length),
      partRawL: Float64Array.from(builtParts, (p) => p.rawLab[0]),
      weights: Float64Array.from(builtParts, (p) => p.weight),
      floor: Math.min(0.045, Math.max(0.012, median(noise))),
    };
    if (cacheableGeometry) geometryCache.set(fine, cachedGeo);
  }

  const { veil, rawCieLabs, parts, partCellCounts, partRawL, weights, floor } =
    cachedGeo;
  if (repair) {
    for (let i = 0; i < n; i++) if (veil[i]) mask[i] = 1;
  }
  const appearance: ScanAppearance = {
    version: 1,
    groups: cachedGeo.baseGroups.slice(),
    swatches: cachedGeo.baseSwatches.slice(),
  };

  const available = new Set(pool);
  const reserved = new Set(locked.values());
  const ids = [...available].sort((a, b) => a - b);
  const nearestIds = new Int32Array(parts.length);
  const audit: MaterialAudit = {
    pool: ids,
    groups: [],
    steps: [],
    reasons: {},
    stopCost: 0,
  };
  const matrix: Float64Array[] = new Array(parts.length);
  for (let index = 0; index < parts.length; index++) {
    const p = parts[index];
    const observed = p.obsDist;
    let nearest = ids[0];
    let minObs = observed[nearest];
    for (let k = 1; k < ids.length; k++) {
      const id = ids[k];
      const obs = observed[id];
      if (obs < minObs) {
        minObs = obs;
        nearest = id;
      }
    }
    nearestIds[index] = nearest;
    matrix[index] = p.fullRow;
    audit.groups[index] = {
      fine: p.fine,
      count: p.cells.length,
      trusted: p.trusted,
      id: -1,
      nearest,
      distance: 0,
      cost: 0,
      weight: p.weight,
      edges: p.boundaries,
    };
  }

  // Greedy facility location with O(1) boundary anti-collapse & Top-4 shortlist.
  const palCount = paletteOklab.length;
  const selectedMask = new Uint8Array(palCount);
  const selectedList: number[] = [];
  for (let k = 0; k < ids.length; k++) {
    const id = ids[k];
    if (reserved.has(id)) {
      selectedMask[id] = 1;
      selectedList.push(id);
    }
  }
  const cap =
    limit === undefined
      ? ids.length
      : Math.min(ids.length, limit - reserved.size + selectedList.length);
  if (
    (limit !== undefined && reserved.size > limit) ||
    (occupied.some((v, i) => !!v && !locked.has(i)) && cap < 1)
  )
    throw Error("锁定色已占满限色，请放开上限或调整锁格");

  const shortMask = new Uint8Array(palCount);
  for (let k = 0; k < selectedList.length; k++) shortMask[selectedList[k]] = 1;
  for (let i = 0; i < parts.length; i++) {
    shortMask[nearestIds[i]] = 1;
    let b1 = -1,
      b2 = -1,
      b3 = -1,
      b4 = -1;
    let c1 = Infinity,
      c2 = Infinity,
      c3 = Infinity,
      c4 = Infinity;
    const row = matrix[i];
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k],
        v = row[id];
      if (v < c1) {
        c4 = c3;
        b4 = b3;
        c3 = c2;
        b3 = b2;
        c2 = c1;
        b2 = b1;
        c1 = v;
        b1 = id;
      } else if (v < c2) {
        c4 = c3;
        b4 = b3;
        c3 = c2;
        b3 = b2;
        c2 = v;
        b2 = id;
      } else if (v < c3) {
        c4 = c3;
        b4 = b3;
        c3 = v;
        b3 = id;
      } else if (v < c4) {
        c4 = v;
        b4 = id;
      }
    }
    if (b1 >= 0) shortMask[b1] = 1;
    if (b2 >= 0) shortMask[b2] = 1;
    if (b3 >= 0) shortMask[b3] = 1;
    if (b4 >= 0) shortMask[b4] = 1;
  }
  const searchIds: number[] = [];
  for (let id = 0; id < palCount; id++) if (shortMask[id]) searchIds.push(id);

  function yieldsTo(i: number, j: number, sharedId: number) {
    const iOwn = nearestIds[i] === sharedId,
      jOwn = nearestIds[j] === sharedId;
    if (iOwn !== jOwn) return jOwn;
    const ci = partCellCounts[i],
      cj = partCellCounts[j];
    return cj > ci || (cj === ci && j < i);
  }

  const partOrder = Int32Array.from(
    parts
      .map((_, idx) => idx)
      .sort((a, b) => partCellCounts[b] - partCellCounts[a]),
  );
  const current = new Float64Array(parts.length),
    second = new Float64Array(parts.length);
  const choice = new Int32Array(parts.length);
  const forbiddenMask = new Uint8Array(palCount);
  const forbiddenTouched: number[] = [];

  function assign() {
    const selLen = selectedList.length;
    for (let i = 0; i < matrix.length; i++) {
      const row = matrix[i];
      let best = Infinity,
        next = Infinity,
        target = -1;
      for (let s = 0; s < selLen; s++) {
        const id = selectedList[s];
        const cost = row[id];
        if (cost < best) {
          next = best;
          best = cost;
          target = id;
        } else if (cost < next) next = cost;
      }
      current[i] = best;
      second[i] = next;
      choice[i] = target;
    }
    if (!selLen) return;
    for (let o = 0; o < partOrder.length; o++) {
      const i = partOrder[o];
      if (partCellCounts[i] < 30) continue;
      const p = parts[i];
      const bigAdj = p.bigBoundaryIdx;
      if (!bigAdj.length) continue;
      let surcharge = 0;
      forbiddenTouched.length = 0;
      for (let bIdx = 0; bIdx < bigAdj.length; bIdx++) {
        const j = bigAdj[bIdx];
        const q = parts[j];
        const dl = p.rawLab[0] - q.rawLab[0];
        const dc = Math.hypot(
          p.rawLab[1] - q.rawLab[1],
          p.rawLab[2] - q.rawLab[2],
        );
        const diffNearest = nearestIds[i] !== nearestIds[j];
        const strongStep = Math.abs(dl) >= 0.048 && dc >= 0.017;
        if (!(diffNearest ? Math.abs(dl) >= 0.034 || dc >= 0.016 : strongStep))
          continue;
        const cj = choice[j];
        if (choice[i] === cj && yieldsTo(i, j, cj)) {
          if (!forbiddenMask[cj]) {
            forbiddenMask[cj] = 1;
            forbiddenTouched.push(cj);
          }
          surcharge = Math.max(surcharge, weights[i] * 4.6);
        }
      }
      if (!surcharge) continue;
      const row = matrix[i];
      const piL = partRawL[i];
      let bestAlt = -1,
        bestAltCost = current[i] + surcharge,
        secondAlt = Infinity;
      for (let s = 0; s < selLen; s++) {
        const id = selectedList[s];
        if (forbiddenMask[id]) continue;
        const c = row[id];
        let ordered = true;
        for (let bIdx = 0; bIdx < bigAdj.length; bIdx++) {
          const j = bigAdj[bIdx];
          const cj = choice[j];
          if (!forbiddenMask[cj]) continue;
          const dl = piL - partRawL[j];
          if (
            Math.abs(dl) >= 0.036 &&
            (paletteL[id] - paletteL[cj]) * Math.sign(dl) < 0.015
          ) {
            ordered = false;
            break;
          }
        }
        if (!ordered) continue;
        if (c < bestAltCost) {
          secondAlt = bestAltCost;
          bestAltCost = c;
          bestAlt = id;
        } else if (c < secondAlt) secondAlt = c;
      }
      for (let t = 0; t < forbiddenTouched.length; t++) {
        forbiddenMask[forbiddenTouched[t]] = 0;
      }
      if (bestAlt >= 0) {
        choice[i] = bestAlt;
        current[i] = bestAltCost;
        second[i] = secondAlt;
      } else {
        current[i] += surcharge;
      }
    }
  }

  let mass = 0;
  for (let i = 0; i < weights.length; i++) mass += weights[i];
  const stopCost = Math.sqrt(mass) * Math.min(3.5, floor * 110);
  audit.stopCost = stopCost;
  while (parts.length && selectedList.length < cap) {
    assign();
    const emptySel = selectedList.length === 0;
    let add = -1,
      gain = -Infinity;
    for (let sIdx = 0; sIdx < searchIds.length; sIdx++) {
      const id = searchIds[sIdx];
      if (selectedMask[id]) continue;
      const candL = paletteL[id];
      let delta = 0;
      if (emptySel) {
        for (let i = 0; i < matrix.length; i++) delta -= matrix[i][id];
      } else {
        for (let i = 0; i < matrix.length; i++) {
          const curCost = current[i];
          let candCost = matrix[i][id];
          if (candCost >= curCost) continue;
          const bigAdj = parts[i].bigBoundaryIdx;
          if (bigAdj.length > 0) {
            const wi = weights[i];
            const piL = partRawL[i];
            for (let bIdx = 0; bIdx < bigAdj.length; bIdx++) {
              const j = bigAdj[bIdx];
              const cj = choice[j];
              if (cj === id && yieldsTo(i, j, id)) {
                candCost += wi * 4.6;
                break;
              }
              if (yieldsTo(i, j, cj)) {
                const dl = piL - partRawL[j];
                if (
                  Math.abs(dl) >= 0.038 &&
                  (candL - paletteL[cj]) * Math.sign(dl) < 0.01
                ) {
                  candCost += wi * 2.5;
                }
              }
            }
          }
          if (curCost > candCost) delta += curCost - candCost;
        }
      }
      if (delta > gain) {
        gain = delta;
        add = id;
      }
    }
    if (add < 0 || (!emptySel && gain <= stopCost)) break;
    audit.steps.push({ add, gain: !emptySel ? gain : 0 });
    selectedMask[add] = 1;
    selectedList.push(add);
  }
  assign();

  // Exact single-slot exchanges with cycle/monotonicity guard.
  const sumCurrent = () => {
    let s = 0;
    for (let i = 0; i < current.length; i++) s += current[i];
    return s;
  };
  const selectedKey = () =>
    selectedList
      .slice()
      .sort((a, b) => a - b)
      .join(",");
  const seenSets = new Set([selectedKey()]);
  const penalty = new Float64Array(palCount);
  for (let pass = 0; pass < 6; pass++) {
    const baseTotal = sumCurrent();
    let add = -1,
      drop = -1,
      gain = 1e-5;
    for (let sIdx = 0; sIdx < searchIds.length; sIdx++) {
      const id = searchIds[sIdx];
      if (selectedMask[id]) continue;
      penalty.fill(0);
      let saving = 0;
      for (let i = 0; i < matrix.length; i++) {
        const candidate = matrix[i][id],
          best = Math.min(candidate, current[i]);
        saving += current[i] - best;
        penalty[choice[i]] += Math.min(candidate, second[i]) - best;
      }
      for (let s = 0; s < selectedList.length; s++) {
        const prior = selectedList[s];
        if (!reserved.has(prior) && saving - penalty[prior] > gain) {
          gain = saving - penalty[prior];
          add = id;
          drop = prior;
        }
      }
    }
    if (drop < 0) break;
    selectedMask[drop] = 0;
    selectedMask[add] = 1;
    const dropIdx = selectedList.indexOf(drop);
    selectedList[dropIdx] = add;
    const key = selectedKey();
    assign();
    if (seenSets.has(key) || sumCurrent() >= baseTotal - 1e-5) {
      selectedMask[add] = 0;
      selectedMask[drop] = 1;
      selectedList[dropIdx] = drop;
      assign();
      break;
    }
    seenSets.add(key);
    audit.steps.push({ add, drop, gain });
  }

  const grid = Array<number>(n).fill(-1),
    low = new Set<number>();
  const used = new Set(reserved);
  function flag(i: number, reason: string) {
    low.add(i);
    (audit.reasons[i] ??= []).push(reason);
  }
  parts.forEach((p, k) => {
    const id = choice[k];
    used.add(id);
    const info = audit.groups[k];
    info.id = id;
    info.distance = p.obsDist[id];
    info.cost = current[k] / weights[k];
    for (const i of p.cells) {
      grid[i] = id;
      if (features[i].holeEvidence?.weak) flag(i, "弱孔");
      if ((features[i].ringSpread ?? 0) > 0.2) flag(i, "环采离散");
      if (oklabDistSq(rawLabs[i], p.rawLab) > 0.054 ** 2) flag(i, "偏离细簇");
      if (ciede2000Lab(rawCieLabs[i], paletteCieLab[id]) > 14)
        flag(i, "实采色差");
    }
  });
  for (const [i, id] of locked) grid[i] = id;

  const inferred: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!occupied[i] || locked.has(i)) continue;
    if (mask[i] || grid[i] < 0) suspect.add(i);
  }
  const boxed = manualMask.some(Boolean);
  for (const i of suspect) {
    let candidate = -1,
      score = Infinity,
      ambiguous = false;
    for (const [dx, dy] of axes) {
      const end = (sign: number) => {
        for (let r = 1; r <= 5; r++) {
          const j = at(i, sign * dx * r, sign * dy * r);
          if (!occupied[j]) return -1;
          if (!suspect.has(j)) return j;
        }
        return -1;
      };
      const a = end(1),
        b = end(-1);
      if (
        a < 0 ||
        b < 0 ||
        locked.has(a) ||
        locked.has(b) ||
        grid[a] < 0 ||
        grid[a] !== grid[b] ||
        features[a].holeEvidence?.weak ||
        features[b].holeEvidence?.weak ||
        (features[a].ringSpread ?? 0) > 0.16 ||
        (features[b].ringSpread ?? 0) > 0.16 ||
        oklabDistSq(rawLabs[a], rawLabs[b]) > 0.05 ** 2
      )
        continue;
      const ref = rawLabs[a];
      const repeated = (j: number, x: number, y: number) => {
        const k = at(j, x, y);
        return (
          occupied[k] &&
          !suspect.has(k) &&
          grid[k] === grid[j] &&
          oklabDistSq(rawLabs[k], ref) < 0.055 ** 2
        );
      };
      if (!repeated(a, dx, dy) || !repeated(b, -dx, -dy)) continue;
      function width(j: number, s: number) {
        for (let r = 1; r <= 4; r++) {
          const k = at(j, -s * dy * r, s * dx * r);
          if (!occupied[k] || suspect.has(k)) return -1;
          if (oklabDistSq(rawLabs[k], ref) > 0.065 ** 2) return r;
        }
        return 5;
      }
      const tails = [a, b, at(a, dx, dy), at(b, -dx, -dy)];
      const line = [-1, 1].every((s) => {
        const widths = tails.map((j) => width(j, s));
        return (
          widths[0] > 0 &&
          widths[0] <= 4 &&
          widths.every((r) => r === widths[0])
        );
      });
      const support = dirs.filter(([x, y]) => {
        const k = at(i, x, y);
        return (
          occupied[k] &&
          !suspect.has(k) &&
          oklabDistSq(rawLabs[k], ref) < 0.06 ** 2
        );
      }).length;
      if (!line && support < 4) continue;
      const lift = rawLabs[i][0] - ref[0];
      const alpha = Math.min(1, lift / Math.max(0.05, 1 - ref[0]));
      const error = Math.hypot(
        ...[1, 2].map((k) => rawLabs[i][k] - (1 - alpha) * ref[k]),
      );
      if (
        lift < 0.04 ||
        error > (line ? 0.083 : 0.042) ||
        (!line && error >= Math.sqrt(oklabDistSq(rawLabs[i], ref)) * 0.55)
      )
        continue;
      const d =
        error +
        Math.sqrt(oklabDistSq(rawLabs[a], rawLabs[b])) * 0.5 -
        (line ? 0.15 : support * 0.007);
      if (
        candidate >= 0 &&
        grid[candidate] !== grid[a] &&
        Math.abs(d - score) < 0.018
      )
        ambiguous = true;
      if (d < score) {
        if (score - d >= 0.018) ambiguous = false;
        candidate = a;
        score = d;
      }
    }
    if (
      repair &&
      mask[i] &&
      candidate >= 0 &&
      !ambiguous &&
      !features[i].holeEvidence?.weak &&
      (rawLabs[i][0] < 0.97 || (features[i].ringSpread ?? 0) >= 0.16) &&
      (!boxed || manualMask[i]) &&
      (features[i].ringSpread ?? 0) >= (manualMask[i] ? 0.07 : 0.11) &&
      available.has(grid[candidate]) &&
      rawLabs[i][0] > rawLabs[candidate][0] + 0.045 &&
      Math.hypot(...rawLabs[i].slice(1)) <
        Math.hypot(...rawLabs[candidate].slice(1)) + 0.012
    ) {
      grid[i] = grid[candidate];
      appearance.groups[i] = appearance.groups[candidate];
      inferred.push(i);
    } else {
      let best = Infinity;
      parts.forEach((p, idx) => {
        const d = oklabDistSq(rawLabs[i], p.rawLab);
        if (d < best) {
          best = d;
          grid[i] = choice[idx];
          appearance.groups[i] = appearance.groups[p.cells[0]];
        }
      });
      const cleanAccent =
        (Boolean(manualMask[i]) || (features[i].ringSpread ?? 0) < 0.08) &&
        best > 0.12 ** 2;
      if (grid[i] < 0 || cleanAccent) {
        const id = rank(rawLabs[i]);
        if (!limit || used.size < limit || used.has(id)) grid[i] = id;
        else if (grid[i] < 0) {
          const distances = distancesFor(rawLabs[i]);
          grid[i] = [...used]
            .filter((x) => available.has(x))
            .sort((a, b) => distances[a] - distances[b])[0];
        }
      } else if (best > 0.07 ** 2 && used.size > 0) {
        const distances = distancesFor(rawLabs[i]);
        grid[i] = [...used]
          .filter((x) => available.has(x))
          .sort((a, b) => distances[a] - distances[b])[0];
      }
      used.add(grid[i]);
      appearance.groups[i] = appearance.swatches.push(asHex(rawLabs[i])) - 1;
    }
    flag(i, grid[i] >= 0 && inferred.at(-1) === i ? "续纹推断" : "遮挡待核");
  }
  for (const [i, id] of locked) {
    appearance.groups[i] = appearance.swatches.push(paletteHex[id]) - 1;
  }
  return {
    grid,
    appearance,
    materialAudit: audit,
    lowConfidenceCells: [...low],
    inpaintedWatermarkCells: inferred,
    watermarkSuspects: Array.from(veil.keys()).filter(
      (i) => veil[i] || manualMask[i],
    ),
  };
}
