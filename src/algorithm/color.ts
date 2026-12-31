import corePalette from "../assets/palette.json";
import palette291Entries from "../assets/palette-mard-291.json";

export type RGBTuple = readonly [number, number, number];
export type OklabTuple = readonly [number, number, number];

// Exact sRGB -> Linear RGB lookup table (matches engine baseline precision).
export const srgbLinear = Float64Array.from({ length: 256 }, (_, v) =>
  v <= 10.314 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4,
);

export function rgbToOklab(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const rl = srgbLinear[r],
    gl = srgbLinear[g],
    bl = srgbLinear[b];
  return linearToOklab(rl, gl, bl);
}

export function linearToOklab(
  rl: number,
  gl: number,
  bl: number,
): [number, number, number] {
  const l = Math.cbrt(0.412221 * rl + 0.536333 * gl + 0.051446 * bl),
    m = Math.cbrt(0.211903 * rl + 0.6807 * gl + 0.107397 * bl),
    s = Math.cbrt(0.088302 * rl + 0.281719 * gl + 0.629979 * bl);
  return [
    0.210454 * l + 0.793618 * m - 0.004072 * s,
    1.977998 * l - 2.428592 * m + 0.450594 * s,
    0.025904 * l + 0.782772 * m - 0.808676 * s,
  ];
}

export function oklabDistSq(
  a: readonly number[],
  b: readonly number[],
): number {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

// sRGB (0..255) -> CIE 1976 L*a*b* (D65 2-degree observer)
export function rgbToCieLab(
  r: number,
  g: number,
  b: number,
): [number, number, number] {
  const rl = srgbLinear[r],
    gl = srgbLinear[g],
    bl = srgbLinear[b];
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047,
    y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl,
    z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / 1.08883;
  const f = (t: number) =>
    t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;
  const fx = f(x),
    fy = f(y),
    fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

// Sharma, Wu & Dalal (2005) CIEDE2000 perceptual color difference (ΔE00).
export function ciede2000Lab(
  lab1: readonly number[],
  lab2: readonly number[],
): number {
  const [L1, a1, b1] = lab1,
    [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1),
    C2 = Math.hypot(a2, b2);
  const meanC = (C1 + C2) * 0.5;
  const c7 = meanC ** 7;
  const G = 0.5 * (1 - Math.sqrt(c7 / (c7 + 6103515625))); // 25^7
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
  const kl = dLp / SL,
    kc = dCp / SC,
    kh = dHp / SH;
  return Math.sqrt(Math.max(0, kl * kl + kc * kc + kh * kh + RT * kc * kh));
}

export function parseHexRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

export type PaletteEntry = {
  code: string;
  hex: string;
  nameZh: string;
  series: string;
  calibrated: boolean;
};

export const CORE_PALETTE_COUNT = Object.keys(corePalette).length; // 221
export const CATALOG_MARD_221 = "MARD-221/v1";
export const CATALOG_MARD_249 = "MARD-249/v1";
export const CATALOG_MARD_291 = "MARD-291/v1";
export const scanCatalog = CATALOG_MARD_249;
export type CatalogMode = "249" | "221" | "291";

export const paletteEntries: readonly PaletteEntry[] = palette291Entries;
export const paletteCodes: string[] = paletteEntries.map((item) => item.code);
export const paletteHex: string[] = paletteEntries.map((item) => item.hex);
export const paletteNamesZh: string[] = paletteEntries.map(
  (item) => item.nameZh,
);
export const paletteCalibrated: boolean[] = paletteEntries.map(
  (item) => item.calibrated,
);
export const corePaletteIds: number[] = Array.from(
  { length: CORE_PALETTE_COUNT },
  (_, i) => i,
);
export const solidPaletteIds: number[] = paletteEntries.flatMap((item, i) =>
  i < CORE_PALETTE_COUNT || item.series === "R" ? [i] : [],
);
const solidPaletteIdSet: ReadonlySet<number> = new Set(solidPaletteIds);
export const allPaletteIds: number[] = Array.from(
  { length: paletteEntries.length },
  (_, i) => i,
);

export function isSolidPaletteId(id: number): boolean {
  return solidPaletteIdSet.has(id);
}

export function isSpecialOpticalPaletteId(id: number): boolean {
  return (
    Number.isInteger(id) &&
    id >= CORE_PALETTE_COUNT &&
    id < paletteEntries.length &&
    !solidPaletteIdSet.has(id)
  );
}

export function paletteIdsForCatalog(
  mode: CatalogMode | string | undefined,
): number[] {
  if (mode === "221" || mode === CATALOG_MARD_221) return corePaletteIds;
  if (mode === "291" || mode === CATALOG_MARD_291) return allPaletteIds;
  return solidPaletteIds;
}

export function inferCatalogVersionForGrid(grid: readonly number[]): string {
  if (grid.some((id) => isSpecialOpticalPaletteId(id))) return CATALOG_MARD_291;
  if (grid.some((id) => id >= CORE_PALETTE_COUNT)) return CATALOG_MARD_249;
  return CATALOG_MARD_221;
}
export const paletteRgb: [number, number, number][] =
  paletteHex.map(parseHexRgb);
export const paletteOklab: [number, number, number][] = paletteRgb.map(
  ([r, g, b]) => rgbToOklab(r, g, b),
);
export const paletteCieLab: [number, number, number][] = paletteRgb.map(
  ([r, g, b]) => rgbToCieLab(r, g, b),
);
export const paletteOklabDistSq: number[][] = paletteOklab.map((a) =>
  paletteOklab.map((b) => oklabDistSq(a, b)),
);
export const paletteDeltaE00: number[][] = paletteCieLab.map((a, i) =>
  paletteCieLab.map((b, j) => (i === j ? 0 : ciede2000Lab(a, b))),
);

// Unified perceptual distance in [0..255]-calibrated units combining Oklab + ΔE00.
export function perceptualGapRgb(
  a: readonly number[],
  b: readonly number[],
): number {
  const r1 = Math.max(0, Math.min(255, Math.round(a[0]))),
    g1 = Math.max(0, Math.min(255, Math.round(a[1]))),
    b1 = Math.max(0, Math.min(255, Math.round(a[2]))),
    r2 = Math.max(0, Math.min(255, Math.round(b[0]))),
    g2 = Math.max(0, Math.min(255, Math.round(b[1]))),
    b2 = Math.max(0, Math.min(255, Math.round(b[2])));
  const ok =
    Math.sqrt(oklabDistSq(rgbToOklab(r1, g1, b1), rgbToOklab(r2, g2, b2))) *
    255;
  const de = ciede2000Lab(rgbToCieLab(r1, g1, b1), rgbToCieLab(r2, g2, b2));
  return 0.65 * ok + 0.35 * de;
}

export const paletteGap: number[][] = paletteOklab.map((_, i) =>
  paletteOklab.map((__, j) =>
    i === j
      ? 0
      : 0.65 * Math.sqrt(paletteOklabDistSq[i][j]) * 255 +
        0.35 * paletteDeltaE00[i][j],
  ),
);

// Perceptual substitute finder among an allowed subset of palette IDs.
export function nearestSubstitute(
  targetId: number,
  allowedIds: readonly number[],
): { id: number; deltaE00: number; oklabDistSq: number } | null {
  if (targetId < 0 || targetId >= paletteCodes.length || !allowedIds.length)
    return null;
  let bestId = -1,
    bestDE = Infinity,
    bestOk = Infinity;
  for (const cand of allowedIds) {
    if (cand < 0 || cand >= paletteCodes.length) continue;
    const de = paletteDeltaE00[targetId][cand],
      ok = paletteOklabDistSq[targetId][cand];
    if (de < bestDE - 1e-9 || (Math.abs(de - bestDE) <= 1e-9 && ok < bestOk)) {
      bestId = cand;
      bestDE = de;
      bestOk = ok;
    }
  }
  return bestId < 0
    ? null
    : { id: bestId, deltaE00: bestDE, oklabDistSq: bestOk };
}
