// AI-assisted draft repair for the photo-to-bead workflow.
//
// Three layered guarantees govern this module:
//   1. High-confidence local cells stay anchored in `local_guarded` mode: AI
//      only edits cells inside `suspectMask` (low-confidence cells, watermarks,
//      1-cell structural pinholes/strays, plus a 1-cell buffer ring, excluding
//      user-calibrated seeds and colour anchors).
//   2. Non-full-bleed subjects surrounded by legitimate empty board cells are
//      aligned back to the reference draft's subject bounding box rather than
//      stretched across the entire board when white margins are trimmed.
//   3. Confirmed MARD palette pools (`allowedPaletteIds`) constrain local
//      repair, VLM coordinate patches, and diffusion image re-sampling alike.

import {
  oklabDistSq,
  paletteCodes,
  paletteHex,
  paletteOklab,
  rgbToOklab,
} from "../algorithm/color";
import {
  craftScore,
  diffGridCells,
  enforceProtectedCells,
  repairScannedGrid,
  sampleSuspectCellsStratified,
  type ProtectedAnchor,
} from "../algorithm/draft-repair";
import { loadImage, readImagePixels } from "./image-io";
import type { CraftPrompt, RepairFacts } from "./prompt-registry";

export {
  enforceProtectedCells,
  sampleSuspectCellsStratified,
  type ProtectedAnchor,
};

export type RepairScope = "local_guarded" | "full_redraw";

export type LockedPaletteConflict = {
  count: number;
  paletteIds: number[];
  codes: string[];
};

export function detectLockedPaletteConflicts(
  manualAnchors: readonly ProtectedAnchor[] | undefined,
  allowedPaletteIds: readonly number[] | undefined,
): LockedPaletteConflict {
  if (
    !manualAnchors ||
    manualAnchors.length === 0 ||
    !allowedPaletteIds ||
    allowedPaletteIds.length === 0
  ) {
    return { count: 0, paletteIds: [], codes: [] };
  }
  const allowSet = new Set(allowedPaletteIds);
  const conflictIds: number[] = [];
  const seen = new Set<number>();
  let count = 0;
  for (const a of manualAnchors) {
    if (!a || !Number.isInteger(a.paletteId) || a.paletteId < 0) continue;
    if (!allowSet.has(a.paletteId)) {
      count++;
      if (!seen.has(a.paletteId)) {
        seen.add(a.paletteId);
        conflictIds.push(a.paletteId);
      }
    }
  }
  return {
    count,
    paletteIds: conflictIds,
    codes: conflictIds.map((id) => paletteCodes[id]).filter(Boolean),
  };
}

export type SubjectGridBox = {
  minCol: number;
  minRow: number;
  maxCol: number;
  maxRow: number;
};

export type GridPatchItem = {
  col: number;
  row: number;
  mardCode: string | null;
};

export type RepairInput = {
  // The orthographic rectified board photo.
  warped: string;
  cols: number;
  rows: number;
  // Current draft, as palette ids or -1.
  grid: readonly number[];
  // Palette ids allowed in the result (confirmed pool / stock filter), if any.
  allowedPaletteIds?: number[];
  maxColors?: number;
  // 1 = editable suspect cell, 0 = locked high-confidence cell.
  suspectMask?: Uint8Array;
  repairScope?: RepairScope;
  referenceSubjectBox?: SubjectGridBox | null;
  // When false (e.g. full-canvas external flat chart import), skip reference
  // subject-box mapping and phase nudges.
  alignToReference?: boolean;
  // When false, align to `referenceSubjectBox` if present without running
  // sub-cell phase nudges (ideal for front-on external flat charts).
  enablePhaseNudge?: boolean;
  // Unconditional user locks preserved in both local_guarded and full_redraw.
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
};

export type RepairOutcome = {
  grid: number[];
  // The model's own returned image, for the before/after comparison. Empty when
  // the outcome came from local repair or VLM patch rather than image redraw.
  image: string;
  scoreBefore: number;
  scoreAfter: number;
  colors: number;
  beads: number;
  // How many model candidates were sampled. 0 means the local fallback ran.
  candidates: number;
  // True when the AI result was rejected or produced no usable improvement, so
  // the local draft was kept.
  fellBack: boolean;
  // Indices of cells whose palette id changed relative to `input.grid`.
  changedCells: number[];
  // Present when a model call failed or was rejected, so the UI can say why.
  reason?: string;
  // Non-empty when user-locked colour anchors sit outside `allowedPaletteIds`.
  lockedConflicts?: LockedPaletteConflict;
};

export function computeSubjectGridBox(
  grid: readonly number[],
  cols: number,
  rows: number,
  options: { ignoreIsolatedStrays?: boolean } = {},
): SubjectGridBox | null {
  const n = cols * rows;
  if (n <= 0) return null;

  let totalBeads = 0;
  for (let i = 0; i < n && i < grid.length; i++) {
    if ((grid[i] ?? -1) >= 0) totalBeads++;
  }
  if (totalBeads === 0) return null;

  let keepMask: Uint8Array | null = null;
  if (options.ignoreIsolatedStrays !== false && totalBeads >= 16) {
    const visited = new Uint8Array(n);
    const comps: number[][] = [];
    for (let i = 0; i < n && i < grid.length; i++) {
      if ((grid[i] ?? -1) < 0 || visited[i]) continue;
      const comp: number[] = [];
      const queue = [i];
      visited[i] = 1;
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        comp.push(cur);
        const cx = cur % cols;
        const cy = (cur - cx) / cols;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
            const ni = ny * cols + nx;
            if (visited[ni] || (grid[ni] ?? -1) < 0) continue;
            visited[ni] = 1;
            queue.push(ni);
          }
        }
      }
      comps.push(comp);
    }

    const maxSize = comps.reduce((m, c) => (c.length > m ? c.length : m), 0);
    if (maxSize >= 8) {
      const solidSet = new Uint8Array(n);
      for (const comp of comps) {
        if (comp.length >= 3) {
          for (const idx of comp) solidSet[idx] = 1;
        }
      }
      const nextMask = new Uint8Array(n);
      nextMask.set(solidSet);
      for (const comp of comps) {
        if (comp.length >= 3) continue;
        let nearSolid = false;
        for (const idx of comp) {
          const cx = idx % cols;
          const cy = (idx - cx) / cols;
          for (
            let ny = Math.max(0, cy - 2);
            ny <= Math.min(rows - 1, cy + 2) && !nearSolid;
            ny++
          ) {
            for (
              let nx = Math.max(0, cx - 2);
              nx <= Math.min(cols - 1, cx + 2);
              nx++
            ) {
              if (solidSet[ny * cols + nx]) {
                nearSolid = true;
                break;
              }
            }
          }
          if (nearSolid) break;
        }
        if (nearSolid) {
          for (const idx of comp) nextMask[idx] = 1;
        }
      }
      let keptCount = 0;
      for (let i = 0; i < n; i++) if (nextMask[i]) keptCount++;
      if (keptCount > 0) keepMask = nextMask;
    }
  }

  let minCol = cols;
  let minRow = rows;
  let maxCol = -1;
  let maxRow = -1;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      if ((grid[idx] ?? -1) < 0) continue;
      if (keepMask && !keepMask[idx]) continue;
      if (x < minCol) minCol = x;
      if (x > maxCol) maxCol = x;
      if (y < minRow) minRow = y;
      if (y > maxRow) maxRow = y;
    }
  }
  if (maxCol < minCol || maxRow < minRow) return null;
  return { minCol, minRow, maxCol, maxRow };
}

function nearestAllowedId(id: number, allowed: readonly number[]): number {
  if (id < 0 || !allowed.length) return id;
  if (allowed.includes(id)) return id;
  const target = paletteOklab[id];
  if (!target) return allowed[0];
  let best = allowed[0];
  let bestD = Infinity;
  for (const cand of allowed) {
    const lab = paletteOklab[cand];
    if (!lab) continue;
    const d = oklabDistSq(target, lab);
    if (d < bestD) {
      bestD = d;
      best = cand;
    }
  }
  return best;
}

export function remapGridToAllowed(
  grid: readonly number[],
  allowed?: readonly number[],
): number[] {
  const out = Array.from(grid, (v) => (v >= 0 ? v : -1));
  if (!allowed || allowed.length === 0) return out;
  const set = new Set(allowed);
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    if (v >= 0 && !set.has(v)) {
      out[i] = nearestAllowedId(v, allowed);
    }
  }
  return out;
}

// Project a candidate grid with excess colours down to `maxColors` (e.g. 12),
// prioritising colours already established in `baseGrid`, while keeping any
// manual colour anchors untouched.
export function projectGridToPaletteBudget(
  grid: readonly number[],
  baseGrid: readonly number[],
  maxColors: number,
  options: {
    cols?: number;
    rows?: number;
    suspectMask?: Uint8Array;
    repairScope?: RepairScope;
    manualEmptyCells?: readonly number[];
    manualAnchors?: readonly ProtectedAnchor[];
  } = {},
): number[] {
  const cap = Math.max(1, Math.floor(maxColors));
  const baseCounts = new Map<number, number>();
  for (const v of baseGrid) {
    if (v >= 0) baseCounts.set(v, (baseCounts.get(v) ?? 0) + 1);
  }
  const candCounts = new Map<number, number>();
  for (const v of grid) {
    if (v >= 0) candCounts.set(v, (candCounts.get(v) ?? 0) + 1);
  }
  const anchorSet = new Set<number>(
    (options.manualAnchors ?? [])
      .map((a) => a.paletteId)
      .filter((id) => Number.isInteger(id) && id >= 0),
  );

  const allIds = [...new Set([...baseCounts.keys(), ...candCounts.keys()])];
  allIds.sort((a, b) => {
    const aPin = anchorSet.has(a) ? 1 : 0;
    const bPin = anchorSet.has(b) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    const aBase = baseCounts.has(a) ? 1 : 0;
    const bBase = baseCounts.has(b) ? 1 : 0;
    if (aBase !== bBase) return bBase - aBase;
    return (
      (candCounts.get(b) ?? 0) +
      (baseCounts.get(b) ?? 0) -
      ((candCounts.get(a) ?? 0) + (baseCounts.get(a) ?? 0)) || a - b
    );
  });

  const keep = allIds.slice(0, cap);
  const projected = remapGridToAllowed(grid, keep);
  if (options.cols && options.rows) {
    return enforceProtectedCells(projected, {
      baseGrid,
      cols: options.cols,
      rows: options.rows,
      suspectMask: options.suspectMask,
      repairScope: options.repairScope,
      manualEmptyCells: options.manualEmptyCells,
      manualAnchors: options.manualAnchors,
    });
  }
  if (options.manualEmptyCells) {
    for (const idx of options.manualEmptyCells) {
      if (idx >= 0 && idx < projected.length) projected[idx] = -1;
    }
  }
  if (options.manualAnchors) {
    for (const a of options.manualAnchors) {
      if (a.cellIndex >= 0 && a.cellIndex < projected.length) {
        projected[a.cellIndex] = a.paletteId;
      }
    }
  }
  return projected;
}

// Derive the facts the prompt builder needs from the current draft.
export function repairFactsFrom(input: {
  cols: number;
  rows: number;
  grid: readonly number[];
  lowConfidence?: number;
  kind?: "pegboard_wip" | "ironed_piece";
  stockOnly?: boolean;
  colorNames?: readonly string[];
  confirmedColors?: readonly string[];
}): RepairFacts {
  const n = input.cols * input.rows;
  let beads = 0;
  const colors = new Set<number>();
  for (let i = 0; i < n; i++) {
    const v = input.grid[i];
    if (v >= 0) {
      beads++;
      colors.add(v);
    }
  }
  return {
    cols: input.cols,
    rows: input.rows,
    fill: n ? beads / n : 0,
    colors: colors.size,
    lowConfidence: input.lowConfidence ?? 0,
    kind: input.kind ?? "pegboard_wip",
    stockOnly: input.stockOnly,
    colorNames: input.colorNames,
    confirmedColors: input.confirmedColors,
  };
}

const SIDE = 12; // output cell size for sampling the model's image

export type AutoTrimResult = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  trimmed: boolean;
  bounds: { x: number; y: number; width: number; height: number };
};

// Strip the plain white border a model tends to add around its chart.
export function autoTrimWhiteMargin(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: {
    whiteThreshold?: number;
    minMargin?: number;
    requireAllSides?: boolean;
    targetAspect?: number;
  } = {},
): AutoTrimResult {
  const threshold = options.whiteThreshold ?? 242;
  const minMargin = Math.max(0, options.minMargin ?? 2);
  const full = { x: 0, y: 0, width, height };
  if (
    !rgba ||
    width <= 0 ||
    height <= 0 ||
    rgba.length < width * height * 4
  ) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const a = rgba[o + 3];
      if (
        a < 16 ||
        (rgba[o] >= threshold &&
          rgba[o + 1] >= threshold &&
          rgba[o + 2] >= threshold)
      )
        continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const left = minX;
  const top = minY;
  const right = width - 1 - maxX;
  const bottom = height - 1 - maxY;
  const trimLeft = left >= minMargin;
  const trimTop = top >= minMargin;
  const trimRight = right >= minMargin;
  const trimBottom = bottom >= minMargin;
  if (options.requireAllSides && !(trimLeft && trimTop && trimRight && trimBottom)) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  if (!trimLeft && !trimTop && !trimRight && !trimBottom) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const allFour = trimLeft && trimTop && trimRight && trimBottom;
  if (!allFour && options.targetAspect && options.targetAspect > 0) {
    const x0c = trimLeft ? minX : 0;
    const y0c = trimTop ? minY : 0;
    const x1c = trimRight ? maxX : width - 1;
    const y1c = trimBottom ? maxY : height - 1;
    const cw = x1c - x0c + 1;
    const ch = y1c - y0c + 1;
    const before = Math.abs(
      Math.log(width / height / options.targetAspect),
    );
    const after = Math.abs(Math.log(cw / ch / options.targetAspect));
    if (!(after + 0.05 < before)) {
      return { rgba, width, height, trimmed: false, bounds: full };
    }
  }
  const x0 = trimLeft ? minX : 0;
  const y0 = trimTop ? minY : 0;
  const x1 = trimRight ? maxX : width - 1;
  const y1 = trimBottom ? maxY : height - 1;
  const nw = x1 - x0 + 1;
  const nh = y1 - y0 + 1;
  if (nw === width && nh === height) {
    return { rgba, width, height, trimmed: false, bounds: full };
  }
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const src = ((y0 + y) * width + x0) * 4;
    out.set(rgba.subarray(src, src + nw * 4), y * nw * 4);
  }
  return {
    rgba: out,
    width: nw,
    height: nh,
    trimmed: true,
    bounds: { x: x0, y: y0, width: nw, height: nh },
  };
}

export type SampleLatticeOptions = {
  referenceGrid?: readonly number[];
  referenceSubjectBox?: SubjectGridBox | null;
  suspectMask?: Uint8Array;
  localOverflow?: boolean;
  alignToReference?: boolean;
  enablePhaseNudge?: boolean;
};

function sampleSubGridAtOffset(
  src: Uint8ClampedArray,
  w: number,
  h: number,
  cols: number,
  rows: number,
  box: SubjectGridBox,
  allowed: Set<number> | undefined,
  shiftX = 0,
  shiftY = 0,
): number[] {
  const subCols = Math.max(1, box.maxCol - box.minCol + 1);
  const subRows = Math.max(1, box.maxRow - box.minRow + 1);
  const cellW = w / subCols;
  const cellH = h / subRows;
  const out = new Array<number>(cols * rows).fill(-1);
  const radius = Math.max(1, Math.floor(Math.min(cellW, cellH) * 0.18));

  for (let sy = 0; sy < subRows; sy++) {
    const gy = box.minRow + sy;
    if (gy < 0 || gy >= rows) continue;
    for (let sx = 0; sx < subCols; sx++) {
      const gx = box.minCol + sx;
      if (gx < 0 || gx >= cols) continue;
      const cx = (sx + 0.5 + shiftX) * cellW;
      const cy = (sy + 0.5 + shiftY) * cellH;
      const pixels: { r: number; g: number; b: number; lum: number }[] = [];
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const px = Math.round(cx + dx);
          const py = Math.round(cy + dy);
          if (px < 0 || py < 0 || px >= w || py >= h) continue;
          const o = (py * w + px) * 4;
          const pr = src[o];
          const pg = src[o + 1];
          const pb = src[o + 2];
          pixels.push({
            r: pr,
            g: pg,
            b: pb,
            lum: 0.299 * pr + 0.587 * pg + 0.114 * pb,
          });
        }
      }
      if (!pixels.length) continue;
      pixels.sort((a, b) => a.lum - b.lum);
      const mid = pixels[Math.floor(pixels.length / 2)];
      if (mid.r > 242 && mid.g > 242 && mid.b > 242) continue;
      const [L, A, B] = rgbToOklab(mid.r, mid.g, mid.b);
      let best = -1;
      let bestD = Infinity;
      for (let id = 0; id < paletteOklab.length; id++) {
        if (allowed && !allowed.has(id)) continue;
        const p = paletteOklab[id];
        const d =
          (L - p[0]) * (L - p[0]) +
          (A - p[1]) * (A - p[1]) +
          (B - p[2]) * (B - p[2]);
        if (d < bestD) {
          bestD = d;
          best = id;
        }
      }
      if (best >= 0) out[gy * cols + gx] = best;
    }
  }
  return out;
}

// Keep nudges strictly inside the flat bead core (0.15 + 0.18 = 0.33 < 0.40 disc radius)
// so a nudge never drifts onto anti-aliased bead rims.
const PHASE_NUDGES: readonly (readonly [number, number])[] = [
  [0, 0],
  [-0.15, 0],
  [0.15, 0],
  [0, -0.15],
  [0, 0.15],
];

function anchorMatchScore(
  candidate: readonly number[],
  reference: readonly number[],
  suspectMask: Uint8Array | undefined,
  allowedList: readonly number[] | undefined,
): { score: number; anchorCount: number } {
  const n = Math.min(candidate.length, reference.length);
  let occAnchors = 0;
  let occHits = 0;
  let emptyAnchors = 0;
  let emptyHits = 0;

  for (let i = 0; i < n; i++) {
    if (suspectMask && suspectMask[i]) continue;
    const refId = reference[i];
    const candId = candidate[i];
    if (refId >= 0) {
      occAnchors++;
      if (candId >= 0) {
        const expected =
          allowedList && allowedList.length
            ? nearestAllowedId(refId, allowedList)
            : refId;
        const d = Math.sqrt(
          oklabDistSq(paletteOklab[candId], paletteOklab[expected]),
        );
        if (candId === expected) occHits += 1;
        else if (d < 0.16) occHits += 0.85 - d * 2;
      }
    } else {
      emptyAnchors++;
      if (candId < 0) emptyHits++;
    }
  }

  const totalAnchors = occAnchors + emptyAnchors;
  if (totalAnchors === 0) return { score: 1, anchorCount: 0 };
  if (occAnchors === 0) {
    return { score: emptyHits / emptyAnchors, anchorCount: emptyAnchors };
  }
  const occRate = occHits / occAnchors;
  const emptyRate = emptyAnchors > 0 ? emptyHits / emptyAnchors : occRate;
  const score =
    emptyAnchors > 0 ? occRate * 0.72 + emptyRate * 0.28 : occRate;
  return { score, anchorCount: totalAnchors };
}

export function sampleImageData(
  rawRgba: Uint8ClampedArray,
  width: number,
  height: number,
  cols: number,
  rows: number,
  allowed: Set<number> | undefined,
  options: SampleLatticeOptions = {},
): number[] {
  const data = new Uint8ClampedArray(rawRgba);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 255) continue;
    const alpha = data[i + 3] / 255;
    for (let c = i; c < i + 3; c++) data[c] = 255 + (data[c] - 255) * alpha;
    data[i + 3] = 255;
  }

  const cellEstimate = Math.min(
    width / Math.max(1, cols),
    height / Math.max(1, rows),
  );
  const minMargin = Math.max(2, Math.round(Math.min(SIDE, cellEstimate) * 0.5));

  const allowAlign = options.alignToReference !== false;
  let refBox: SubjectGridBox | null = null;
  if (allowAlign) {
    if (options.referenceSubjectBox !== undefined) {
      refBox = options.referenceSubjectBox;
    } else if (options.referenceGrid && !options.localOverflow) {
      let refBeads = 0;
      for (let i = 0; i < cols * rows && i < options.referenceGrid.length; i++) {
        if (options.referenceGrid[i] >= 0) refBeads++;
      }
      if (refBeads >= 16) {
        refBox = computeSubjectGridBox(options.referenceGrid, cols, rows);
      }
    }
  }

  const fullBox: SubjectGridBox = {
    minCol: 0,
    minRow: 0,
    maxCol: cols - 1,
    maxRow: rows - 1,
  };

  let targetBox = fullBox;
  let trimmed: AutoTrimResult;

  const isInteriorSubject =
    !!refBox &&
    (refBox.minCol > 0 ||
      refBox.maxCol < cols - 1 ||
      refBox.minRow > 0 ||
      refBox.maxRow < rows - 1);

  if (isInteriorSubject && refBox) {
    const subCols = Math.max(1, refBox.maxCol - refBox.minCol + 1);
    const subRows = Math.max(1, refBox.maxRow - refBox.minRow + 1);
    const subAspect = subCols / subRows;
    const subTrim = autoTrimWhiteMargin(data, width, height, {
      minMargin,
      targetAspect: subAspect,
    });
    const fgAspect = subTrim.width / Math.max(1, subTrim.height);
    if (
      subTrim.trimmed &&
      Math.abs(Math.log(fgAspect / subAspect)) <= 0.6
    ) {
      trimmed = subTrim;
      targetBox = refBox;
    } else {
      trimmed = autoTrimWhiteMargin(data, width, height, {
        minMargin,
        targetAspect: cols / Math.max(1, rows),
      });
    }
  } else {
    trimmed = autoTrimWhiteMargin(data, width, height, {
      minMargin,
      targetAspect: cols / Math.max(1, rows),
    });
  }

  const baseSample = sampleSubGridAtOffset(
    trimmed.rgba,
    trimmed.width,
    trimmed.height,
    cols,
    rows,
    targetBox,
    allowed,
    0,
    0,
  );

  if (
    !allowAlign ||
    options.enablePhaseNudge === false ||
    !options.referenceGrid ||
    options.localOverflow
  ) {
    return baseSample;
  }

  const allowedList = allowed ? [...allowed] : undefined;
  const zeroEval = anchorMatchScore(
    baseSample,
    options.referenceGrid,
    options.suspectMask,
    allowedList,
  );
  if (zeroEval.anchorCount < 8 || zeroEval.score >= 0.85) {
    return baseSample;
  }

  const baseColors = countDistinctColors(baseSample);
  let bestGrid = baseSample;
  let bestScore = zeroEval.score;
  for (let k = 1; k < PHASE_NUDGES.length; k++) {
    const [dx, dy] = PHASE_NUDGES[k];
    const nudged = sampleSubGridAtOffset(
      trimmed.rgba,
      trimmed.width,
      trimmed.height,
      cols,
      rows,
      targetBox,
      allowed,
      dx,
      dy,
    );
    if (countDistinctColors(nudged) > baseColors) continue;
    const { score } = anchorMatchScore(
      nudged,
      options.referenceGrid,
      options.suspectMask,
      allowedList,
    );
    if (score > bestScore + 0.06) {
      bestScore = score;
      bestGrid = nudged;
    }
  }
  return bestGrid;
}

export function sampleModelImageWithAutoLattice(
  img: HTMLImageElement,
  cols: number,
  rows: number,
  allowed?: Set<number>,
  options?: SampleLatticeOptions,
): number[] {
  const rawW = img.naturalWidth || img.width || cols * SIDE;
  const rawH = img.naturalHeight || img.height || rows * SIDE;
  const pixels = readImagePixels(img, rawW, rawH, {
    maxEdge: 2048,
    imageSmoothingEnabled: true,
  });
  if (!pixels) return new Array(cols * rows).fill(-1);
  return sampleImageData(
    pixels.rgba,
    pixels.width,
    pixels.height,
    cols,
    rows,
    allowed,
    options,
  );
}

function borderFillOf(
  grid: readonly number[],
  cols: number,
  rows: number,
): number {
  if (cols <= 0 || rows <= 0) return 0;
  let total = 0;
  let covered = 0;
  for (let x = 0; x < cols; x++) {
    total += 2;
    if (grid[x] >= 0) covered++;
    if (grid[(rows - 1) * cols + x] >= 0) covered++;
  }
  for (let y = 1; y < rows - 1; y++) {
    total += 2;
    if (grid[y * cols] >= 0) covered++;
    if (grid[y * cols + cols - 1] >= 0) covered++;
  }
  return total ? covered / total : 0;
}

function quadrantDensityOf(
  grid: readonly number[],
  cols: number,
  rows: number,
): number[] {
  const occupied = [0, 0, 0, 0];
  const counts = [0, 0, 0, 0];
  const midX = Math.ceil(cols / 2);
  const midY = Math.ceil(rows / 2);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const k = (y < midY ? 0 : 2) + (x < midX ? 0 : 1);
      counts[k]++;
      if (grid[y * cols + x] >= 0) occupied[k]++;
    }
  }
  return occupied.map((v, i) => (counts[i] ? v / counts[i] : 0));
}

function occupancyBoundingBox(
  grid: readonly number[],
  cols: number,
  rows: number,
): { x0: number; y0: number; x1: number; y1: number } | null {
  let minX = cols;
  let minY = rows;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (grid[y * cols + x] < 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return {
    x0: minX / cols,
    y0: minY / rows,
    x1: (maxX + 1) / cols,
    y1: (maxY + 1) / rows,
  };
}

function boxIoU(
  a: { x0: number; y0: number; x1: number; y1: number } | null,
  b: { x0: number; y0: number; x1: number; y1: number } | null,
): number {
  if (!a || !b) return 0;
  const ix0 = Math.max(a.x0, b.x0);
  const iy0 = Math.max(a.y0, b.y0);
  const ix1 = Math.min(a.x1, b.x1);
  const iy1 = Math.min(a.y1, b.y1);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  const areaA = Math.max(0, a.x1 - a.x0) * Math.max(0, a.y1 - a.y0);
  const areaB = Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
  const union = areaA + areaB - inter;
  return union > 1e-9 ? inter / union : 0;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 1e-9 && nb <= 1e-9) return 1;
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  return dot / Math.sqrt(na * nb);
}

type EvalContext = {
  allowedColorCount?: number;
  checkSpatial: boolean;
};

function candidateIsPlausible(
  grid: readonly number[],
  reference: readonly number[],
  cols: number,
  rows: number,
  context: EvalContext,
): boolean {
  const n = cols * rows;
  if (n <= 0) return false;
  let mine = 0;
  const colors = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (grid[i] >= 0) {
      mine++;
      colors.add(grid[i]);
    }
  }
  if (mine < 4) return false;
  const fill = mine / n;
  if (fill < 0.03 || fill > 0.96) return false;

  let refBeads = 0;
  const refColors = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (reference[i] >= 0) {
      refBeads++;
      refColors.add(reference[i]);
    }
  }
  if (
    refColors.size >= 3 &&
    context.allowedColorCount !== 1 &&
    colors.size <= 1
  ) {
    return false;
  }
  if (context.checkSpatial && refBeads >= 16) {
    const quadSim = cosineSimilarity(
      quadrantDensityOf(grid, cols, rows),
      quadrantDensityOf(reference, cols, rows),
    );
    const boxOverlap = boxIoU(
      occupancyBoundingBox(grid, cols, rows),
      occupancyBoundingBox(reference, cols, rows),
    );
    if (Math.max(quadSim, boxOverlap) < 0.45) return false;
  }
  return true;
}

type Scored = {
  grid: number[];
  score: number;
  colors: number;
  beads: number;
  anchorScore: number;
};

function effectiveMaxColorsFor(input: RepairInput): number {
  if (input.maxColors !== undefined) return input.maxColors;
  if (input.allowedPaletteIds && input.allowedPaletteIds.length > 0) {
    return input.allowedPaletteIds.length;
  }
  return 16;
}

function countDistinctColors(grid: readonly number[]): number {
  const s = new Set<number>();
  for (const v of grid) if (v >= 0) s.add(v);
  return s.size;
}

// Score one sampled candidate.
function evaluate(
  raw: readonly number[],
  input: RepairInput,
  cols: number,
  rows: number,
  context: EvalContext,
  scope: RepairScope,
): Scored | null {
  const cleaned = repairScannedGrid(raw, cols, rows, paletteOklab, {
    maxColors: effectiveMaxColorsFor(input),
    strictMaxColors: input.maxColors !== undefined,
    fillNeighbours: 5,
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });

  if (scope === "local_guarded" && input.suspectMask) {
    const { score: anchorScore, anchorCount } = anchorMatchScore(
      cleaned.grid,
      input.grid,
      input.suspectMask,
      input.allowedPaletteIds,
    );
    // Reject hallucinated or completely off-pose draws before fusing into the
    // suspect mask, so high-confidence anchors also validate candidate quality.
    if (anchorCount >= 8 && anchorScore < 0.45) {
      return null;
    }
    const fused = enforceProtectedCells(cleaned.grid, {
      baseGrid: input.grid,
      cols,
      rows,
      suspectMask: input.suspectMask,
      repairScope: "local_guarded",
      manualEmptyCells: input.manualEmptyCells,
      manualAnchors: input.manualAnchors,
    });
    if (!candidateIsPlausible(fused, input.grid, cols, rows, context)) {
      return null;
    }
    const score = craftScore(fused, cols, rows);
    return {
      grid: fused,
      score: score.total,
      colors: countDistinctColors(fused),
      beads: score.beads,
      anchorScore,
    };
  }

  const guardedFull = enforceProtectedCells(cleaned.grid, {
    baseGrid: input.grid,
    cols,
    rows,
    repairScope: "full_redraw",
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });
  if (!candidateIsPlausible(guardedFull, input.grid, cols, rows, context)) {
    return null;
  }
  const score = craftScore(guardedFull, cols, rows);
  return {
    grid: guardedFull,
    score: score.total,
    colors: countDistinctColors(guardedFull),
    beads: score.beads,
    anchorScore: 1,
  };
}

// The local-only repair, used as the fallback and as a zero-network action.
export function localRepair(input: RepairInput): RepairOutcome {
  const before = craftScore(input.grid, input.cols, input.rows);
  const constrained = remapGridToAllowed(input.grid, input.allowedPaletteIds);
  const repaired = repairScannedGrid(
    constrained,
    input.cols,
    input.rows,
    paletteOklab,
    {
      maxColors: effectiveMaxColorsFor(input),
      strictMaxColors: input.maxColors !== undefined,
      fillNeighbours: 5,
      suspectMask: input.suspectMask,
      repairScope: input.repairScope,
      manualEmptyCells: input.manualEmptyCells,
      manualAnchors: input.manualAnchors,
    },
  );
  // Post-condition guard runs AFTER both `remapGridToAllowed` and `maxColors`
  // folding so locked high-confidence cells (in `local_guarded`) and manual
  // empty/colour anchors (in every mode) are 100% preserved.
  const finalGrid = enforceProtectedCells(repaired.grid, {
    baseGrid: input.grid,
    cols: input.cols,
    rows: input.rows,
    suspectMask: input.suspectMask,
    repairScope: input.repairScope,
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });
  const after = craftScore(finalGrid, input.cols, input.rows);
  const lockedConflicts = detectLockedPaletteConflicts(
    input.manualAnchors,
    input.allowedPaletteIds,
  );
  return {
    grid: finalGrid,
    image: "",
    scoreBefore: before.total,
    scoreAfter: after.total,
    colors: countDistinctColors(finalGrid),
    beads: after.beads,
    candidates: 0,
    fellBack: false,
    changedCells: diffGridCells(input.grid, finalGrid),
    ...(lockedConflicts.count > 0 ? { lockedConflicts } : {}),
  };
}

export type GridFromImagesOptions = RepairInput & {
  // Baseline the model has to beat. Defaults to scoring `input.grid`.
  baselineScore?: number;
  // Why the model call failed, when it did.
  failureReason?: string;
};

// Turn one or more model images into the best board grid available.
export async function gridFromRepairedImages(
  images: readonly string[],
  input: GridFromImagesOptions,
): Promise<RepairOutcome> {
  const cols = input.cols;
  const rows = input.rows;
  const scope: RepairScope =
    input.repairScope ?? (input.suspectMask ? "local_guarded" : "full_redraw");
  const allowed =
    input.allowedPaletteIds && input.allowedPaletteIds.length > 0
      ? new Set(input.allowedPaletteIds)
      : undefined;
  const before = craftScore(input.grid, cols, rows);
  const local = localRepair({ ...input, repairScope: "full_redraw" });
  const baseline =
    input.baselineScore ?? Math.max(before.total, local.scoreAfter);

  const lockedConflicts = detectLockedPaletteConflicts(
    input.manualAnchors,
    input.allowedPaletteIds,
  );
  const conflictField = lockedConflicts.count > 0 ? { lockedConflicts } : {};
  const protectCopy = (cand: readonly number[]) =>
    enforceProtectedCells(cand, {
      baseGrid: input.grid,
      cols,
      rows,
      suspectMask: input.suspectMask,
      repairScope: scope,
      manualEmptyCells: input.manualEmptyCells,
      manualAnchors: input.manualAnchors,
    });

  if (scope === "local_guarded" && input.suspectMask) {
    let suspectCount = 0;
    for (let i = 0; i < cols * rows && i < input.suspectMask.length; i++) {
      if (input.suspectMask[i]) suspectCount++;
    }
    if (suspectCount === 0) {
      const copy = protectCopy(input.grid);
      const copyScore = craftScore(copy, cols, rows);
      return {
        grid: copy,
        image: "",
        scoreBefore: before.total,
        scoreAfter: copyScore.total,
        colors: countDistinctColors(copy),
        beads: copyScore.beads,
        candidates: images.filter(Boolean).length,
        fellBack: true,
        changedCells: diffGridCells(input.grid, copy),
        reason:
          input.failureReason ??
          "当前没有待修复的可疑格，已保留高置信原稿；如需整盘重绘请切换「全图重绘」",
        ...conflictField,
      };
    }
  }

  let refBeads = 0;
  for (let i = 0; i < cols * rows; i++) {
    if (input.grid[i] >= 0) refBeads++;
  }
  const refFill = cols * rows ? refBeads / (cols * rows) : 0;
  const refBorderFill = borderFillOf(input.grid, cols, rows);
  const localOverflow =
    input.baselineScore === undefined &&
    (refFill > 0.85 ||
      (cols >= 6 && rows >= 6 && refBorderFill > 0.35));
  const context: EvalContext = {
    allowedColorCount: allowed?.size,
    checkSpatial: !localOverflow,
  };

  let best: Scored | null = null;
  let bestImage = "";
  let candidates = 0;

  for (const image of images) {
    if (!image) continue;
    candidates++;
    let img: HTMLImageElement;
    try {
      img = await loadImage(image);
    } catch {
      throw Error("部分候选图无法解码，已保留当前稿。");
    }
    const raw = sampleModelImageWithAutoLattice(img, cols, rows, allowed, {
      referenceGrid: input.grid,
      referenceSubjectBox: input.referenceSubjectBox,
      suspectMask: input.suspectMask,
      localOverflow,
      alignToReference: input.alignToReference,
      enablePhaseNudge: input.enablePhaseNudge,
    });
    const result = evaluate(raw, input, cols, rows, context, scope);
    if (
      result &&
      (!best ||
        result.score + result.anchorScore * 4 >
          best.score + best.anchorScore * 4)
    ) {
      best = result;
      bestImage = image;
    }
  }

  if (!best) {
    const safeCopy =
      scope === "local_guarded" ? protectCopy(input.grid) : local.grid;
    const safeAfter = craftScore(safeCopy, cols, rows);
    return {
      grid: safeCopy,
      image: "",
      scoreBefore: before.total,
      scoreAfter: safeAfter.total,
      colors: countDistinctColors(safeCopy),
      beads: safeAfter.beads,
      candidates,
      fellBack: true,
      changedCells: diffGridCells(input.grid, safeCopy),
      reason:
        input.failureReason ??
        (candidates
          ? "AI 返回的图纸与实拍高置信锚点差距过大，已保留本地识别结果"
          : "AI 修图没有返回可用图片，已保留本地识别结果"),
      ...conflictField,
    };
  }

  if (scope === "local_guarded") {
    const guardedBest = protectCopy(best.grid);
    const changedCells = diffGridCells(input.grid, guardedBest);
    if (changedCells.length === 0) {
      const kept = protectCopy(input.grid);
      return {
        grid: kept,
        image: "",
        scoreBefore: before.total,
        scoreAfter: before.total,
        colors: countDistinctColors(kept),
        beads: before.beads,
        candidates,
        fellBack: true,
        changedCells: [],
        reason:
          input.failureReason ??
          "AI 局部精修未发现需要改动的可疑格，已保留本地豆稿",
        ...conflictField,
      };
    }
    const guardedScore = craftScore(guardedBest, cols, rows);
    if (input.baselineScore !== 0 && guardedScore.total < before.total - 4) {
      const kept = protectCopy(input.grid);
      return {
        grid: kept,
        image: "",
        scoreBefore: before.total,
        scoreAfter: before.total,
        colors: countDistinctColors(kept),
        beads: before.beads,
        candidates,
        fellBack: true,
        changedCells: [],
        reason:
          input.failureReason ??
          "AI 局部精修后结构整齐度下降，已保留本地识别结果",
        ...conflictField,
      };
    }
    return {
      grid: guardedBest,
      image: bestImage,
      scoreBefore: before.total,
      scoreAfter: guardedScore.total,
      colors: countDistinctColors(guardedBest),
      beads: guardedScore.beads,
      candidates,
      fellBack: false,
      changedCells,
      ...conflictField,
    };
  }

  const totalCells = cols * rows;
  const guardedFullBest = protectCopy(best.grid);
  const fullScore = craftScore(guardedFullBest, cols, rows);
  const candFill = totalCells ? fullScore.beads / totalCells : 0;
  const candBorderFill = borderFillOf(guardedFullBest, cols, rows);
  const bypassBaseline =
    localOverflow &&
    (candBorderFill < refBorderFill * 0.6 ||
      (candFill <= 0.8 && (candFill < refFill || candFill <= 0.5)));

  if (!bypassBaseline && fullScore.total <= baseline) {
    return {
      ...local,
      scoreBefore: before.total,
      candidates,
      fellBack: true,
      changedCells: diffGridCells(input.grid, local.grid),
      reason:
        input.failureReason ??
        "AI 修图结果未超过本地基准，已保留本地豆稿",
      ...conflictField,
    };
  }

  return {
    grid: guardedFullBest,
    image: bestImage,
    scoreBefore: before.total,
    scoreAfter: fullScore.total,
    colors: countDistinctColors(guardedFullBest),
    beads: fullScore.beads,
    candidates,
    fellBack: false,
    changedCells: diffGridCells(input.grid, guardedFullBest),
    ...conflictField,
  };
}

// Apply validated sparse 1-based VLM coordinate patches onto the current grid.
export function applyGridPatches(
  patches: readonly GridPatchItem[],
  input: {
    cols: number;
    rows: number;
    grid: readonly number[];
    allowedPaletteIds?: readonly number[];
    suspectMask?: Uint8Array;
    repairScope?: RepairScope;
    manualEmptyCells?: readonly number[];
    manualAnchors?: readonly ProtectedAnchor[];
  },
): RepairOutcome & {
  appliedCount: number;
  skippedLocked: number;
  skippedInvalid: number;
} {
  const { cols, rows } = input;
  const n = cols * rows;
  const scope: RepairScope = input.repairScope ?? "local_guarded";
  const allowedSet =
    input.allowedPaletteIds && input.allowedPaletteIds.length > 0
      ? new Set(input.allowedPaletteIds)
      : null;

  const manualLockedSet = new Set<number>();
  if (input.manualEmptyCells) {
    for (const idx of input.manualEmptyCells) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        manualLockedSet.add(idx);
      }
    }
  }
  if (input.manualAnchors) {
    for (const a of input.manualAnchors) {
      if (a && Number.isInteger(a.cellIndex) && a.cellIndex >= 0 && a.cellIndex < n) {
        manualLockedSet.add(a.cellIndex);
      }
    }
  }

  const next = Array.from(input.grid, (v) => (v >= 0 ? v : -1));
  let appliedCount = 0;
  let skippedLocked = 0;
  let skippedInvalid = 0;

  for (const item of patches) {
    if (!item || !Number.isInteger(item.col) || !Number.isInteger(item.row)) {
      skippedInvalid++;
      continue;
    }
    if (item.col < 1 || item.col > cols || item.row < 1 || item.row > rows) {
      skippedInvalid++;
      continue;
    }
    const idx = (item.row - 1) * cols + (item.col - 1);
    if (
      manualLockedSet.has(idx) ||
      (scope === "local_guarded" &&
        input.suspectMask &&
        idx < input.suspectMask.length &&
        input.suspectMask[idx] === 0)
    ) {
      skippedLocked++;
      continue;
    }

    let nextId = -1;
    // The gateway canonicalises explicit EMPTY to null. A missing field
    // or blank string is never an erasure.
    const rawCode = item.mardCode === null ? "EMPTY" :
      typeof item.mardCode === "string" ? item.mardCode.trim().toUpperCase() : "";
    if (rawCode === "EMPTY") {
      nextId = -1;
    } else {
      const pid = paletteCodes.indexOf(rawCode);
      if (pid < 0 || (allowedSet && !allowedSet.has(pid))) {
        skippedInvalid++;
        continue;
      }
      nextId = pid;
    }

    next[idx] = nextId;
    appliedCount++;
  }

  const guardedNext = enforceProtectedCells(next, {
    baseGrid: input.grid,
    cols,
    rows,
    suspectMask: input.suspectMask,
    repairScope: scope,
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });
  const baseGuarded = enforceProtectedCells(input.grid, {
    baseGrid: input.grid,
    cols,
    rows,
    suspectMask: input.suspectMask,
    repairScope: scope,
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });

  const before = craftScore(baseGuarded, cols, rows);
  const after = craftScore(guardedNext, cols, rows);
  const changedCells = diffGridCells(baseGuarded, guardedNext);
  const lockedConflicts = detectLockedPaletteConflicts(
    input.manualAnchors,
    input.allowedPaletteIds,
  );
  const conflictField = lockedConflicts.count > 0 ? { lockedConflicts } : {};

  if (changedCells.length === 0) {
    return {
      grid: baseGuarded,
      image: "",
      scoreBefore: before.total,
      scoreAfter: before.total,
      colors: countDistinctColors(baseGuarded),
      beads: before.beads,
      candidates: 1,
      fellBack: true,
      changedCells: [],
      appliedCount,
      skippedLocked,
      skippedInvalid,
      reason:
        patches.length > 0 && skippedLocked > 0 && appliedCount === 0
          ? "AI 建议的坐标均位于已锁定的高置信格内，已保护原稿未改动；如需全盘放开可切「全图重绘」"
          : "AI 未发现需修改的可疑格，已保留当前豆稿",
      ...conflictField,
    };
  }

  return {
    grid: guardedNext,
    image: "",
    scoreBefore: before.total,
    scoreAfter: after.total,
    colors: countDistinctColors(guardedNext),
    beads: after.beads,
    candidates: 1,
    fellBack: false,
    changedCells,
    appliedCount,
    skippedLocked,
    skippedInvalid,
    ...conflictField,
  };
}

// Compute non-overlapping 1-based ruler ticks for a given cell pixel pitch.
export function computeRulerTicks(
  total: number,
  cellPx: number,
  minGapPx = 22,
): number[] {
  const n = Math.max(0, Math.floor(total));
  if (n <= 0) return [];
  if (n === 1) return [1];
  const pitch = Math.max(1, cellPx);
  const steps = [1, 2, 5, 10, 20];
  let step = 20;
  for (const s of steps) {
    if (s * pitch >= minGapPx) {
      step = s;
      break;
    }
  }
  const ticks: number[] = [1];
  for (let t = step; t < n; t += step) {
    if (t <= 1) continue;
    const prev = ticks[ticks.length - 1];
    if ((t - prev) * pitch >= Math.min(16, minGapPx * 0.72)) {
      ticks.push(t);
    }
  }
  const last = ticks[ticks.length - 1];
  if (last !== n) {
    if ((n - last) * pitch < 16 && ticks.length > 1) {
      ticks[ticks.length - 1] = n;
    } else if ((n - last) * pitch >= 12) {
      ticks.push(n);
    }
  }
  return ticks;
}

// Render a 1:1 aligned pair of ruler-annotated images (`<= 1024px` max edge)
// for `POST /api/studio/patch`:
//   1. `warpedImage`: rectified photo + grid lines + 1..cols / 1..rows rulers
//   2. `draftImage` : current bead draft + cyan boxes on suspect cells + rulers
export async function renderPatchReferencePair(input: {
  warpedUrl: string;
  grid: readonly number[];
  cols: number;
  rows: number;
  suspectMask?: Uint8Array;
}): Promise<{ warpedImage: string; draftImage: string }> {
  const { warpedUrl, grid, cols, rows, suspectMask } = input;
  const img = await loadImage(warpedUrl);
  const pad = 26;
  const maxInner = 1024 - pad * 2;
  const cellPx = Math.max(
    6,
    Math.min(18, Math.floor(maxInner / Math.max(1, cols, rows))),
  );
  const innerW = cols * cellPx;
  const innerH = rows * cellPx;
  const totalW = innerW + pad * 2;
  const totalH = innerH + pad * 2;

  const drawAxesAndGrid = (
    ctx: CanvasRenderingContext2D,
    strongSuspect: boolean,
  ) => {
    ctx.fillStyle = "#f4f6f9";
    ctx.fillRect(0, 0, totalW, pad);
    ctx.fillRect(0, totalH - pad, totalW, pad);
    ctx.fillRect(0, 0, pad, totalH);
    ctx.fillRect(totalW - pad, 0, pad, totalH);

    // Minor and major 5/10 grid lines
    for (let c = 0; c <= cols; c++) {
      const x = pad + c * cellPx + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, pad);
      ctx.lineTo(x, pad + innerH);
      if (c % 10 === 0) {
        ctx.strokeStyle = "rgba(201, 42, 42, 0.72)";
        ctx.lineWidth = 1.4;
      } else if (c % 5 === 0) {
        ctx.strokeStyle = "rgba(217, 72, 15, 0.55)";
        ctx.lineWidth = 1.1;
      } else {
        ctx.strokeStyle = "rgba(20, 40, 70, 0.22)";
        ctx.lineWidth = 0.75;
      }
      ctx.stroke();
    }
    for (let r = 0; r <= rows; r++) {
      const y = pad + r * cellPx + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad, y);
      ctx.lineTo(pad + innerW, y);
      if (r % 10 === 0) {
        ctx.strokeStyle = "rgba(201, 42, 42, 0.72)";
        ctx.lineWidth = 1.4;
      } else if (r % 5 === 0) {
        ctx.strokeStyle = "rgba(217, 72, 15, 0.55)";
        ctx.lineWidth = 1.1;
      } else {
        ctx.strokeStyle = "rgba(20, 40, 70, 0.22)";
        ctx.lineWidth = 0.75;
      }
      ctx.stroke();
    }

    if (strongSuspect && suspectMask) {
      ctx.strokeStyle = "#00d4b2";
      ctx.lineWidth = Math.max(1.4, cellPx * 0.14);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (!suspectMask[r * cols + c]) continue;
          ctx.strokeRect(
            pad + c * cellPx + 1,
            pad + r * cellPx + 1,
            Math.max(2, cellPx - 2),
            Math.max(2, cellPx - 2),
          );
        }
      }
    }

    // 1-based ruler labels (collision-safe spacing)
    const colTicks = computeRulerTicks(cols, cellPx);
    const rowTicks = computeRulerTicks(rows, cellPx);
    ctx.fillStyle = "#1d2939";
    ctx.font = "600 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const c of colTicks) {
      const cx = pad + (c - 0.5) * cellPx;
      ctx.fillText(String(c), cx, pad * 0.5);
      ctx.fillText(String(c), cx, totalH - pad * 0.5);
    }
    for (const r of rowTicks) {
      const cy = pad + (r - 0.5) * cellPx;
      ctx.fillText(String(r), pad * 0.5, cy);
      ctx.fillText(String(r), totalW - pad * 0.5, cy);
    }
  };

  const c1 = document.createElement("canvas");
  c1.width = totalW;
  c1.height = totalH;
  const ctx1 = c1.getContext("2d");

  const c2 = document.createElement("canvas");
  c2.width = totalW;
  c2.height = totalH;
  const ctx2 = c2.getContext("2d");

  if (!ctx1 || !ctx2) {
    return { warpedImage: warpedUrl, draftImage: warpedUrl };
  }

  ctx1.fillStyle = "#ffffff";
  ctx1.fillRect(0, 0, totalW, totalH);
  ctx1.drawImage(img, pad, pad, innerW, innerH);
  drawAxesAndGrid(ctx1, false);

  ctx2.fillStyle = "#ffffff";
  ctx2.fillRect(0, 0, totalW, totalH);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const id = grid[r * cols + c] ?? -1;
      ctx2.fillStyle = id >= 0 ? (paletteHex[id] ?? "#888888") : "#ffffff";
      ctx2.fillRect(pad + c * cellPx, pad + r * cellPx, cellPx, cellPx);
    }
  }
  drawAxesAndGrid(ctx2, true);

  return {
    warpedImage: c1.toDataURL("image/jpeg", 0.9),
    draftImage: c2.toDataURL("image/png"),
  };
}

// Build the request body for the gateway.
export function repairRequest(
  prompt: CraftPrompt,
  warped: string,
  options: { flatten?: boolean } = {},
) {
  return {
    prompt: options.flatten
      ? `${prompt.affirmative}避免出现：${prompt.negative}`
      : prompt.affirmative,
    negativePrompt: options.flatten ? undefined : prompt.negative,
    strength: prompt.strength,
    image: warped,
    confirm: true,
  };
}
