// Session-only measurements. Palette IDs are valid within the active MARD catalogue.
import {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  ciede2000Lab,
  isSolidPaletteId,
  isSpecialOpticalPaletteId,
  paletteCalibrated,
  paletteCieLab,
  paletteCodes,
  paletteHex,
  paletteIdsForCatalog,
  paletteNamesZh,
  rgbToCieLab,
  scanCatalog,
  solidPaletteIds,
  type CatalogMode,
} from "./color";
import { oklabToRgb } from "./board-scan-superpixel";

type Triple = [number, number, number];
export {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  isSolidPaletteId,
  isSpecialOpticalPaletteId,
  paletteIdsForCatalog,
  scanCatalog,
  solidPaletteIds,
  type CatalogMode,
};

export type RankedSwatch = {
  id: number;
  code: string;
  nameZh: string;
  hex: string;
  calibrated: boolean;
  delta: number;
};

export function rankedSwatches(
  rgb: Triple,
  pool?: readonly number[],
  limit = 3,
): RankedSwatch[] {
  const source = rgbToCieLab(rgb[0], rgb[1], rgb[2]);
  const ids =
    pool && pool.length > 0 ? pool : paletteCodes.map((_, i) => i);
  return ids
    .filter((id) => !!paletteCieLab[id])
    .map((id) => ({
      id,
      code: paletteCodes[id],
      nameZh: paletteNamesZh[id],
      hex: paletteHex[id],
      calibrated: paletteCalibrated[id],
      delta: ciede2000Lab(source, paletteCieLab[id]),
    }))
    .sort((a, b) => a.delta - b.delta || a.id - b.id)
    .slice(0, limit);
}

export function measuredGroups(
  grid: readonly number[],
  cols: number,
  calibrated: readonly Triple[],
  source: number,
  blocked: ReadonlySet<number>,
): number[][] {
  const cells = grid.flatMap((id, i) =>
    id === source && !blocked.has(i) ? [i] : [],
  );
  const labs = new Map(
    cells.map((i) => [i, rgbToCieLab(...oklabToRgb(calibrated[i]))]),
  );
  const todo = new Set(cells);
  const parts: number[][] = [];
  // Compare to the seed too: a slow gradient must not bridge unrelated hues.
  for (const seed of todo) {
    todo.delete(seed);
    const part = [seed];
    for (const i of part) {
      for (const j of [i - cols, i + cols, i - 1, i + 1]) {
        if (!todo.has(j) || Math.abs((j % cols) - (i % cols)) > 1) continue;
        if (
          ciede2000Lab(labs.get(i)!, labs.get(j)!) > 6 ||
          ciede2000Lab(labs.get(seed)!, labs.get(j)!) > 10
        )
          continue;
        todo.delete(j);
        part.push(j);
      }
    }
    parts.push(part);
  }
  return [cells, ...parts.sort((a, b) => b.length - a.length)];
}

export function medianSwatch(
  indices: readonly number[],
  rgb: (i: number) => Triple,
): Triple {
  if (!indices.length) throw Error("色组没有可用实采");
  const values = indices.map(rgb);
  const mid = (ch: number) =>
    values.map((c) => c[ch]).sort((a, b) => a - b)[values.length >> 1];
  return [mid(0), mid(1), mid(2)];
}

export function mergePaletteIdsInGrid(
  grid: readonly number[],
  sourceIds: readonly number[],
  targetId: number,
  blocked: ReadonlySet<number>,
): { grid: number[]; changed: number } {
  const fromSet = new Set(sourceIds);
  if (targetId < 0 || !paletteCodes[targetId] || !fromSet.size) {
    return { grid: [...grid], changed: 0 };
  }
  let changed = 0;
  const next = grid.map((id, i) => {
    if (blocked.has(i) || !fromSet.has(id) || id === targetId) return id;
    changed++;
    return targetId;
  });
  return { grid: next, changed };
}
