import { paletteCodes, paletteOklab } from "./color";
import type { CellFeature, BoardScanOptions } from "./board-scan-types";
import {
  assertBoardSize,
  cellTouchesNormalizedRegions,
} from "./board-scan-shared";
import { resolveBoardGrid } from "./board-scan-resolve";
import { labDist, priorTargetLab, nearestPalette } from "./board-scan-lighting";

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
    clusterConvergence: false,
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
