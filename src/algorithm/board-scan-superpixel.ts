// Isomorphic zero-DOM superpixel workbench, geometric quality gates, and
// 5x7 ASCII pixel-font rasterizer shared by Node server/pipeline.mjs and Studio.
import {
  ciede2000Lab,
  paletteCieLab,
  paletteCodes,
  paletteHex,
  paletteOklab,
  paletteRgb,
  rgbToCieLab,
  rgbToOklab,
} from "./color";
import {
  alignLatticePhase,
  extractBoardFeatures,
  resolveBoardGrid,
  shouldAcceptLatticeCalibration,
  type AnchorCalibration,
  type BoardScanBackgroundType,
  type BoardScanKind,
  type BoardScanOptions,
  type CellFeature,
  type DominantColorPrior,
} from "./board-scan";
import {
  buildGainField,
  estimateBoardRef,
  estimateNeutralWhiteBalance,
  labDist,
  normalizeDynamicLevels,
  priorPaletteIds,
  solve3,
} from "./board-scan-lighting";
import {
  assertBoardSize,
  cellTouchesNormalizedRegions,
  pointInNormalizedRegions,
} from "./board-scan-shared";
import {
  buildSuspectMask,
  craftScore,
  diffGridCells,
  enforceProtectedCells,
  type ProtectedAnchor,
} from "./draft-repair";

export type NormalizedRegion = readonly [number, number, number, number];

export type SwatchCandidate = {
  paletteId: number;
  code: string;
  hex: string;
  rgb: [number, number, number];
  dist: number;
};

export type SuperpixelCluster = {
  clusterId: number;
  cellCount: number;
  touchBorder: boolean;
  inIgnoreOrWatermark: number;
  isHighContrastAccent: boolean;
  zone: string;
  sampleRgb: [number, number, number];
  sampleHex: string;
  calibratedRgb: [number, number, number];
  calibratedHex: string;
  calibratedLab: [number, number, number];
  initialPaletteId: number;
  initialCode: string;
  topCandidates: SwatchCandidate[];
  cellIndices: number[];
  mergedFrom?: number[];
};

export type PhotometricGateResult = {
  accepted: boolean;
  aspectDrift: number;
  edgeCorr: number;
  tilePassRatio: number;
  pitchDrift: number;
  phaseDriftCells: number;
  silhouetteIoU: number;
  reason: string | null;
  resampledRgba: Uint8ClampedArray;
  width: number;
  height: number;
};

export type SuperpixelWorkbenchOptions = {
  scanKind?: BoardScanKind;
  emptySensitivity?: number;
  shadingCompensation?: boolean;
  maxColors?: number;
  allowedPaletteIds?: readonly number[];
  preselectedPaletteIds?: readonly number[];
  estimatedColorCount?: number;
  backgroundType?: BoardScanBackgroundType;
  subjectBox?: NormalizedRegion;
  ignoreRegions?: readonly NormalizedRegion[];
  watermarkRegions?: readonly NormalizedRegion[];
  glareRegions?: readonly NormalizedRegion[];
  dominantColors?: readonly DominantColorPrior[];
  lightingCast?: {
    kind?: string;
    aOffset?: number;
    bOffset?: number;
    note?: string;
  } | null;
  baseGrid?: readonly number[];
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
};

export type SuperpixelWorkbenchResult = {
  cols: number;
  rows: number;
  alignedRgba: Uint8ClampedArray;
  alignedWidth: number;
  alignedHeight: number;
  cellPx: number;
  latticeAccepted: boolean;
  ignoredCellsCleared: number;
  effectiveEmptySeeds: number[];
  features: CellFeature[];
  lowConfidenceCells: number[];
  step3Grid: number[];
  clusters: SuperpixelCluster[];
  workbenchRgba: Uint8ClampedArray;
  workbenchWidth: number;
  workbenchHeight: number;
};

export type ClusterMergeSpec = {
  clusterIds: number[];
  mardCode: string;
  reason?: string;
};

export type ClusterAssignSpec = {
  clusterId: number;
  mardCode: string;
};

export type FocusWindowSpec = {
  colStart: number; // 1-based inclusive
  rowStart: number; // 1-based inclusive
  cols: number;
  rows: number;
  reason?: string;
};

export type ClusterDecisionsInput = {
  emptyClusterIds?: readonly number[];
  merges?: readonly ClusterMergeSpec[];
  keepSeparate?: readonly (readonly [number, number])[];
  assignments?: readonly ClusterAssignSpec[];
  repairCells?: readonly { col: number; row: number; mardCode: string | null }[];
  uncertainCells?: readonly { col: number; row: number; reason?: string }[];
  focusWindows?: readonly FocusWindowSpec[];
  note?: string;
};

export type ClusterSummary = {
  clusterId: number;
  mardCode: string;
  paletteId: number;
  hex: string;
  cellCount: number;
  cellIndices: number[];
  topCandidates: string[];
  mergedFrom: number[];
};

export type ApplyClusterDecisionsResult = {
  grid: number[];
  clusters: ClusterSummary[];
  confirmedPaletteIds: number[];
  erasedBeadCount: number;
  mergedGroupCount: number;
  recoloredClusterCount: number;
  blockedWipeoutClusterIds: number[];
  blockedInversionClusterIds: number[];
};

export type MicroTileWindow = {
  colStart: number; // 1-based inclusive
  rowStart: number; // 1-based inclusive
  cols: number;
  rows: number;
  suspectCount: number;
  coreCount: number;
  reason: string;
};

// ---------------------------------------------------------------------------
// 5x7 crisp ASCII bitmap font (0-9, A-Z, #, :, -, ., /, %, +, >, (, ), space)
// Each glyph is 7 rows of 5-bit bitmasks (MSB = leftmost pixel, 0x10..0x01).
// ---------------------------------------------------------------------------
const GLYPH_5X7: Record<string, readonly number[]> = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  "#": [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  ":": [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  "/": [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  "%": [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  ">": [0x10, 0x08, 0x04, 0x02, 0x04, 0x08, 0x10],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
};

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function rgbToHex(rgb: readonly [number, number, number]): string {
  return (
    "#" +
    rgb
      .map((c) => clampByte(c).toString(16).padStart(2, "0"))
      .join("")
      .toLowerCase()
  );
}

function linearToSrgbByte(c: number): number {
  const v = Math.max(0, Math.min(1, c));
  const s = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return clampByte(s * 255);
}

export function oklabToRgb(
  lab: readonly [number, number, number],
): [number, number, number] {
  const [L, a, b] = lab;
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [linearToSrgbByte(r), linearToSrgbByte(g), linearToSrgbByte(bl)];
}

export function fillRectRgba(
  buf: Uint8ClampedArray,
  bufW: number,
  bufH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  rgb: readonly [number, number, number],
  alpha = 255,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(bufW, Math.floor(x + w));
  const y1 = Math.min(bufH, Math.floor(y + h));
  if (x1 <= x0 || y1 <= y0) return;
  const [r, g, b] = rgb;
  if (alpha >= 255) {
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const o = (py * bufW + px) * 4;
        buf[o] = r;
        buf[o + 1] = g;
        buf[o + 2] = b;
        buf[o + 3] = 255;
      }
    }
    return;
  }
  const a = Math.max(0, Math.min(1, alpha / 255));
  const inv = 1 - a;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const o = (py * bufW + px) * 4;
      buf[o] = clampByte(buf[o] * inv + r * a);
      buf[o + 1] = clampByte(buf[o + 1] * inv + g * a);
      buf[o + 2] = clampByte(buf[o + 2] * inv + b * a);
      buf[o + 3] = 255;
    }
  }
}

export function strokeRectRgba(
  buf: Uint8ClampedArray,
  bufW: number,
  bufH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  rgb: readonly [number, number, number],
): void {
  const t = Math.max(1, Math.round(thickness));
  fillRectRgba(buf, bufW, bufH, x, y, w, t, rgb);
  fillRectRgba(buf, bufW, bufH, x, y + h - t, w, t, rgb);
  fillRectRgba(buf, bufW, bufH, x, y, t, h, rgb);
  fillRectRgba(buf, bufW, bufH, x + w - t, y, t, h, rgb);
}

export function measurePixelText5x7(text: string, scale = 1): {
  width: number;
  height: number;
} {
  const clean = String(text || "");
  if (!clean.length) return { width: 0, height: 7 * scale };
  const s = Math.max(1, Math.floor(scale));
  return {
    width: clean.length * 6 * s - s,
    height: 7 * s,
  };
}

export function drawPixelText5x7(
  buf: Uint8ClampedArray,
  bufW: number,
  bufH: number,
  text: string,
  x: number,
  y: number,
  rgb: readonly [number, number, number],
  scale = 1,
): void {
  const s = Math.max(1, Math.floor(scale));
  const upper = String(text || "").toUpperCase();
  let cursorX = Math.round(x);
  const baseY = Math.round(y);
  for (let idx = 0; idx < upper.length; idx++) {
    const ch = upper[idx];
    const rows = GLYPH_5X7[ch] ?? GLYPH_5X7[" "];
    for (let ry = 0; ry < 7; ry++) {
      const bits = rows[ry];
      if (!bits) continue;
      for (let rx = 0; rx < 5; rx++) {
        if ((bits & (0x10 >> rx)) === 0) continue;
        fillRectRgba(
          buf,
          bufW,
          bufH,
          cursorX + rx * s,
          baseY + ry * s,
          s,
          s,
          rgb,
        );
      }
    }
    cursorX += 6 * s;
  }
}

export function resampleRgbaBilinear(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  outW: number,
  outH: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(outW * outH * 4);
  if (sw <= 0 || sh <= 0 || outW <= 0 || outH <= 0) return out;
  for (let y = 0; y < outH; y++) {
    const sy = y0 + ((y + 0.5) / outH) * rh - 0.5;
    const cy = Math.max(0, Math.min(sh - 1, sy));
    const y1 = Math.floor(cy);
    const y2 = Math.min(sh - 1, y1 + 1);
    const ty = cy - y1;
    for (let x = 0; x < outW; x++) {
      const sx = x0 + ((x + 0.5) / outW) * rw - 0.5;
      const cx = Math.max(0, Math.min(sw - 1, sx));
      const x1 = Math.floor(cx);
      const x2 = Math.min(sw - 1, x1 + 1);
      const tx = cx - x1;
      const i00 = (y1 * sw + x1) * 4;
      const i10 = (y1 * sw + x2) * 4;
      const i01 = (y2 * sw + x1) * 4;
      const i11 = (y2 * sw + x2) * 4;
      const o = (y * outW + x) * 4;
      for (let c = 0; c < 4; c++) {
        out[o + c] =
          src[i00 + c] * (1 - tx) * (1 - ty) +
          src[i10 + c] * tx * (1 - ty) +
          src[i01 + c] * (1 - tx) * ty +
          src[i11 + c] * tx * ty;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step 2 Hard Quality Gate: Photometric Cleanse Geometric Verification
// ---------------------------------------------------------------------------
export function verifyPhotometricCleanseGate(
  origRgba: Uint8ClampedArray,
  origW: number,
  origH: number,
  cleanRgba: Uint8ClampedArray,
  cleanW: number,
  cleanH: number,
  cols: number,
  rows: number,
  options: {
    scanKind?: BoardScanKind;
    subjectBox?: NormalizedRegion;
    watermarkRegions?: readonly NormalizedRegion[];
    glareRegions?: readonly NormalizedRegion[];
    ignoreRegions?: readonly NormalizedRegion[];
  } = {},
): PhotometricGateResult {
  assertBoardSize(cols, rows);
  if (
    !origRgba ||
    !cleanRgba ||
    origW < 16 ||
    origH < 16 ||
    cleanW < 16 ||
    cleanH < 16 ||
    origRgba.length < origW * origH * 4 ||
    cleanRgba.length < cleanW * cleanH * 4
  ) {
    return {
      accepted: false,
      aspectDrift: Infinity,
      edgeCorr: 0,
      tilePassRatio: 0,
      pitchDrift: Infinity,
      phaseDriftCells: Infinity,
      silhouetteIoU: 0,
      reason: "返回图像尺寸无效",
      resampledRgba: origRgba,
      width: origW,
      height: origH,
    };
  }

  const origAspect = origW / origH;
  const cleanAspect = cleanW / cleanH;
  const aspectDrift = Math.abs(Math.log(cleanAspect / origAspect));
  if (aspectDrift > 0.025) {
    return {
      accepted: false,
      aspectDrift,
      edgeCorr: 0,
      tilePassRatio: 0,
      pitchDrift: Infinity,
      phaseDriftCells: Infinity,
      silhouetteIoU: 0,
      reason: "生图长宽比偏移超限",
      resampledRgba: origRgba,
      width: origW,
      height: origH,
    };
  }

  const resampledClean =
    cleanW === origW && cleanH === origH
      ? cleanRgba
      : resampleRgbaBilinear(
          cleanRgba,
          cleanW,
          cleanH,
          0,
          0,
          cleanW,
          cleanH,
          origW,
          origH,
        );

  const maskRegions: NormalizedRegion[] = [
    ...(options.watermarkRegions ?? []),
    ...(options.glareRegions ?? []),
    ...(options.ignoreRegions ?? []),
  ];

  // 1. Block gradient correlation outside contaminated regions
  const pw = Math.min(256, origW);
  const ph = Math.min(256, origH);
  const pOrig =
    pw === origW && ph === origH
      ? origRgba
      : resampleRgbaBilinear(origRgba, origW, origH, 0, 0, origW, origH, pw, ph);
  const pClean =
    pw === origW && ph === origH
      ? resampledClean
      : resampleRgbaBilinear(
          resampledClean,
          origW,
          origH,
          0,
          0,
          origW,
          origH,
          pw,
          ph,
        );

  const lOrig = new Float32Array(pw * ph);
  const lClean = new Float32Array(pw * ph);
  for (let i = 0; i < pw * ph; i++) {
    const o = i * 4;
    lOrig[i] = rgbToOklab(pOrig[o], pOrig[o + 1], pOrig[o + 2])[0];
    lClean[i] = rgbToOklab(pClean[o], pClean[o + 1], pClean[o + 2])[0];
  }

  const gOrig = new Float32Array(pw * ph);
  const gClean = new Float32Array(pw * ph);
  const unmasked = new Uint8Array(pw * ph);
  for (let y = 1; y < ph - 1; y++) {
    for (let x = 1; x < pw - 1; x++) {
      const nx = (x + 0.5) / pw;
      const ny = (y + 0.5) / ph;
      if (pointInNormalizedRegions(nx, ny, maskRegions)) continue;
      if (options.subjectBox) {
        const [bx0, by0, bx1, by1] = options.subjectBox;
        if (
          nx < Math.min(bx0, bx1) ||
          nx > Math.max(bx0, bx1) ||
          ny < Math.min(by0, by1) ||
          ny > Math.max(by0, by1)
        ) {
          continue;
        }
      }
      const idx = y * pw + x;
      unmasked[idx] = 1;
      const dx1 = lOrig[idx + 1] - lOrig[idx - 1];
      const dy1 = lOrig[idx + pw] - lOrig[idx - pw];
      gOrig[idx] = Math.hypot(dx1, dy1);
      const dx2 = lClean[idx + 1] - lClean[idx - 1];
      const dy2 = lClean[idx + pw] - lClean[idx - pw];
      gClean[idx] = Math.hypot(dx2, dy2);
    }
  }

  const pearsonRange = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): { corr: number; count: number; std1: number; std2: number } => {
    let n = 0;
    let m1 = 0;
    let m2 = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = y * pw + x;
        if (!unmasked[idx]) continue;
        m1 += gOrig[idx];
        m2 += gClean[idx];
        n++;
      }
    }
    if (n < 12) return { corr: 0, count: n, std1: 0, std2: 0 };
    m1 /= n;
    m2 /= n;
    let cov = 0;
    let v1 = 0;
    let v2 = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = y * pw + x;
        if (!unmasked[idx]) continue;
        const d1 = gOrig[idx] - m1;
        const d2 = gClean[idx] - m2;
        cov += d1 * d2;
        v1 += d1 * d1;
        v2 += d2 * d2;
      }
    }
    const std1 = Math.sqrt(v1 / n);
    const std2 = Math.sqrt(v2 / n);
    const denom = Math.sqrt(v1 * v2);
    return {
      corr: denom > 1e-9 ? cov / denom : 0,
      count: n,
      std1,
      std2,
    };
  };

  const globalEdge = pearsonRange(1, 1, pw - 1, ph - 1);
  const edgeCorr = globalEdge.corr;
  let activeTiles = 0;
  let passedTiles = 0;
  for (let ty = 0; ty < 4; ty++) {
    const y0 = Math.max(1, Math.floor((ty * ph) / 4));
    const y1 = Math.min(ph - 1, Math.floor(((ty + 1) * ph) / 4));
    for (let tx = 0; tx < 4; tx++) {
      const x0 = Math.max(1, Math.floor((tx * pw) / 4));
      const x1 = Math.min(pw - 1, Math.floor(((tx + 1) * pw) / 4));
      const st = pearsonRange(x0, y0, x1, y1);
      if (st.count >= 16 && st.std1 > 0.006) {
        activeTiles++;
        if (st.corr >= 0.55) passedTiles++;
      }
    }
  }
  const tilePassRatio = activeTiles > 0 ? passedTiles / activeTiles : 1;

  if (
    globalEdge.std2 < globalEdge.std1 * 0.25 ||
    edgeCorr < 0.72 ||
    (activeTiles >= 4 && tilePassRatio < 0.75)
  ) {
    return {
      accepted: false,
      aspectDrift,
      edgeCorr,
      tilePassRatio,
      pitchDrift: Infinity,
      phaseDriftCells: Infinity,
      silhouetteIoU: 0,
      reason: "生图边缘构图相关性不达标，已回退原图",
      resampledRgba: origRgba,
      width: origW,
      height: origH,
    };
  }

  // 2. Lattice pitch & sub-pixel phase consistency
  const origLat = alignLatticePhase(origRgba, origW, origH, {
    expectedCols: cols,
    expectedRows: rows,
    scanKind: options.scanKind,
    subjectBox: options.subjectBox,
    ignoreRegions: maskRegions.length ? maskRegions : undefined,
  });
  const cleanLat = alignLatticePhase(resampledClean, origW, origH, {
    expectedCols: cols,
    expectedRows: rows,
    scanKind: options.scanKind,
    subjectBox: options.subjectBox,
    ignoreRegions: maskRegions.length ? maskRegions : undefined,
  });

  if (origLat.confidence > 0.12 && cleanLat.confidence <= 0.05) {
    return {
      accepted: false,
      aspectDrift,
      edgeCorr,
      tilePassRatio,
      pitchDrift: Infinity,
      phaseDriftCells: Infinity,
      silhouetteIoU: 0,
      reason: "生图丢失晶格周期特征，已回退原图",
      resampledRgba: origRgba,
      width: origW,
      height: origH,
    };
  }

  let pitchDrift = 0;
  let phaseDriftCells = 0;
  if (
    origLat.confidence > 0.12 &&
    cleanLat.confidence > 0.12 &&
    origLat.pitchX > 0 &&
    origLat.pitchY > 0
  ) {
    pitchDrift = Math.max(
      Math.abs(cleanLat.pitchX / origLat.pitchX - 1),
      Math.abs(cleanLat.pitchY / origLat.pitchY - 1),
    );
    phaseDriftCells = Math.max(
      Math.abs(cleanLat.phaseX - origLat.phaseX) / origLat.pitchX,
      Math.abs(cleanLat.phaseY - origLat.phaseY) / origLat.pitchY,
    );
    if (pitchDrift > 0.035 || phaseDriftCells > 0.32) {
      return {
        accepted: false,
        aspectDrift,
        edgeCorr,
        tilePassRatio,
        pitchDrift,
        phaseDriftCells,
        silhouetteIoU: 0,
        reason: "生图晶格节距或相位漂移超限，已回退原图",
        resampledRgba: origRgba,
        width: origW,
        height: origH,
      };
    }
  }

  // 3. Foreground occupancy silhouette IoU outside contaminated regions
  const fastPx = 16;
  const fw = cols * fastPx;
  const fh = rows * fastPx;
  const rOrig = resampleRgbaBilinear(
    origRgba,
    origW,
    origH,
    0,
    0,
    origW,
    origH,
    fw,
    fh,
  );
  const rClean = resampleRgbaBilinear(
    resampledClean,
    origW,
    origH,
    0,
    0,
    origW,
    origH,
    fw,
    fh,
  );
  const fOrig = extractBoardFeatures(rOrig, cols, rows, fastPx);
  const fClean = extractBoardFeatures(rClean, cols, rows, fastPx);
  const sOrig = resolveBoardGrid(fOrig, cols, rows, {
    scanKind: options.scanKind,
    emptySensitivity: 50,
  });
  const sClean = resolveBoardGrid(fClean, cols, rows, {
    scanKind: options.scanKind,
    emptySensitivity: 50,
  });
  let inter = 0;
  let union = 0;
  let cleanOccTotal = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const idx = j * cols + i;
      if (sClean.occupied[idx]) cleanOccTotal++;
      if (cellTouchesNormalizedRegions(i, j, cols, rows, maskRegions, 0.25)) {
        continue;
      }
      const a = sOrig.occupied[idx] === 1;
      const b = sClean.occupied[idx] === 1;
      // Do not penalize Step 2 for eliminating rim-free shadow phantoms on bare
      // pegs or recovering moulded beads (`rimGrad > 0.025`) washed out by glare.
      if (a && !b && fOrig[idx].rimGrad < 0.018) continue;
      if (!a && b && fClean[idx].rimGrad > 0.025 && fOrig[idx].wallLab[0] > 0.85) {
        continue;
      }
      if (a && b) inter++;
      if (a || b) union++;
    }
  }
  const silhouetteIoU = union > 0 ? inter / union : cleanOccTotal >= 4 ? 1 : 0;
  if (cleanOccTotal < 4 || silhouetteIoU < 0.85) {
    return {
      accepted: false,
      aspectDrift,
      edgeCorr,
      tilePassRatio,
      pitchDrift,
      phaseDriftCells,
      silhouetteIoU,
      reason: "生图前景轮廓一致性不达标，已回退原图",
      resampledRgba: origRgba,
      width: origW,
      height: origH,
    };
  }

  return {
    accepted: true,
    aspectDrift,
    edgeCorr,
    tilePassRatio,
    pitchDrift,
    phaseDriftCells,
    silhouetteIoU,
    reason: null,
    resampledRgba: resampledClean,
    width: origW,
    height: origH,
  };
}

// ---------------------------------------------------------------------------
// Step 3: Calibrated Lab + Superpixel Segmentation + Set-of-Mark Workbench
// ---------------------------------------------------------------------------
function sampleCellMedianRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cols: number,
  rows: number,
  cellPx: number,
): [number, number, number][] {
  const out: [number, number, number][] = new Array(cols * rows);
  const rIn2 = (cellPx * 0.16) ** 2;
  const rOut2 = (cellPx * 0.42) ** 2;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const cx = (i + 0.5) * cellPx;
      const cy = (j + 0.5) * cellPx;
      const x0 = Math.max(0, Math.floor(cx - cellPx * 0.44));
      const x1 = Math.min(width - 1, Math.ceil(cx + cellPx * 0.44));
      const y0 = Math.max(0, Math.floor(cy - cellPx * 0.44));
      const y1 = Math.min(height - 1, Math.ceil(cy + cellPx * 0.44));
      const samples: { r: number; g: number; b: number; l: number }[] = [];
      for (let py = y0; py <= y1; py++) {
        const dy = py + 0.5 - cy;
        for (let px = x0; px <= x1; px++) {
          const dx = px + 0.5 - cx;
          const d2 = dx * dx + dy * dy;
          if (d2 < rIn2 || d2 > rOut2) continue;
          const o = (py * width + px) * 4;
          const r = rgba[o];
          const g = rgba[o + 1];
          const b = rgba[o + 2];
          samples.push({ r, g, b, l: 0.299 * r + 0.587 * g + 0.114 * b });
        }
      }
      if (!samples.length) {
        out[j * cols + i] = [255, 255, 255];
        continue;
      }
      samples.sort((a, b) => a.l - b.l);
      const mid = samples[Math.floor(samples.length * 0.5)];
      out[j * cols + i] = [mid.r, mid.g, mid.b];
    }
  }
  return out;
}

function computeCalibratedCellLabs(
  features: readonly CellFeature[],
  occupied: Uint8Array,
  w: number,
  h: number,
  options: BoardScanOptions,
): [number, number, number][] {
  const n = w * h;
  const kind: BoardScanKind = options.scanKind ?? "pegboard_wip";
  const rawBoardRef = estimateBoardRef(features, w, h, options.emptySeedCells, {
    scanKind: kind,
    watermarkRegions: options.watermarkRegions,
  });
  const shading = options.shadingCompensation ?? true;
  const luminance = new Float64Array(n);
  for (let i = 0; i < n; i++) luminance[i] = features[i].wallLab[0];

  let tilt: [number, number, number] | null = null;
  if (shading) {
    let n0 = 0,
      sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      syy = 0,
      sl = 0,
      sxl = 0,
      syl = 0;
    for (let i = 0; i < n; i++) {
      if (occupied[i]) continue;
      const f = features[i];
      if (labDist(f.wallLab, rawBoardRef) >= 0.22) continue;
      const x = (i % w) / Math.max(1, w - 1) - 0.5;
      const y = Math.floor(i / w) / Math.max(1, h - 1) - 0.5;
      n0++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
      syy += y * y;
      sl += f.wallLab[0];
      sxl += x * f.wallLab[0];
      syl += y * f.wallLab[0];
    }
    if (n0 >= 24 && sxx > 1 && syy > 1) {
      const sol = solve3(
        [
          [n0, sx, sy],
          [sx, sxx, sxy],
          [sy, sxy, syy],
        ],
        [sl, sxl, syl],
      );
      if (sol) tilt = [sol[0], sol[1], sol[2]];
    }
  }

  const flat = new Float64Array(n);
  const chromaScale = new Float64Array(n).fill(1);
  if (shading) {
    const emptyHint = new Uint8Array(n);
    for (let i = 0; i < n; i++) emptyHint[i] = occupied[i] ? 1 : 0;
    const field = buildGainField(luminance, emptyHint, w, h, 7, tilt);
    const emptyVals: number[] = [];
    for (let i = 0; i < n; i++) if (!occupied[i]) emptyVals.push(field[i]);
    let refField = 1;
    if (emptyVals.length) {
      emptyVals.sort((a, b) => a - b);
      refField =
        emptyVals[
          Math.min(emptyVals.length - 1, Math.floor(emptyVals.length * 0.88))
        ];
    }
    for (let i = 0; i < n; i++) {
      const g = field[i] > 1e-6 ? refField / field[i] : 1;
      const cg = Math.min(2.5, Math.max(0.4, g));
      flat[i] = Math.min(1, Math.max(0, luminance[i] * cg));
      if (luminance[i] > 0.25) {
        chromaScale[i] = Math.min(1.35, Math.max(0.85, cg));
      }
    }
  } else {
    flat.set(luminance);
  }

  const anchors: AnchorCalibration[] = (options.anchors ?? []).filter(
    (a) => a && a.cellIndex >= 0 && a.cellIndex < n && !!paletteOklab[a.paletteId],
  );
  const { leveledL, darkChromaBoost } =
    anchors.length < 2 && options.levelsNormalization !== false
      ? normalizeDynamicLevels(flat, occupied, features, chromaScale)
      : {
          leveledL: new Float64Array(flat),
          darkChromaBoost: new Float64Array(n).fill(1),
        };

  let lGain = 1,
    lOffset = 0,
    aOffset = 0,
    bOffset = 0;
  if (anchors.length === 1) {
    const idx0 = anchors[0].cellIndex;
    const f = features[idx0];
    const target = paletteOklab[anchors[0].paletteId];
    lOffset = target[0] - leveledL[idx0];
    aOffset = target[1] - f.wallLab[1] * chromaScale[idx0];
    bOffset = target[2] - f.wallLab[2] * chromaScale[idx0];
  } else if (anchors.length >= 2) {
    let sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0;
    const m = anchors.length;
    for (const a of anchors) {
      const meas = leveledL[a.cellIndex];
      const tgt = paletteOklab[a.paletteId][0];
      sx += meas;
      sy += tgt;
      sxx += meas * meas;
      sxy += meas * tgt;
    }
    const denom = m * sxx - sx * sx;
    if (Math.abs(denom) > 1e-6) {
      lGain = Math.min(2, Math.max(0.5, (m * sxy - sx * sy) / denom));
      lOffset = (sy - lGain * sx) / m;
    }
    let da = 0,
      db = 0;
    for (const a of anchors) {
      const f = features[a.cellIndex];
      const sc = chromaScale[a.cellIndex];
      const tgt = paletteOklab[a.paletteId];
      da += tgt[1] - f.wallLab[1] * sc;
      db += tgt[2] - f.wallLab[2] * sc;
    }
    aOffset = da / m;
    bOffset = db / m;
  } else {
    const wb = estimateNeutralWhiteBalance(
      flat,
      leveledL,
      occupied,
      features,
      chromaScale,
      options,
    );
    lOffset = wb.lOffset;
    aOffset = wb.aOffset;
    bOffset = wb.bOffset;
  }

  const out: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = features[i];
    out[i] = [
      Math.min(1, Math.max(0, leveledL[i] * lGain + lOffset)),
      (f.wallLab[1] * chromaScale[i] + aOffset) * darkChromaBoost[i],
      (f.wallLab[2] * chromaScale[i] + bOffset) * darkChromaBoost[i],
    ];
  }
  return out;
}

function findForeignIgnoreCells(
  cols: number,
  rows: number,
  ignoreRegions: readonly NormalizedRegion[] | undefined,
  subjectBox: NormalizedRegion | undefined,
  manualAnchors: readonly ProtectedAnchor[] | undefined,
): number[] {
  if (!ignoreRegions || ignoreRegions.length === 0) return [];
  const n = cols * rows;
  const anchorSet = new Set(
    (manualAnchors ?? [])
      .map((a) => a.cellIndex)
      .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < n),
  );
  const inIgnore = new Uint8Array(n);
  const borderSeed = new Uint8Array(n);
  const queue: number[] = [];

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      if (anchorSet.has(idx)) continue;
      const nx = (x + 0.5) / cols;
      const ny = (y + 0.5) / rows;
      if (!pointInNormalizedRegions(nx, ny, ignoreRegions)) continue;
      inIgnore[idx] = 1;
      const outsideSubject = subjectBox
        ? nx < Math.min(subjectBox[0], subjectBox[2]) ||
          nx > Math.max(subjectBox[0], subjectBox[2]) ||
          ny < Math.min(subjectBox[1], subjectBox[3]) ||
          ny > Math.max(subjectBox[1], subjectBox[3])
        : false;
      const onPerimeter =
        x <= 1 || x >= cols - 2 || y <= 1 || y >= rows - 2;
      if (outsideSubject || onPerimeter) {
        borderSeed[idx] = 1;
        queue.push(idx);
      }
    }
  }

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    const cx = cur % cols;
    const cy = (cur - cx) / cols;
    for (const [dx, dy] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ]) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      const nb = ny * cols + nx;
      if (!inIgnore[nb] || borderSeed[nb]) continue;
      borderSeed[nb] = 1;
      queue.push(nb);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < n; i++) if (borderSeed[i]) out.push(i);
  return out;
}

function rankTopCandidates(
  calibratedLab: readonly [number, number, number],
  initialPaletteId: number,
  allowedIds: readonly number[] | undefined,
  preferredIds: Set<number> | undefined,
  topK = 5,
): SwatchCandidate[] {
  const filteredAllowed =
    allowedIds && allowedIds.length > 0
      ? allowedIds.filter(
          (id) => Number.isInteger(id) && id >= 0 && id < paletteCodes.length,
        )
      : [];
  const pool =
    filteredAllowed.length > 0
      ? filteredAllowed
      : Array.from({ length: paletteCodes.length }, (_, i) => i);
  const calRgb = oklabToRgb(calibratedLab);
  const calCie = rgbToCieLab(calRgb[0], calRgb[1], calRgb[2]);
  const chroma = Math.hypot(calibratedLab[1], calibratedLab[2]);

  const scored = pool.map((pid) => {
    const pLab = paletteOklab[pid];
    const dl = calibratedLab[0] - pLab[0];
    const da = calibratedLab[1] - pLab[1];
    const db = calibratedLab[2] - pLab[2];
    const weightedDl =
      chroma > 0.07 && dl < 0 && dl > -0.18 ? dl * 0.45 : dl;
    const okDist = Math.sqrt(weightedDl * weightedDl + da * da + db * db);
    const de00 = ciede2000Lab(calCie, paletteCieLab[pid]) / 100;
    const priorBonus =
      preferredIds?.has(pid) && okDist <= 0.14 ? -0.015 : 0;
    const initBonus = pid === initialPaletteId ? -0.004 : 0;
    return {
      paletteId: pid,
      code: paletteCodes[pid],
      hex: paletteHex[pid],
      rgb: paletteRgb[pid],
      rawDist: labDist(calibratedLab, pLab),
      score: 0.68 * okDist + 0.32 * de00 + priorBonus + initBonus,
    };
  });

  scored.sort((a, b) => a.score - b.score || a.paletteId - b.paletteId);
  const picked = scored.slice(0, Math.max(1, topK));
  if (
    initialPaletteId >= 0 &&
    pool.includes(initialPaletteId) &&
    !picked.some((p) => p.paletteId === initialPaletteId)
  ) {
    const initEntry = scored.find((s) => s.paletteId === initialPaletteId);
    if (initEntry) {
      picked[picked.length - 1] = initEntry;
    }
  }
  return picked.map((p) => ({
    paletteId: p.paletteId,
    code: p.code,
    hex: p.hex,
    rgb: [p.rgb[0], p.rgb[1], p.rgb[2]],
    dist: +p.rawDist.toFixed(4),
  }));
}

function zoneLabelOf(cxNorm: number, cyNorm: number): string {
  const vx = cxNorm < 0.35 ? "left" : cxNorm > 0.65 ? "right" : "mid";
  const vy = cyNorm < 0.35 ? "top" : cyNorm > 0.65 ? "bottom" : "center";
  if (vx === "mid" && vy === "center") return "center";
  if (vx === "mid") return vy;
  if (vy === "center") return vx;
  return `${vy}_${vx}`;
}

export function renderSuperpixelWorkbenchRgba(input: {
  cols: number;
  rows: number;
  clusters: readonly SuperpixelCluster[];
}): { rgba: Uint8ClampedArray; width: number; height: number } {
  const { cols, rows, clusters } = input;
  const headerH = 26;
  const pad = 12;
  const mapCellPx = Math.max(
    6,
    Math.min(20, Math.floor(620 / Math.max(1, cols, rows))),
  );
  const mapW = cols * mapCellPx;
  const mapH = rows * mapCellPx;

  const rowH = 28;
  const twoColTable = clusters.length > 18;
  const tableColW = 368;
  const tableRowsPerCol = twoColTable
    ? Math.ceil(clusters.length / 2)
    : Math.max(1, clusters.length);
  const tableW = twoColTable ? tableColW * 2 + 12 : tableColW;
  const tableH = tableRowsPerCol * rowH + 8;

  const totalW = pad + mapW + pad + tableW + pad;
  const totalH = headerH + pad + Math.max(mapH, tableH) + pad;
  const rgba = new Uint8ClampedArray(totalW * totalH * 4);
  fillRectRgba(rgba, totalW, totalH, 0, 0, totalW, totalH, [248, 250, 252]);

  // Top header bar
  fillRectRgba(rgba, totalW, totalH, 0, 0, totalW, headerH, [29, 41, 57]);
  drawPixelText5x7(
    rgba,
    totalW,
    totalH,
    `LEFT: #ID CLUSTER MAP (${cols}X${rows})`,
    pad,
    6,
    [255, 255, 255],
    2,
  );
  drawPixelText5x7(
    rgba,
    totalW,
    totalH,
    "RIGHT: PHOTO VS TOP-5 MARD",
    pad + mapW + pad,
    6,
    [255, 255, 255],
    2,
  );

  // Build cell -> cluster lookup
  const cellCluster = new Int16Array(cols * rows).fill(0);
  const byId = new Map<number, SuperpixelCluster>();
  for (const cl of clusters) {
    byId.set(cl.clusterId, cl);
    for (const idx of cl.cellIndices) {
      if (idx >= 0 && idx < cellCluster.length) cellCluster[idx] = cl.clusterId;
    }
  }

  const mapX0 = pad;
  const mapY0 = headerH + pad;
  strokeRectRgba(
    rgba,
    totalW,
    totalH,
    mapX0 - 1,
    mapY0 - 1,
    mapW + 2,
    mapH + 2,
    1,
    [148, 163, 184],
  );

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const idx = y * cols + x;
      const cid = cellCluster[idx];
      const px = mapX0 + x * mapCellPx;
      const py = mapY0 + y * mapCellPx;
      if (cid <= 0) {
        const checker: [number, number, number] =
          (x + y) % 2 === 0 ? [241, 245, 249] : [226, 232, 240];
        fillRectRgba(rgba, totalW, totalH, px, py, mapCellPx, mapCellPx, checker);
        continue;
      }
      const cl = byId.get(cid)!;
      fillRectRgba(
        rgba,
        totalW,
        totalH,
        px,
        py,
        mapCellPx,
        mapCellPx,
        cl.sampleRgb,
      );
      if (x + 1 < cols && cellCluster[idx + 1] !== cid) {
        fillRectRgba(
          rgba,
          totalW,
          totalH,
          px + mapCellPx - 1,
          py,
          1,
          mapCellPx,
          [15, 23, 42],
        );
      }
      if (y + 1 < rows && cellCluster[idx + cols] !== cid) {
        fillRectRgba(
          rgba,
          totalW,
          totalH,
          px,
          py + mapCellPx - 1,
          mapCellPx,
          1,
          [15, 23, 42],
        );
      }
    }
  }

  // Stamp #1..#K badges at the interior pole of each cluster's largest component
  const placedBoxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (const cl of clusters) {
    if (!cl.cellIndices.length) continue;
    const set = new Set(cl.cellIndices);
    const visited = new Set<number>();
    let largestComp: number[] = [];
    for (const start of cl.cellIndices) {
      if (visited.has(start)) continue;
      const comp: number[] = [];
      const q = [start];
      visited.add(start);
      for (let h = 0; h < q.length; h++) {
        const u = q[h];
        comp.push(u);
        const ux = u % cols;
        const uy = (u - ux) / cols;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = ux + dx;
          const ny = uy + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const v = ny * cols + nx;
          if (set.has(v) && !visited.has(v)) {
            visited.add(v);
            q.push(v);
          }
        }
      }
      if (comp.length > largestComp.length) largestComp = comp;
    }

    // BFS distance from component exterior for interior pole
    const compSet = new Set(largestComp);
    const dist = new Map<number, number>();
    const dq: number[] = [];
    for (const u of largestComp) {
      const ux = u % cols;
      const uy = (u - ux) / cols;
      const isEdge =
        ux === 0 ||
        uy === 0 ||
        ux === cols - 1 ||
        uy === rows - 1 ||
        !compSet.has(u - 1) ||
        !compSet.has(u + 1) ||
        !compSet.has(u - cols) ||
        !compSet.has(u + cols);
      if (isEdge) {
        dist.set(u, 1);
        dq.push(u);
      }
    }
    let bestCell = largestComp[0];
    let bestD = 0;
    for (let h = 0; h < dq.length; h++) {
      const u = dq[h];
      const d = dist.get(u) ?? 1;
      if (d > bestD) {
        bestD = d;
        bestCell = u;
      }
      const ux = u % cols;
      const uy = (u - ux) / cols;
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = ux + dx;
        const ny = uy + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const v = ny * cols + nx;
        if (compSet.has(v) && !dist.has(v)) {
          dist.set(v, d + 1);
          dq.push(v);
        }
      }
    }

    const label = `#${cl.clusterId}`;
    const scale = mapW >= 320 ? 1 : 1;
    const sz = measurePixelText5x7(label, scale);
    const pillW = sz.width + 6;
    const pillH = sz.height + 4;
    const cx = mapX0 + ((bestCell % cols) + 0.5) * mapCellPx;
    const cy = mapY0 + (Math.floor(bestCell / cols) + 0.5) * mapCellPx;

    let bx = Math.round(cx - pillW / 2);
    let by = Math.round(cy - pillH / 2);
    bx = Math.max(mapX0 + 1, Math.min(mapX0 + mapW - pillW - 1, bx));
    by = Math.max(mapY0 + 1, Math.min(mapY0 + mapH - pillH - 1, by));

    // Simple vertical nudge if colliding with an earlier pill
    for (const nudge of [0, -pillH - 2, pillH + 2, -pillH * 2, pillH * 2]) {
      const ty = Math.max(
        mapY0 + 1,
        Math.min(mapY0 + mapH - pillH - 1, by + nudge),
      );
      const overlaps = placedBoxes.some(
        (b) => !(bx + pillW < b.x0 || bx > b.x1 || ty + pillH < b.y0 || ty > b.y1),
      );
      if (!overlaps) {
        by = ty;
        break;
      }
    }
    placedBoxes.push({ x0: bx, y0: by, x1: bx + pillW, y1: by + pillH });

    fillRectRgba(rgba, totalW, totalH, bx, by, pillW, pillH, [15, 23, 42], 230);
    strokeRectRgba(rgba, totalW, totalH, bx, by, pillW, pillH, 1, [255, 255, 255]);
    drawPixelText5x7(
      rgba,
      totalW,
      totalH,
      label,
      bx + 3,
      by + 2,
      [255, 255, 255],
      scale,
    );
  }

  // Right table: #ID | Sample RGB | Calibrated RGB | Top-5 MARD exact RGB swatches
  const tableX0 = pad + mapW + pad;
  const tableY0 = headerH + pad;
  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i];
    const colIdx = twoColTable ? Math.floor(i / tableRowsPerCol) : 0;
    const rowIdx = twoColTable ? i % tableRowsPerCol : i;
    const rx = tableX0 + colIdx * (tableColW + 12);
    const ry = tableY0 + rowIdx * rowH;

    fillRectRgba(
      rgba,
      totalW,
      totalH,
      rx,
      ry,
      tableColW,
      rowH - 2,
      rowIdx % 2 === 0 ? [255, 255, 255] : [241, 245, 249],
    );
    strokeRectRgba(
      rgba,
      totalW,
      totalH,
      rx,
      ry,
      tableColW,
      rowH - 2,
      1,
      [203, 213, 225],
    );

    // #k badge
    drawPixelText5x7(
      rgba,
      totalW,
      totalH,
      `#${cl.clusterId}`,
      rx + 4,
      ry + 9,
      [15, 23, 42],
      1,
    );

    // Sample RGB swatch + Calibrated RGB swatch
    fillRectRgba(rgba, totalW, totalH, rx + 28, ry + 4, 18, 18, cl.sampleRgb);
    strokeRectRgba(rgba, totalW, totalH, rx + 28, ry + 4, 18, 18, 1, [71, 85, 105]);
    fillRectRgba(rgba, totalW, totalH, rx + 48, ry + 4, 18, 18, cl.calibratedRgb);
    strokeRectRgba(rgba, totalW, totalH, rx + 48, ry + 4, 18, 18, 1, [71, 85, 105]);

    drawPixelText5x7(
      rgba,
      totalW,
      totalH,
      ">",
      rx + 70,
      ry + 9,
      [100, 116, 139],
      1,
    );

    // Top-5 MARD true RGB swatch cards
    let sx = rx + 80;
    for (let k = 0; k < Math.min(5, cl.topCandidates.length); k++) {
      const cand = cl.topCandidates[k];
      const cardW = 55;
      fillRectRgba(rgba, totalW, totalH, sx, ry + 3, cardW, 20, [255, 255, 255]);
      fillRectRgba(rgba, totalW, totalH, sx + 1, ry + 4, 18, 18, cand.rgb);
      strokeRectRgba(
        rgba,
        totalW,
        totalH,
        sx,
        ry + 3,
        cardW,
        20,
        1,
        k === 0 ? [15, 23, 42] : [148, 163, 184],
      );
      drawPixelText5x7(
        rgba,
        totalW,
        totalH,
        cand.code.slice(0, 5),
        sx + 22,
        ry + 9,
        [15, 23, 42],
        1,
      );
      sx += cardW + 2;
    }
  }

  return { rgba, width: totalW, height: totalH };
}

export function buildSuperpixelWorkbench(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  cols: number,
  rows: number,
  options: SuperpixelWorkbenchOptions = {},
): SuperpixelWorkbenchResult {
  assertBoardSize(cols, rows);
  const cellPx = 24;
  const outW = cols * cellPx;
  const outH = rows * cellPx;
  const maskRegions: NormalizedRegion[] = [
    ...(options.ignoreRegions ?? []),
    ...(options.watermarkRegions ?? []),
  ];

  const locked = alignLatticePhase(rgba, width, height, {
    expectedCols: cols,
    expectedRows: rows,
    scanKind: options.scanKind,
    subjectBox: options.subjectBox,
    ignoreRegions: maskRegions.length ? maskRegions : undefined,
  });

  const latticeAccepted =
    locked.cols === cols &&
    locked.rows === rows &&
    shouldAcceptLatticeCalibration(rgba, width, height, cols, rows, locked, {
      subjectBox: options.subjectBox,
      ignoreRegions: maskRegions.length ? maskRegions : undefined,
    });

  const alignedRgba = latticeAccepted
    ? resampleRgbaBilinear(
        rgba,
        width,
        height,
        locked.phaseX,
        locked.phaseY,
        cols * locked.pitchX,
        rows * locked.pitchY,
        outW,
        outH,
      )
    : width === outW && height === outH
      ? new Uint8ClampedArray(rgba)
      : resampleRgbaBilinear(rgba, width, height, 0, 0, width, height, outW, outH);

  const features = extractBoardFeatures(
    alignedRgba,
    cols,
    rows,
    cellPx,
    undefined,
    undefined,
    undefined,
    options.watermarkRegions?.length
      ? { watermarkRegions: options.watermarkRegions }
      : undefined,
  );
  const sampleRgbs = sampleCellMedianRgb(
    alignedRgba,
    outW,
    outH,
    cols,
    rows,
    cellPx,
  );

  const ignoredCells = findForeignIgnoreCells(
    cols,
    rows,
    options.ignoreRegions,
    options.subjectBox,
    options.manualAnchors,
  );
  const effectiveEmptySeeds = [
    ...new Set([...(options.manualEmptyCells ?? []), ...ignoredCells]),
  ];

  const validAllowedIds = options.allowedPaletteIds
    ? options.allowedPaletteIds.filter(
        (id) => Number.isInteger(id) && id >= 0 && id < paletteCodes.length,
      )
    : [];
  const normalizedAllowed =
    validAllowedIds.length > 0 ? validAllowedIds : undefined;

  const scanOpts: BoardScanOptions = {
    scanKind: options.scanKind ?? "pegboard_wip",
    emptySensitivity: options.emptySensitivity ?? 50,
    shadingCompensation: options.shadingCompensation ?? true,
    allowedPaletteIds: normalizedAllowed,
    preselectedPaletteIds: options.preselectedPaletteIds,
    estimatedColorCount: options.estimatedColorCount,
    watermarkInpaint: true,
    maxColors: undefined, // Defer hard cap until after Step 4 unification
    backgroundType: options.backgroundType,
    watermarkRegions: options.watermarkRegions,
    dominantColors: options.dominantColors,
    subjectBox: options.subjectBox,
    lightingCast: options.lightingCast,
    autoWhiteBalance: true,
    emptySeedCells: effectiveEmptySeeds,
    anchors: options.manualAnchors ? [...options.manualAnchors] : undefined,
    clusterConvergence: false,
    spatialCoherence: true,
  };

  const resolved = resolveBoardGrid(features, cols, rows, scanOpts);
  const step3Grid = enforceProtectedCells(resolved.grid, {
    baseGrid: options.baseGrid ?? resolved.grid,
    cols,
    rows,
    manualEmptyCells: effectiveEmptySeeds,
    manualAnchors: options.manualAnchors,
  });

  const occAfterGuard = new Uint8Array(cols * rows);
  for (let i = 0; i < step3Grid.length; i++) {
    occAfterGuard[i] = step3Grid[i] >= 0 ? 1 : 0;
  }
  const calibratedLabs = computeCalibratedCellLabs(
    features,
    occAfterGuard,
    cols,
    rows,
    scanOpts,
  );

  // Exclude user-locked cells from automatic recolor clusters so Step 4 or UI
  // cluster swaps can never overwrite manual calibration anchors.
  const lockedSet = new Set<number>(effectiveEmptySeeds);
  for (const a of options.manualAnchors ?? []) {
    if (a && Number.isInteger(a.cellIndex)) lockedSet.add(a.cellIndex);
  }

  // Pass A: 4-connected homogeneous components
  type RawComp = {
    cells: number[];
    paletteId: number;
    touchBorder: boolean;
    inContamCount: number;
    meanLab: [number, number, number];
    minNeighborDist: number;
    isAccent: boolean;
  };
  const n = cols * rows;
  const compOfCell = new Int32Array(n).fill(-1);
  const rawComps: RawComp[] = [];
  const allContamRegions: NormalizedRegion[] = [
    ...(options.ignoreRegions ?? []),
    ...(options.watermarkRegions ?? []),
    ...(options.glareRegions ?? []),
  ];

  for (let i = 0; i < n; i++) {
    if (step3Grid[i] < 0 || lockedSet.has(i) || compOfCell[i] >= 0) continue;
    const pid = step3Grid[i];
    const compIdx = rawComps.length;
    const cells: number[] = [];
    const queue = [i];
    compOfCell[i] = compIdx;
    let touchBorder = false;
    let inContam = 0;
    let sl = 0,
      sa = 0,
      sb = 0;

    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      cells.push(u);
      const ux = u % cols;
      const uy = (u - ux) / cols;
      if (ux === 0 || uy === 0 || ux === cols - 1 || uy === rows - 1) {
        touchBorder = true;
      }
      if (cellTouchesNormalizedRegions(ux, uy, cols, rows, allContamRegions, 0.2)) {
        inContam++;
      }
      const lab = calibratedLabs[u];
      sl += lab[0];
      sa += lab[1];
      sb += lab[2];

      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = ux + dx;
        const ny = uy + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const v = ny * cols + nx;
        if (compOfCell[v] >= 0 || lockedSet.has(v) || step3Grid[v] < 0) continue;
        if (
          step3Grid[v] === pid &&
          labDist(calibratedLabs[u], calibratedLabs[v]) <= 0.055
        ) {
          compOfCell[v] = compIdx;
          queue.push(v);
        }
      }
    }

    const cnt = cells.length;
    rawComps.push({
      cells,
      paletteId: pid,
      touchBorder,
      inContamCount: inContam,
      meanLab: [sl / cnt, sa / cnt, sb / cnt],
      minNeighborDist: Infinity,
      isAccent: false,
    });
  }

  // Compute neighbor contrast to protect rare 2-bead high-contrast accents
  for (let cid = 0; cid < rawComps.length; cid++) {
    const comp = rawComps[cid];
    let minD = Infinity;
    for (const u of comp.cells) {
      const ux = u % cols;
      const uy = (u - ux) / cols;
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = ux + dx;
        const ny = uy + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const v = ny * cols + nx;
        const nbCid = compOfCell[v];
        if (nbCid >= 0 && nbCid !== cid) {
          const d = labDist(comp.meanLab, rawComps[nbCid].meanLab);
          if (d < minD) minD = d;
        }
      }
    }
    comp.minNeighborDist = minD;
    const reliableSingle =
      comp.cells.length === 1 &&
      features[comp.cells[0]].wallVar < 0.006 &&
      features[comp.cells[0]].rimGrad > 0.028;
    comp.isAccent =
      (comp.cells.length >= 2 || reliableSingle) &&
      comp.minNeighborDist > 0.09;
  }

  // Pass B: Group identical-code, identical-lighting-zone non-adjacent strokes
  // (e.g. disconnected black H7 outlines) while keeping border vs interior and
  // lit vs shadowed regions strictly separate!
  type Group = {
    cells: number[];
    paletteId: number;
    touchBorder: boolean;
    inContamCount: number;
    meanLab: [number, number, number];
    isAccent: boolean;
  };
  let groups: Group[] = [];
  for (const comp of rawComps) {
    let target: Group | null = null;
    for (const g of groups) {
      if (g.paletteId !== comp.paletteId) continue;
      if (g.touchBorder !== comp.touchBorder) continue;
      if (
        labDist(g.meanLab, comp.meanLab) <= 0.028 &&
        Math.abs(g.meanLab[0] - comp.meanLab[0]) <= 0.032
      ) {
        target = g;
        break;
      }
    }
    if (target) {
      const nOld = target.cells.length;
      const nAdd = comp.cells.length;
      const nTot = nOld + nAdd;
      target.meanLab = [
        (target.meanLab[0] * nOld + comp.meanLab[0] * nAdd) / nTot,
        (target.meanLab[1] * nOld + comp.meanLab[1] * nAdd) / nTot,
        (target.meanLab[2] * nOld + comp.meanLab[2] * nAdd) / nTot,
      ];
      target.cells.push(...comp.cells);
      target.inContamCount += comp.inContamCount;
      target.isAccent = target.isAccent || comp.isAccent;
    } else {
      groups.push({
        cells: [...comp.cells],
        paletteId: comp.paletteId,
        touchBorder: comp.touchBorder,
        inContamCount: comp.inContamCount,
        meanLab: [...comp.meanLab],
        isAccent: comp.isAccent,
      });
    }
  }

  // Pass C: Cap cluster count (up to 44/48 fine clusters on large boards >= 2500
  // cells to preserve subtle celadon gradations; <= 28/32 on compact boards)
  const isLargeBoard = cols * rows >= 2500;
  const TARGET_MAX_K = isLargeBoard ? 44 : 28;
  const HARD_MAX_K = isLargeBoard ? 48 : 32;
  while (groups.length > TARGET_MAX_K) {
    // Pick smallest mergeable group (prefer non-accents; only merge accents if > HARD_MAX_K)
    let smallIdx = -1;
    let smallSize = Infinity;
    for (let i = 0; i < groups.length; i++) {
      if (groups[i].isAccent && groups.length <= HARD_MAX_K) continue;
      if (groups[i].cells.length < smallSize) {
        smallSize = groups[i].cells.length;
        smallIdx = i;
      }
    }
    if (smallIdx < 0 || groups.length <= 1) break;
    const src = groups[smallIdx];
    let bestDst = -1;
    let bestCost = Infinity;
    for (let j = 0; j < groups.length; j++) {
      if (j === smallIdx) continue;
      const dst = groups[j];
      const borderPenalty = src.touchBorder !== dst.touchBorder ? 0.06 : 0;
      const cost = labDist(src.meanLab, dst.meanLab) + borderPenalty;
      if (cost < bestCost) {
        bestCost = cost;
        bestDst = j;
      }
    }
    if (bestDst < 0 || (!src.isAccent && bestCost > 0.14 && groups.length <= HARD_MAX_K)) {
      // Stop merging if all remaining non-accents are genuinely distinct colours <= 32
      break;
    }
    const dst = groups[bestDst];
    const nOld = dst.cells.length;
    const nAdd = src.cells.length;
    const nTot = nOld + nAdd;
    dst.meanLab = [
      (dst.meanLab[0] * nOld + src.meanLab[0] * nAdd) / nTot,
      (dst.meanLab[1] * nOld + src.meanLab[1] * nAdd) / nTot,
      (dst.meanLab[2] * nOld + src.meanLab[2] * nAdd) / nTot,
    ];
    dst.cells.push(...src.cells);
    dst.inContamCount += src.inContamCount;
    dst.touchBorder = dst.touchBorder || src.touchBorder;
    groups.splice(smallIdx, 1);
  }

  groups.sort((a, b) => b.cells.length - a.cells.length);

  const preferred = priorPaletteIds(
    options.dominantColors,
    options.allowedPaletteIds,
  );
  const medianChannel = (vals: number[]): number => {
    const s = vals.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };

  const clusters: SuperpixelCluster[] = groups.map((g, idx) => {
    g.cells.sort((a, b) => a - b);
    const rs = g.cells.map((c) => sampleRgbs[c][0]);
    const gs = g.cells.map((c) => sampleRgbs[c][1]);
    const bs = g.cells.map((c) => sampleRgbs[c][2]);
    const sampleRgb: [number, number, number] = [
      clampByte(medianChannel(rs)),
      clampByte(medianChannel(gs)),
      clampByte(medianChannel(bs)),
    ];
    const ls = g.cells.map((c) => calibratedLabs[c][0]);
    const as = g.cells.map((c) => calibratedLabs[c][1]);
    const lbs = g.cells.map((c) => calibratedLabs[c][2]);
    const calibratedLab: [number, number, number] = [
      medianChannel(ls),
      medianChannel(as),
      medianChannel(lbs),
    ];
    const calibratedRgb = oklabToRgb(calibratedLab);
    const topCandidates = rankTopCandidates(
      calibratedLab,
      g.paletteId,
      normalizedAllowed,
      preferred,
      5,
    );
    const chosenInitId =
      normalizedAllowed && !normalizedAllowed.includes(g.paletteId)
        ? topCandidates[0].paletteId
        : g.paletteId;

    let sumX = 0;
    let sumY = 0;
    for (const c of g.cells) {
      sumX += (c % cols) + 0.5;
      sumY += Math.floor(c / cols) + 0.5;
    }
    const zone = zoneLabelOf(
      sumX / Math.max(1, g.cells.length * cols),
      sumY / Math.max(1, g.cells.length * rows),
    );

    return {
      clusterId: idx + 1,
      cellCount: g.cells.length,
      touchBorder: g.touchBorder,
      inIgnoreOrWatermark: +(g.inContamCount / Math.max(1, g.cells.length)).toFixed(3),
      isHighContrastAccent: g.isAccent,
      zone,
      sampleRgb,
      sampleHex: rgbToHex(sampleRgb),
      calibratedRgb,
      calibratedHex: rgbToHex(calibratedRgb),
      calibratedLab,
      initialPaletteId: chosenInitId,
      initialCode: paletteCodes[chosenInitId] ?? topCandidates[0].code,
      topCandidates,
      cellIndices: g.cells,
    };
  });

  // Ensure step3Grid reflects each cluster's initialPaletteId consistently
  for (const cl of clusters) {
    for (const idx of cl.cellIndices) {
      step3Grid[idx] = cl.initialPaletteId;
    }
  }

  const wbImg = renderSuperpixelWorkbenchRgba({ cols, rows, clusters });

  return {
    cols,
    rows,
    alignedRgba,
    alignedWidth: outW,
    alignedHeight: outH,
    cellPx,
    latticeAccepted,
    ignoredCellsCleared: ignoredCells.length,
    effectiveEmptySeeds,
    features,
    lowConfidenceCells: resolved.lowConfidenceCells,
    step3Grid,
    clusters,
    workbenchRgba: wbImg.rgba,
    workbenchWidth: wbImg.width,
    workbenchHeight: wbImg.height,
  };
}

// ---------------------------------------------------------------------------
// Step 4: Apply Swatch-Grounded Cluster Decisions with Anti-Wipeout & ΔLab Gates
// ---------------------------------------------------------------------------
export function applyClusterDecisions(
  workbench: Pick<
    SuperpixelWorkbenchResult,
    "cols" | "rows" | "step3Grid" | "clusters" | "effectiveEmptySeeds"
  >,
  decisions: ClusterDecisionsInput,
  guardOptions: {
    allowedPaletteIds?: readonly number[];
    maxColors?: number;
    manualEmptyCells?: readonly number[];
    manualAnchors?: readonly ProtectedAnchor[];
    repairableMask?: Uint8Array;
  } = {},
): ApplyClusterDecisionsResult {
  const { cols, rows, clusters } = workbench;
  const byId = new Map<number, SuperpixelCluster>();
  let totalOcc = 0;
  for (const cl of clusters) {
    byId.set(cl.clusterId, cl);
    totalOcc += cl.cellCount;
  }

  const allowedSet =
    guardOptions.allowedPaletteIds && guardOptions.allowedPaletteIds.length > 0
      ? new Set(guardOptions.allowedPaletteIds)
      : null;

  const resolveAllowedPid = (rawCode: string | undefined | null): number => {
    if (!rawCode || typeof rawCode !== "string") return -1;
    const clean = rawCode.trim().toUpperCase();
    const pid = paletteCodes.indexOf(clean);
    if (pid < 0) return -1;
    if (!allowedSet || allowedSet.has(pid)) return pid;
    return -1;
  };

  // 1. Anti-Wipeout Gate on emptyClusterIds
  const clearedSet = new Set<number>();
  const blockedWipeoutClusterIds: number[] = [];
  const maxEraseBeads = Math.floor(totalOcc * 0.35);
  const strayCap = Math.max(6, Math.round(totalOcc * 0.015));
  let erasedBeadCount = 0;

  for (const rawId of decisions.emptyClusterIds ?? []) {
    const cid = Number(rawId);
    const cl = byId.get(cid);
    if (!cl || clearedSet.has(cid)) continue;
    const eligible =
      cl.touchBorder ||
      cl.inIgnoreOrWatermark >= 0.5 ||
      cl.cellCount <= strayCap;
    const withinCap =
      erasedBeadCount + cl.cellCount <= maxEraseBeads &&
      totalOcc - (erasedBeadCount + cl.cellCount) >= 4;
    if (eligible && withinCap) {
      clearedSet.add(cid);
      erasedBeadCount += cl.cellCount;
    } else {
      blockedWipeoutClusterIds.push(cid);
    }
  }

  // 2. ΔLab <= 0.24 Anti-Inversion Gate on merges & assignments
  const finalPidByCluster = new Map<number, number>();
  for (const cl of clusters) {
    if (!clearedSet.has(cl.clusterId)) {
      finalPidByCluster.set(cl.clusterId, cl.initialPaletteId);
    }
  }

  const blockedInversionClusterIds: number[] = [];
  const canAssignPid = (cl: SuperpixelCluster, targetPid: number): boolean => {
    if (targetPid < 0 || !paletteOklab[targetPid]) return false;
    const d = labDist(cl.calibratedLab, paletteOklab[targetPid]);
    return d <= 0.24;
  };

  // Assignments first, then merges (merges also coalesce cluster groups)
  for (const asg of decisions.assignments ?? []) {
    if (!asg) continue;
    const cl = byId.get(Number(asg.clusterId));
    if (!cl || clearedSet.has(cl.clusterId)) continue;
    const pid = resolveAllowedPid(asg.mardCode);
    if (pid < 0) continue;
    if (canAssignPid(cl, pid)) {
      finalPidByCluster.set(cl.clusterId, pid);
    } else {
      blockedInversionClusterIds.push(cl.clusterId);
    }
  }

  const keepApartPairs = new Set<string>();
  for (const pair of decisions.keepSeparate ?? []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const a = Number(pair[0]),
      b = Number(pair[1]);
    if (Number.isInteger(a) && Number.isInteger(b) && a !== b) {
      keepApartPairs.add(a < b ? `${a}:${b}` : `${b}:${a}`);
    }
  }
  const isKeptSeparate = (a: number, b: number) =>
    keepApartPairs.has(a < b ? `${a}:${b}` : `${b}:${a}`);

  const consumedInMerge = new Set<number>();
  const mergedGroups: { memberIds: number[]; pid: number }[] = [];
  const MAX_MERGE_PAIR_DE00 = 28;

  for (const m of decisions.merges ?? []) {
    if (!m || !Array.isArray(m.clusterIds)) continue;
    const pid = resolveAllowedPid(m.mardCode);
    if (pid < 0) continue;
    const validMembers: number[] = [];
    for (const rawId of m.clusterIds) {
      const cid = Number(rawId);
      const cl = byId.get(cid);
      if (!cl || clearedSet.has(cid) || consumedInMerge.has(cid)) continue;
      if (validMembers.some((prev) => isKeptSeparate(prev, cid))) {
        blockedInversionClusterIds.push(cid);
        continue;
      }
      const clCie = rgbToCieLab(
        cl.calibratedRgb[0],
        cl.calibratedRgb[1],
        cl.calibratedRgb[2],
      );
      const pairTooFar = validMembers.some((prev) => {
        const [r, g, b] = byId.get(prev)!.calibratedRgb;
        return ciede2000Lab(rgbToCieLab(r, g, b), clCie) > MAX_MERGE_PAIR_DE00;
      });
      if (!pairTooFar && canAssignPid(cl, pid)) {
        validMembers.push(cid);
      } else {
        blockedInversionClusterIds.push(cid);
      }
    }
    if (validMembers.length >= 2) {
      for (const cid of validMembers) {
        consumedInMerge.add(cid);
        finalPidByCluster.set(cid, pid);
      }
      mergedGroups.push({ memberIds: validMembers, pid });
    }
  }

  // A pair of independent assignments can also collapse two separate
  // groups. Roll back whole offending merges, then check the restored IDs.
  const retained = clusters.filter(cl => finalPidByCluster.has(cl.clusterId));
  for (;;) {
    const revert = new Set<number>();
    for (let i = 0; i < retained.length; i++) {
      const a = retained[i];
      for (let j = i + 1; j < retained.length; j++) {
        const b = retained[j];
        if (a.initialPaletteId === b.initialPaletteId ||
            finalPidByCluster.get(a.clusterId) !== finalPidByCluster.get(b.clusterId)) continue;
        if (isKeptSeparate(a.clusterId, b.clusterId) ||
            ciede2000Lab(rgbToCieLab(...a.calibratedRgb), rgbToCieLab(...b.calibratedRgb)) > MAX_MERGE_PAIR_DE00) {
          revert.add(a.clusterId);
          revert.add(b.clusterId);
        }
      }
    }
    if (!revert.size) break;
    for (let i = mergedGroups.length - 1; i >= 0; i--) {
      const group = mergedGroups[i];
      if (!group.memberIds.some(id => revert.has(id))) continue;
      mergedGroups.splice(i, 1);
      for (const id of group.memberIds) {
        revert.add(id);
        consumedInMerge.delete(id);
      }
    }
    for (const id of revert) {
      finalPidByCluster.set(id, byId.get(id)!.initialPaletteId);
      blockedInversionClusterIds.push(id);
    }
  }

  // Build next grid and summary clusters
  const nextGrid = workbench.step3Grid.slice();
  for (const cid of clearedSet) {
    const cl = byId.get(cid)!;
    for (const idx of cl.cellIndices) nextGrid[idx] = -1;
  }

  let recoloredClusterCount = 0;
  for (const [cid, pid] of finalPidByCluster) {
    const cl = byId.get(cid)!;
    if (pid !== cl.initialPaletteId) recoloredClusterCount++;
    for (const idx of cl.cellIndices) nextGrid[idx] = pid;
  }

  // Optional bounded watermark / occlusion cell repairs from PatternCorrector
  if (Array.isArray(decisions.repairCells) && decisions.repairCells.length > 0) {
    const mask = guardOptions.repairableMask;
    for (const rc of decisions.repairCells.slice(0, 256)) {
      if (!rc || !Number.isInteger(rc.col) || !Number.isInteger(rc.row)) continue;
      if (rc.col < 1 || rc.col > cols || rc.row < 1 || rc.row > rows) continue;
      const idx = (rc.row - 1) * cols + (rc.col - 1);
      if (mask && !mask[idx]) continue;
      const raw =
        rc.mardCode === null || rc.mardCode === undefined
          ? "EMPTY"
          : String(rc.mardCode).trim().toUpperCase();
      if (raw === "" || raw === "EMPTY" || raw === "NONE" || raw === "-1") {
        nextGrid[idx] = -1;
      } else {
        const pid = resolveAllowedPid(raw);
        const owner=workbench.clusters.find(c=>c.cellIndices.includes(idx));
        if (pid>=0&&owner&&canAssignPid(owner,pid)&&!workbench.clusters.some(other=>
          isKeptSeparate(owner.clusterId,other.clusterId)&&other.cellIndices.some(i=>nextGrid[i]===pid))) nextGrid[idx]=pid;
      }
    }
  }

  const manualEmptyAll = [
    ...new Set([
      ...workbench.effectiveEmptySeeds,
      ...(guardOptions.manualEmptyCells ?? []),
    ]),
  ];
  const guardedGrid = enforceProtectedCells(nextGrid, {
    baseGrid: workbench.step3Grid,
    cols,
    rows,
    manualEmptyCells: manualEmptyAll,
    manualAnchors: guardOptions.manualAnchors,
  });

  // Coalesce output ClusterSummary[] (merged groups + surviving singletons)
  const emitted = new Set<number>();
  const rawSummaries: Omit<ClusterSummary, "clusterId">[] = [];

  for (const mg of mergedGroups) {
    const indices: number[] = [];
    const candCodes: string[] = [paletteCodes[mg.pid]];
    for (const cid of mg.memberIds) {
      emitted.add(cid);
      const cl = byId.get(cid)!;
      indices.push(...cl.cellIndices);
      for (const c of cl.topCandidates) {
        if (!candCodes.includes(c.code)) candCodes.push(c.code);
      }
    }
    indices.sort((a, b) => a - b);
    rawSummaries.push({
      mardCode: paletteCodes[mg.pid],
      paletteId: mg.pid,
      hex: paletteHex[mg.pid],
      cellCount: indices.length,
      cellIndices: indices,
      topCandidates: candCodes.slice(0, 5),
      mergedFrom: mg.memberIds,
    });
  }

  for (const cl of clusters) {
    if (clearedSet.has(cl.clusterId) || emitted.has(cl.clusterId)) continue;
    const pid = finalPidByCluster.get(cl.clusterId) ?? cl.initialPaletteId;
    const code = paletteCodes[pid];
    const candCodes = [
      code,
      ...cl.topCandidates.map((c) => c.code).filter((x) => x !== code),
    ].slice(0, 5);
    rawSummaries.push({
      mardCode: code,
      paletteId: pid,
      hex: paletteHex[pid],
      cellCount: cl.cellIndices.length,
      cellIndices: cl.cellIndices,
      topCandidates: candCodes,
      mergedFrom: [cl.clusterId],
    });
  }

  rawSummaries.sort((a, b) => b.cellCount - a.cellCount);
  const finalClusters: ClusterSummary[] = rawSummaries.map((s, idx) => ({
    clusterId: idx + 1,
    ...s,
  }));

  const confirmedPaletteSet = new Set<number>();
  for (const s of finalClusters) confirmedPaletteSet.add(s.paletteId);
  for (const a of guardOptions.manualAnchors ?? []) {
    if (a && a.paletteId >= 0 && paletteCodes[a.paletteId]) {
      confirmedPaletteSet.add(a.paletteId);
    }
  }

  return {
    grid: guardedGrid,
    clusters: finalClusters,
    confirmedPaletteIds: [...confirmedPaletteSet],
    erasedBeadCount,
    mergedGroupCount: mergedGroups.length,
    recoloredClusterCount,
    blockedWipeoutClusterIds,
    blockedInversionClusterIds,
  };
}

// ---------------------------------------------------------------------------
// Step 5: Micro-Tile <= 14x14 Window Selector & Multi-Pane Zoomed Renderer
// ---------------------------------------------------------------------------
export function selectMicroTileWindows(input: {
  editable?: Uint8Array;
  grid: readonly number[];
  cols: number;
  rows: number;
  lowConfidenceCells?: readonly number[];
  focusWindows?: readonly FocusWindowSpec[];
  watermarkRegions?: readonly NormalizedRegion[];
  glareRegions?: readonly NormalizedRegion[];
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
  maxWindows?: number;
  maxSide?: number;
}): { windows: MicroTileWindow[]; suspectMask: Uint8Array } {
  const { cols, rows, grid } = input;
  const maxWindows = Math.max(0, Math.min(2, input.maxWindows ?? 2));
  const maxSide = Math.max(6, Math.min(14, input.maxSide ?? 14));

  const contam: NormalizedRegion[] = [
    ...(input.watermarkRegions ?? []),
    ...(input.glareRegions ?? []),
  ];
  const suspect = buildSuspectMask({
    grid,
    w: cols,
    h: rows,
    lowConfidenceCells: input.lowConfidenceCells,
    watermarkRegions: contam.length ? contam : undefined,
    emptySeeds: input.manualEmptyCells,
    anchors: input.manualAnchors,
    bufferRadius: 1,
  });

  if (input.editable) {
    for (let i = 0; i < suspect.mask.length; i++) {
      if (!input.editable[i]) suspect.mask[i] = 0;
    }
  }
  if (maxWindows === 0) {
    return { windows: [], suspectMask: suspect.mask };
  }

  const coreSet = new Set(suspect.coreCells);
  type Cand = MicroTileWindow & { score: number };
  const cands: Cand[] = [];

  const evalBox = (
    c0: number,
    r0: number,
    w: number,
    h: number,
    reason: string,
    vlmBonus: number,
  ) => {
    const bw = Math.max(Math.min(6, cols), Math.min(maxSide, cols, Math.round(w)));
    const bh = Math.max(Math.min(6, rows), Math.min(maxSide, rows, Math.round(h)));
    const xStart = Math.max(0, Math.min(cols - bw, Math.round(c0)));
    const yStart = Math.max(0, Math.min(rows - bh, Math.round(r0)));
    let sus = 0;
    let core = 0;
    for (let y = yStart; y < yStart + bh; y++) {
      for (let x = xStart; x < xStart + bw; x++) {
        const idx = y * cols + x;
        if (suspect.mask[idx]) sus++;
        if (suspect.mask[idx] && coreSet.has(idx)) core++;
      }
    }
    const minSuspects = vlmBonus > 0 ? 1 : 2;
    if (sus < minSuspects) return;
    cands.push({
      colStart: xStart + 1,
      rowStart: yStart + 1,
      cols: bw,
      rows: bh,
      suspectCount: sus,
      coreCount: core,
      reason,
      score: core * 3 + sus + vlmBonus,
    });
  };

  for (const fw of input.focusWindows ?? []) {
    if (!fw) continue;
    evalBox(
      (fw.colStart || 1) - 1,
      (fw.rowStart || 1) - 1,
      fw.cols || 12,
      fw.rows || 12,
      fw.reason || "AI 标记局部疑点窗口",
      12,
    );
  }

  // Sliding 12x12 scan for remaining core suspect hotspots (including last strip)
  const slideW = Math.min(12, maxSide, cols);
  const slideH = Math.min(12, maxSide, rows);
  const stepX = Math.max(2, Math.floor(slideW / 2));
  const stepY = Math.max(2, Math.floor(slideH / 2));
  for (let y = 0; ; y = Math.min(rows - slideH, y + stepY)) {
    for (let x = 0; ; x = Math.min(cols - slideW, x + stepX)) {
      evalBox(x, y, slideW, slideH, "高不确定度细节切片", 0);
      if (x === cols - slideW) break;
    }
    if (y === rows - slideH) break;
  }

  cands.sort((a, b) => b.score - a.score);

  const chosen: MicroTileWindow[] = [];
  const boxIoU = (a: MicroTileWindow, b: MicroTileWindow): number => {
    const ix0 = Math.max(a.colStart, b.colStart);
    const iy0 = Math.max(a.rowStart, b.rowStart);
    const ix1 = Math.min(a.colStart + a.cols, b.colStart + b.cols);
    const iy1 = Math.min(a.rowStart + a.rows, b.rowStart + b.rows);
    const iw = Math.max(0, ix1 - ix0);
    const ih = Math.max(0, iy1 - iy0);
    const inter = iw * ih;
    const u = a.cols * a.rows + b.cols * b.rows - inter;
    return u > 0 ? inter / u : 0;
  };

  for (const c of cands) {
    if (chosen.length >= maxWindows) break;
    if (chosen.some((prev) => boxIoU(prev, c) > 0.18)) continue;
    if (c.suspectCount < 2 && c.score < 13) continue;
    const { score: _s, ...win } = c;
    void _s;
    chosen.push(win);
  }

  return { windows: chosen, suspectMask: suspect.mask };
}

export function renderMicroTileCompositeRgba(input: {
  alignedRgba: Uint8ClampedArray;
  alignedWidth: number;
  alignedHeight: number;
  grid: readonly number[];
  cols: number;
  rows: number;
  window: MicroTileWindow;
  suspectMask?: Uint8Array;
  symmetry?: { kind?: string; axis?: number | null };
  confirmedPaletteIds: readonly number[];
}): { rgba: Uint8ClampedArray; width: number; height: number } {
  const {
    alignedRgba,
    alignedWidth,
    alignedHeight,
    grid,
    cols,
    rows,
    window: win,
    suspectMask,
    symmetry,
    confirmedPaletteIds,
  } = input;

  const tilePx = 36;
  const rulerPad = 24;
  const headerH = 24;
  const gap = 14;

  const subW = win.cols * tilePx;
  const subH = win.rows * tilePx;
  const paneW = subW + rulerPad * 2;
  const paneH = subH + rulerPad * 2;

  // Optional bilateral symmetry mirror panel
  let mirrorCol0: number | null = null;
  if (symmetry?.kind === "bilateral_x") {
    const axis =
      typeof symmetry.axis === "number" && symmetry.axis > 0.2 && symmetry.axis < 0.8
        ? symmetry.axis * cols
        : cols / 2;
    const winCenter = win.colStart - 1 + win.cols / 2;
    if (Math.abs(winCenter - axis) > win.cols * 0.45) {
      const mStart = Math.round(2 * axis - (win.colStart - 1 + win.cols));
      if (mStart >= 0 && mStart + win.cols <= cols) {
        mirrorCol0 = mStart;
      }
    }
  }

  const paneCount = mirrorCol0 !== null ? 3 : 2;
  const swatchCols = Math.max(1, Math.min(8, confirmedPaletteIds.length || 1));
  const swatchRows = Math.ceil(Math.max(1, confirmedPaletteIds.length) / swatchCols);
  const footerH = 8 + swatchRows * 24 + 8;

  const totalW = Math.max(
    paneCount * paneW + (paneCount + 1) * gap,
    swatchCols * 70 + gap * 2,
  );
  const totalH = headerH + gap + paneH + gap + footerH;
  const rgba = new Uint8ClampedArray(totalW * totalH * 4);
  fillRectRgba(rgba, totalW, totalH, 0, 0, totalW, totalH, [248, 250, 252]);

  fillRectRgba(rgba, totalW, totalH, 0, 0, totalW, headerH, [29, 41, 57]);
  drawPixelText5x7(
    rgba,
    totalW,
    totalH,
    `MICRO-TILE C${win.colStart}-${win.colStart + win.cols - 1} R${win.rowStart}-${win.rowStart + win.rows - 1}`,
    gap,
    5,
    [255, 255, 255],
    2,
  );

  const srcCellW = alignedWidth / cols;
  const srcCellH = alignedHeight / rows;

  const drawRulerFrame = (px0: number, py0: number, title: string) => {
    fillRectRgba(
      rgba,
      totalW,
      totalH,
      px0,
      py0,
      paneW,
      paneH,
      [241, 245, 249],
    );
    strokeRectRgba(
      rgba,
      totalW,
      totalH,
      px0,
      py0,
      paneW,
      paneH,
      1,
      [148, 163, 184],
    );
    drawPixelText5x7(rgba, totalW, totalH, title, px0 + 4, py0 - 10, [51, 65, 85], 1);
    for (let c = 0; c < win.cols; c++) {
      const col1 = String(win.colStart + c);
      const sz = measurePixelText5x7(col1, 1);
      const tx = Math.round(px0 + rulerPad + (c + 0.5) * tilePx - sz.width / 2);
      drawPixelText5x7(rgba, totalW, totalH, col1, tx, py0 + 8, [15, 23, 42], 1);
      drawPixelText5x7(
        rgba,
        totalW,
        totalH,
        col1,
        tx,
        py0 + paneH - 15,
        [15, 23, 42],
        1,
      );
    }
    for (let r = 0; r < win.rows; r++) {
      const row1 = String(win.rowStart + r);
      const ty = Math.round(py0 + rulerPad + (r + 0.5) * tilePx - 3);
      drawPixelText5x7(rgba, totalW, totalH, row1, px0 + 4, ty, [15, 23, 42], 1);
      drawPixelText5x7(
        rgba,
        totalW,
        totalH,
        row1,
        px0 + paneW - rulerPad + 3,
        ty,
        [15, 23, 42],
        1,
      );
    }
  };

  const paneY0 = headerH + gap;

  // Panel 1: Zoomed Photo Crop
  const p1X = gap;
  drawRulerFrame(p1X, paneY0, "1:PHOTO");
  const photoCrop = resampleRgbaBilinear(
    alignedRgba,
    alignedWidth,
    alignedHeight,
    (win.colStart - 1) * srcCellW,
    (win.rowStart - 1) * srcCellH,
    win.cols * srcCellW,
    win.rows * srcCellH,
    subW,
    subH,
  );
  for (let y = 0; y < subH; y++) {
    for (let x = 0; x < subW; x++) {
      const si = (y * subW + x) * 4;
      const di = ((paneY0 + rulerPad + y) * totalW + (p1X + rulerPad + x)) * 4;
      rgba[di] = photoCrop[si];
      rgba[di + 1] = photoCrop[si + 1];
      rgba[di + 2] = photoCrop[si + 2];
      rgba[di + 3] = 255;
    }
  }
  for (let c = 0; c <= win.cols; c++) {
    fillRectRgba(
      rgba,
      totalW,
      totalH,
      p1X + rulerPad + c * tilePx,
      paneY0 + rulerPad,
      1,
      subH,
      [15, 23, 42],
      110,
    );
  }
  for (let r = 0; r <= win.rows; r++) {
    fillRectRgba(
      rgba,
      totalW,
      totalH,
      p1X + rulerPad,
      paneY0 + rulerPad + r * tilePx,
      subW,
      1,
      [15, 23, 42],
      110,
    );
  }

  // Panel 2: Current Draft + Suspect Boxes + MARD Code per cell
  const p2X = gap * 2 + paneW;
  drawRulerFrame(p2X, paneY0, "2:DRAFT");
  for (let r = 0; r < win.rows; r++) {
    const gy = win.rowStart - 1 + r;
    for (let c = 0; c < win.cols; c++) {
      const gx = win.colStart - 1 + c;
      const idx = gy * cols + gx;
      const pid = grid[idx] ?? -1;
      const cx = p2X + rulerPad + c * tilePx;
      const cy = paneY0 + rulerPad + r * tilePx;
      const bg: [number, number, number] =
        pid >= 0 && paletteRgb[pid]
          ? [paletteRgb[pid][0], paletteRgb[pid][1], paletteRgb[pid][2]]
          : [255, 255, 255];
      fillRectRgba(rgba, totalW, totalH, cx, cy, tilePx, tilePx, bg);
      strokeRectRgba(
        rgba,
        totalW,
        totalH,
        cx,
        cy,
        tilePx,
        tilePx,
        1,
        [203, 213, 225],
      );
      if (suspectMask && suspectMask[idx]) {
        strokeRectRgba(
          rgba,
          totalW,
          totalH,
          cx + 1,
          cy + 1,
          tilePx - 2,
          tilePx - 2,
          2,
          [0, 212, 178],
        );
      }
      if (pid >= 0 && paletteCodes[pid]) {
        const lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
        const fg: [number, number, number] =
          lum > 140 ? [15, 23, 42] : [255, 255, 255];
        const code = paletteCodes[pid].slice(0, 4);
        const sz = measurePixelText5x7(code, 1);
        drawPixelText5x7(
          rgba,
          totalW,
          totalH,
          code,
          cx + Math.floor((tilePx - sz.width) / 2),
          cy + Math.floor((tilePx - sz.height) / 2),
          fg,
          1,
        );
      }
    }
  }

  // Panel 3 (optional): Horizontally mirrored bilateral symmetry reference
  if (mirrorCol0 !== null) {
    const p3X = gap * 3 + paneW * 2;
    drawRulerFrame(p3X, paneY0, "3:MIRROR-REF");
    const mCrop = resampleRgbaBilinear(
      alignedRgba,
      alignedWidth,
      alignedHeight,
      mirrorCol0 * srcCellW,
      (win.rowStart - 1) * srcCellH,
      win.cols * srcCellW,
      win.rows * srcCellH,
      subW,
      subH,
    );
    for (let y = 0; y < subH; y++) {
      for (let x = 0; x < subW; x++) {
        const si = (y * subW + (subW - 1 - x)) * 4; // mirror X!
        const di = ((paneY0 + rulerPad + y) * totalW + (p3X + rulerPad + x)) * 4;
        rgba[di] = mCrop[si];
        rgba[di + 1] = mCrop[si + 1];
        rgba[di + 2] = mCrop[si + 2];
        rgba[di + 3] = 255;
      }
    }
  }

  // Bottom confirmed palette swatches
  const footY = paneY0 + paneH + gap;
  for (let i = 0; i < confirmedPaletteIds.length; i++) {
    const pid = confirmedPaletteIds[i];
    if (pid < 0 || !paletteRgb[pid]) continue;
    const sc = i % swatchCols;
    const sr = Math.floor(i / swatchCols);
    const sx = gap + sc * 68;
    const sy = footY + sr * 24;
    fillRectRgba(rgba, totalW, totalH, sx, sy, 64, 20, [255, 255, 255]);
    fillRectRgba(rgba, totalW, totalH, sx + 1, sy + 1, 18, 18, paletteRgb[pid]);
    strokeRectRgba(rgba, totalW, totalH, sx, sy, 64, 20, 1, [148, 163, 184]);
    drawPixelText5x7(
      rgba,
      totalW,
      totalH,
      paletteCodes[pid].slice(0, 5),
      sx + 22,
      sy + 7,
      [15, 23, 42],
      1,
    );
  }

  return { rgba, width: totalW, height: totalH };
}

export function applyMicroTilePatches(input: {
  editable?: Uint8Array;
  baseGrid: readonly number[];
  cols: number;
  rows: number;
  window: MicroTileWindow;
  patches: readonly { col: number; row: number; mardCode: string | null }[];
  allowedPaletteIds?: readonly number[];
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
}): {
  grid: number[];
  appliedCount: number;
  rejectedWindowDegradation: boolean;
} {
  const { baseGrid, cols, rows, window: win } = input;
  const allowedSet =
    input.allowedPaletteIds && input.allowedPaletteIds.length > 0
      ? new Set(input.allowedPaletteIds)
      : null;

  const next = baseGrid.slice();
  const cMin = win.colStart;
  const cMax = win.colStart + win.cols - 1;
  const rMin = win.rowStart;
  const rMax = win.rowStart + win.rows - 1;
  let appliedCount = 0;

  for (const p of input.patches.slice(0, 96)) {
    if (!p || !Number.isInteger(p.col) || !Number.isInteger(p.row)) continue;
    if (p.col < cMin || p.col > cMax || p.row < rMin || p.row > rMax) continue;
    if (p.col < 1 || p.col > cols || p.row < 1 || p.row > rows) continue;
    const idx = (p.row - 1) * cols + (p.col - 1);
    if (input.editable && !input.editable[idx]) continue;
    const rawCode =
      p.mardCode === null || p.mardCode === undefined
        ? "EMPTY"
        : String(p.mardCode).trim().toUpperCase();
    if (
      rawCode === "" ||
      rawCode === "EMPTY" ||
      rawCode === "NONE" ||
      rawCode === "-1"
    ) {
      next[idx] = -1;
      appliedCount++;
    } else {
      const pid = paletteCodes.indexOf(rawCode);
      if (pid < 0 || (allowedSet && !allowedSet.has(pid))) continue;
      next[idx] = pid;
      appliedCount++;
    }
  }

  const guarded = enforceProtectedCells(next, {
    baseGrid,
    cols,
    rows,
    manualEmptyCells: input.manualEmptyCells,
    manualAnchors: input.manualAnchors,
  });
  const changed = diffGridCells(baseGrid, guarded);
  if (changed.length === 0) {
    return {
      grid: enforceProtectedCells(baseGrid, {
        baseGrid,
        cols,
        rows,
        manualEmptyCells: input.manualEmptyCells,
        manualAnchors: input.manualAnchors,
      }),
      appliedCount: 0,
      rejectedWindowDegradation: false,
    };
  }

  const beforeScore = craftScore(baseGrid, cols, rows);
  const afterScore = craftScore(guarded, cols, rows);
  if (afterScore.beads < 4 || afterScore.total < beforeScore.total - 4) {
    return {
      grid: enforceProtectedCells(baseGrid, {
        baseGrid,
        cols,
        rows,
        manualEmptyCells: input.manualEmptyCells,
        manualAnchors: input.manualAnchors,
      }),
      appliedCount: 0,
      rejectedWindowDegradation: true,
    };
  }

  return {
    grid: guarded,
    appliedCount: changed.length,
    rejectedWindowDegradation: false,
  };
}
