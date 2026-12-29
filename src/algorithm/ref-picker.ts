// Isomorphic reference-image colour sampler & perceptual MARD-291 / stock matcher.
// Exact inverse of `.paint5 > img` (`object-fit: contain` + CSS `translate` +
// `rotate` + `scale` around 50% 50%), with trimmed median anti-hole/anti-glare
// filtering (drops darkest 20% shadow/hole pixels and brightest 15% glare).
import {
  CORE_PALETTE_COUNT,
  ciede2000Lab,
  oklabDistSq,
  paletteCalibrated,
  paletteCieLab,
  paletteCodes,
  paletteHex,
  paletteNamesZh,
  paletteOklab,
  rgbToCieLab,
  rgbToOklab,
} from "./color";

export type RefLayerTransform = {
  x?: number; // percentage of board width (-100..100)
  y?: number; // percentage of board height (-100..100)
  scale?: number; // 0.1..4
  angle?: number; // degrees (-180..180)
};

export type RefSampleResult = {
  rgb: [number, number, number];
  hex: string;
  sampleCount: number;
};

export type PaletteMatchItem = {
  id: number;
  code: string;
  nameZh: string;
  hex: string;
  calibrated: boolean;
  deltaE00: number;
  score: number;
  inStock: boolean;
  stockCount: number | null;
};

export type RefColorMatchResult = {
  sampledRgb: [number, number, number];
  sampledHex: string;
  best: PaletteMatchItem | null;
  topMatches: PaletteMatchItem[];
  bestInStock: PaletteMatchItem | null;
};

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function rgbToHexString([r, g, b]: readonly [
  number,
  number,
  number,
]): string {
  return (
    "#" +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
  );
}

function readBilinearRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): [number, number, number, number] | null {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return null;
  const x0 = Math.min(width - 1, Math.floor(x));
  const y0 = Math.min(height - 1, Math.floor(y));
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = x - x0;
  const ty = y - y0;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (let c = 0; c < 4; c++) {
    const top = rgba[i00 + c] * (1 - tx) + rgba[i10 + c] * tx;
    const bot = rgba[i01 + c] * (1 - tx) + rgba[i11 + c] * tx;
    out[c] = top * (1 - ty) + bot * ty;
  }
  return out;
}

/**
 * Sample cell `(cellX, cellY)` on a `cols × rows` board from a reference image
 * rendered with `object-fit: contain` + CSS `translate: x% y%` +
 * `transform: rotate(angle deg) scale(scale)`.
 */
export function sampleRefCellRgb(input: {
  rgba: Uint8ClampedArray;
  imgWidth: number;
  imgHeight: number;
  cols: number;
  rows: number;
  cellX: number;
  cellY: number;
  layer?: RefLayerTransform;
  trimDark?: number;
  trimBright?: number;
}): RefSampleResult | null {
  const {
    rgba,
    imgWidth,
    imgHeight,
    cols,
    rows,
    cellX,
    cellY,
    layer,
    trimDark = 0.2,
    trimBright = 0.15,
  } = input;
  if (
    imgWidth <= 0 ||
    imgHeight <= 0 ||
    cols <= 0 ||
    rows <= 0 ||
    cellX < 0 ||
    cellX >= cols ||
    cellY < 0 ||
    cellY >= rows ||
    rgba.length < imgWidth * imgHeight * 4
  ) {
    return null;
  }

  // Normalise board geometry to [cols, rows] units so cell (cx, cy) spans
  // [cx .. cx+1] × [cy .. cy+1], with board centre at (cols/2, rows/2).
  const boardW = cols;
  const boardH = rows;
  const fitScale = Math.min(boardW / imgWidth, boardH / imgHeight);
  const drawW = imgWidth * fitScale;
  const drawH = imgHeight * fitScale;
  const drawX = (boardW - drawW) * 0.5;
  const drawY = (boardH - drawH) * 0.5;

  const lx = Number.isFinite(layer?.x) ? layer!.x! : 0;
  const ly = Number.isFinite(layer?.y) ? layer!.y! : 0;
  const scale =
    Number.isFinite(layer?.scale) && layer!.scale! > 0 ? layer!.scale! : 1;
  const rad =
    ((Number.isFinite(layer?.angle) ? layer!.angle! : 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cxBoard = boardW * 0.5 + (lx / 100) * boardW;
  const cyBoard = boardH * 0.5 + (ly / 100) * boardH;

  const samples: { r: number; g: number; b: number; lum: number }[] = [];
  const gridN = 6;
  for (let sy = 0; sy < gridN; sy++) {
    const v = 0.14 + ((sy + 0.5) / gridN) * 0.72;
    for (let sx = 0; sx < gridN; sx++) {
      const u = 0.14 + ((sx + 0.5) / gridN) * 0.72;
      const bx = cellX + u;
      const by = cellY + v;
      const rx = bx - cxBoard;
      const ry = by - cyBoard;
      const ex = boardW * 0.5 + (rx * cos + ry * sin) / scale;
      const ey = boardH * 0.5 + (-rx * sin + ry * cos) / scale;
      const ix = (ex - drawX) / fitScale - 0.5;
      const iy = (ey - drawY) / fitScale - 0.5;
      if (ix < -0.5 || ix > imgWidth - 0.5 || iy < -0.5 || iy > imgHeight - 0.5)
        continue;
      const px = readBilinearRgba(
        rgba,
        imgWidth,
        imgHeight,
        Math.max(0, Math.min(imgWidth - 1, ix)),
        Math.max(0, Math.min(imgHeight - 1, iy)),
      );
      if (!px || px[3] < 32) continue;
      const r = clampByte(px[0]);
      const g = clampByte(px[1]);
      const b = clampByte(px[2]);
      samples.push({
        r,
        g,
        b,
        lum: 0.2126 * r + 0.7152 * g + 0.0722 * b,
      });
    }
  }

  if (!samples.length) return null;
  samples.sort((a, b) => a.lum - b.lum);
  const lo = Math.min(samples.length - 1, Math.floor(samples.length * trimDark));
  const hi = Math.max(
    lo + 1,
    Math.ceil(samples.length * (1 - trimBright)),
  );
  const trimmed = samples.slice(lo, hi);
  const medChannel = (pick: (s: (typeof trimmed)[number]) => number) => {
    const vals = trimmed.map(pick).sort((a, b) => a - b);
    const m = vals.length >> 1;
    return vals.length % 2 === 1
      ? vals[m]
      : Math.round((vals[m - 1] + vals[m]) * 0.5);
  };
  const rgb: [number, number, number] = [
    medChannel((s) => s.r),
    medChannel((s) => s.g),
    medChannel((s) => s.b),
  ];
  return {
    rgb,
    hex: rgbToHexString(rgb),
    sampleCount: samples.length,
  };
}

/**
 * Match a sampled RGB colour against MARD-291 (or MARD-221) and user stock.
 * Uses hybrid Oklab + CIEDE2000 perceptual ranking and returns Top-K matches
 * plus the closest stocked substitute when `stock` has recorded beads.
 */
export function matchReferenceColorToPalette(input: {
  rgb: readonly [number, number, number];
  topK?: number;
  includeExtended?: boolean;
  allowedIds?: readonly number[];
  stockOnly?: boolean;
  stock?: Readonly<Record<string, number>>;
  spec?: string;
}): RefColorMatchResult {
  const r = clampByte(input.rgb[0]);
  const g = clampByte(input.rgb[1]);
  const b = clampByte(input.rgb[2]);
  const sampledRgb: [number, number, number] = [r, g, b];
  const sampledHex = rgbToHexString(sampledRgb);
  const topK = Math.max(1, input.topK ?? 5);
  const maxId =
    input.includeExtended === false ? CORE_PALETTE_COUNT : paletteCodes.length;

  const srcOklab = rgbToOklab(r, g, b);
  const srcCieLab = rgbToCieLab(r, g, b);

  const basePool =
    input.allowedIds && input.allowedIds.length > 0
      ? input.allowedIds.filter(
          (id) => Number.isInteger(id) && id >= 0 && id < maxId,
        )
      : Array.from({ length: maxId }, (_, i) => i);

  const specPrefix = input.spec ? input.spec + "/" : "";
  const scoredAll: PaletteMatchItem[] = basePool.map((id) => {
    const code = paletteCodes[id];
    const stockKey = specPrefix ? specPrefix + code : code;
    const rawStock = input.stock ? input.stock[stockKey] : undefined;
    const stockCount = typeof rawStock === "number" ? rawStock : null;
    const inStock = (stockCount ?? 0) > 0;
    const de00 = ciede2000Lab(srcCieLab, paletteCieLab[id]);
    const ok = Math.sqrt(oklabDistSq(srcOklab, paletteOklab[id])) * 100;
    const score = 0.65 * de00 + 0.35 * ok;
    return {
      id,
      code,
      nameZh: paletteNamesZh[id],
      hex: paletteHex[id],
      calibrated: paletteCalibrated[id],
      deltaE00: +de00.toFixed(1),
      score,
      inStock,
      stockCount,
    };
  });

  scoredAll.sort((a, b) => a.score - b.score || a.id - b.id);
  const stockedMatches = scoredAll.filter((m) => m.inStock);
  const bestInStock = stockedMatches[0] ?? null;

  const activeList = input.stockOnly ? stockedMatches : scoredAll;
  const topMatches = activeList.slice(0, topK);

  return {
    sampledRgb,
    sampledHex,
    best: topMatches[0] ?? null,
    topMatches,
    bestInStock,
  };
}
