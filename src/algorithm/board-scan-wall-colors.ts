// Detail-preserving fine clustering in calibrated OKLab + gentle spatial coherence.
// Large boards retain ~36–48 fine clusters so subtle porcelain/celadon gradations
// (e.g. C1 / H2 / C25 / B10 / R17) are never swallowed locally; optional offline
// slider or multimodal VLM `PatternCorrector` can then unify lighting-split rims.
import {
  ciede2000Lab,
  paletteCieLab,
  paletteCodes,
  paletteHex,
  paletteNamesZh,
  rgbToCieLab,
} from "./color";

export type Lab = [number, number, number];

export type FineClusterCandidate = {
  paletteId: number;
  code: string;
  nameZh: string;
  hex: string;
  deltaE00: number;
};

export type FineClusterInfo = {
  clusterId: number;
  cellCount: number;
  cellIndices: number[];
  zone: "top" | "bottom" | "left" | "right" | "center";
  touchBorder: boolean;
  centerLab: Lab;
  calibratedRgb: [number, number, number];
  hex: string;
  initialPaletteId: number;
  initialCode: string;
  initialNameZh: string;
  topCandidates: FineClusterCandidate[];
};

function distanceSq(a: Lab, b: Lab) {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

export function oklabToSrgbTuple(
  lab: readonly [number, number, number],
): [number, number, number] {
  const [L, a, b] = lab;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const rl = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gl = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const toByte = (v: number) => {
    const c = Math.max(0, Math.min(1, v));
    const enc = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(enc * 255)));
  };
  return [toByte(rl), toByte(gl), toByte(bl)];
}

function rgbToHex([r, g, b]: readonly [number, number, number]): string {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
      .join("")
  );
}

export function defaultFineClusterTarget(occupiedCount: number): number {
  if (occupiedCount >= 900) {
    return Math.min(48, Math.max(36, Math.round(Math.sqrt(occupiedCount) * 0.68)));
  }
  return Math.min(36, Math.max(10, Math.round(Math.sqrt(occupiedCount / 3))));
}

export function clusterWalls(
  colors: Lab[],
  occupied: Uint8Array,
  excluded: Uint8Array,
  estimate?: number,
  cols = 0,
  rows = 0,
): { clustered: Lab[]; groupOfCell: Int16Array; centers: Lab[] } {
  const indices = colors
    .map((_, i) => i)
    .filter((i) => occupied[i] && !excluded[i]);
  if (indices.length < 64) {
    return {
      clustered: colors,
      groupOfCell: new Int16Array(colors.length).fill(-1),
      centers: [],
    };
  }
  const limit = Math.min(
    48,
    Math.max(12, Math.round(estimate || defaultFineClusterTarget(indices.length))),
  );
  // Low stopping floor (0.015 vs legacy 0.047) preserves subtle porcelain/celadon
  // lightness & chroma nuances while still deduplicating identical beads.
  const minSeedDistSq = 0.015 ** 2;
  const centers: Lab[] = [];
  const centerPos: [number, number][] = [];
  const nearest = new Float64Array(colors.length).fill(Infinity);
  const useSpace = cols > 1 && rows > 1;
  const spatialWeight = 0.008; // mild spatial bias splits opposite-side lighting casts cleanly
  const cellPos = (i: number): [number, number] =>
    useSpace ? [(i % cols) / cols, Math.floor(i / cols) / rows] : [0.5, 0.5];

  let seed = indices[0];
  while (centers.length < limit) {
    const center = colors[seed];
    const sp = cellPos(seed);
    centers.push([center[0], center[1], center[2]]);
    centerPos.push(sp);
    let max = 0;
    for (const i of indices) {
      const p = cellPos(i);
      const spatialSq = useSpace
        ? ((p[0] - sp[0]) ** 2 + (p[1] - sp[1]) ** 2) * spatialWeight ** 2
        : 0;
      const d = distanceSq(center, colors[i]) + spatialSq;
      if (d < nearest[i]) nearest[i] = d;
      if (nearest[i] > max) {
        max = nearest[i];
        seed = i;
      }
    }
    if (max < minSeedDistSq) break;
  }

  const groups = new Int16Array(colors.length).fill(-1);
  for (let round = 0; round < 14; round++) {
    const sums = centers.map(() => [0, 0, 0, 0, 0, 0]);
    let changes = 0;
    for (const i of indices) {
      const p = cellPos(i);
      let best = 0,
        dist = Infinity;
      for (let j = 0; j < centers.length; j++) {
        const sp = centerPos[j];
        const spatialSq = useSpace
          ? ((p[0] - sp[0]) ** 2 + (p[1] - sp[1]) ** 2) * spatialWeight ** 2
          : 0;
        const d = distanceSq(colors[i], centers[j]) + spatialSq;
        if (d < dist) {
          best = j;
          dist = d;
        }
      }
      if (groups[i] !== best) changes++;
      groups[i] = best;
      const sum = sums[best];
      sum[0] += colors[i][0];
      sum[1] += colors[i][1];
      sum[2] += colors[i][2];
      sum[3] += p[0];
      sum[4] += p[1];
      sum[5]++;
    }
    if (!changes) break;
    sums.forEach(([l, a, b, px, py, n], j) => {
      if (n) {
        centers[j] = [l / n, a / n, b / n];
        centerPos[j] = [px / n, py / n];
      }
    });
  }

  // Drop empty clusters and compact 0..K-1 IDs deterministically by population desc
  const counts = centers.map((_, j) =>
    indices.reduce((acc, i) => acc + (groups[i] === j ? 1 : 0), 0),
  );
  const activeOrder = centers
    .map((_, j) => j)
    .filter((j) => counts[j] > 0)
    .sort((a, b) => counts[b] - counts[a] || a - b);
  const remap = new Int16Array(centers.length).fill(-1);
  const compactCenters: Lab[] = [];
  activeOrder.forEach((oldIdx, newIdx) => {
    remap[oldIdx] = newIdx;
    compactCenters.push(centers[oldIdx]);
  });
  const compactGroups = new Int16Array(colors.length).fill(-1);
  for (const i of indices) {
    if (groups[i] >= 0) compactGroups[i] = remap[groups[i]];
  }

  const clustered = colors.map((color, i) => {
    const gid = compactGroups[i];
    const center = gid >= 0 ? compactCenters[gid] : undefined;
    return center && distanceSq(color, center) < 0.068 ** 2 ? center : color;
  });
  return { clustered, groupOfCell: compactGroups, centers: compactCenters };
}

type CachedClusterSummaryEntry = {
  clusterId: number;
  cellCount: number;
  cellIndices: number[];
  zone: FineClusterInfo["zone"];
  touchBorder: boolean;
  centerLab: [number, number, number];
  calibratedRgb: [number, number, number];
  hex: string;
  allRanked: {
    paletteId: number;
    code: string;
    nameZh: string;
    hex: string;
    deltaE00: number;
  }[];
};

const summaryCache = new WeakMap<
  readonly Lab[],
  {
    groupOfCell: Int16Array;
    cols: number;
    rows: number;
    entries: CachedClusterSummaryEntry[];
  }
>();

export function summarizeFineClusters(input: {
  groupOfCell: Int16Array;
  centers: readonly Lab[];
  cols: number;
  rows: number;
  allowedPaletteIds?: readonly number[];
  topK?: number;
}): FineClusterInfo[] {
  const { groupOfCell, centers, cols, rows, topK = 3 } = input;
  const pool =
    input.allowedPaletteIds && input.allowedPaletteIds.length > 0
      ? input.allowedPaletteIds.filter(
          (id) => Number.isInteger(id) && id >= 0 && id < paletteCodes.length,
        )
      : paletteCodes.map((_, i) => i);
  const effectivePool =
    pool.length > 0 ? pool : paletteCodes.map((_, i) => i);

  let cached = summaryCache.get(centers);
  if (
    !cached ||
    cached.groupOfCell !== groupOfCell ||
    cached.cols !== cols ||
    cached.rows !== rows
  ) {
    const buckets: number[][] = centers.map(() => []);
    for (let i = 0; i < groupOfCell.length; i++) {
      const g = groupOfCell[i];
      if (g >= 0 && g < buckets.length) buckets[g].push(i);
    }
    const entries: CachedClusterSummaryEntry[] = [];
    for (let g = 0; g < centers.length; g++) {
      const cellIndices = buckets[g];
      if (!cellIndices.length) continue;
      let sumX = 0,
        sumY = 0,
        touchBorder = false;
      for (const idx of cellIndices) {
        const x = idx % cols,
          y = Math.floor(idx / cols);
        sumX += x;
        sumY += y;
        if (x <= 1 || x >= cols - 2 || y <= 1 || y >= rows - 2) {
          touchBorder = true;
        }
      }
      const mx = sumX / cellIndices.length / Math.max(1, cols - 1);
      const my = sumY / cellIndices.length / Math.max(1, rows - 1);
      const zone: FineClusterInfo["zone"] =
        my < 0.25
          ? "top"
          : my > 0.75
            ? "bottom"
            : mx < 0.25
              ? "left"
              : mx > 0.75
                ? "right"
                : "center";

      const rgb = oklabToSrgbTuple(centers[g]);
      const cie = rgbToCieLab(rgb[0], rgb[1], rgb[2]);
      const allRanked = paletteCodes
        .map((code, id) => ({
          paletteId: id,
          code,
          nameZh: paletteNamesZh[id],
          hex: paletteHex[id],
          deltaE00: +ciede2000Lab(cie, paletteCieLab[id]).toFixed(2),
        }))
        .sort((a, b) => a.deltaE00 - b.deltaE00 || a.paletteId - b.paletteId);

      entries.push({
        clusterId: g + 1,
        cellCount: cellIndices.length,
        cellIndices,
        zone,
        touchBorder,
        centerLab: [centers[g][0], centers[g][1], centers[g][2]],
        calibratedRgb: rgb,
        hex: rgbToHex(rgb),
        allRanked,
      });
    }
    cached = { groupOfCell, cols, rows, entries };
    summaryCache.set(centers, cached);
  }

  const allowMask = new Uint8Array(paletteCodes.length);
  for (let i = 0; i < effectivePool.length; i++) allowMask[effectivePool[i]] = 1;

  return cached.entries.map((entry) => {
    const ranked: CachedClusterSummaryEntry["allRanked"] = [];
    for (let i = 0; i < entry.allRanked.length && ranked.length < topK; i++) {
      const c = entry.allRanked[i];
      if (allowMask[c.paletteId]) ranked.push(c);
    }
    const primary = ranked[0];
    return {
      clusterId: entry.clusterId,
      cellCount: entry.cellCount,
      cellIndices: entry.cellIndices,
      zone: entry.zone,
      touchBorder: entry.touchBorder,
      centerLab: [
        entry.centerLab[0],
        entry.centerLab[1],
        entry.centerLab[2],
      ],
      calibratedRgb: [
        entry.calibratedRgb[0],
        entry.calibratedRgb[1],
        entry.calibratedRgb[2],
      ],
      hex: entry.hex,
      initialPaletteId: primary.paletteId,
      initialCode: primary.code,
      initialNameZh: primary.nameZh,
      topCandidates: ranked,
    };
  });
}
