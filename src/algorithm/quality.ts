import { colors } from "../render/render";
// P0 S2: category-aware candidates derived from the existing three designs.
// Pure and local. No detection, no new palette entries, no occupancy changes.
export const CATEGORIES = ["人像", "宠物", "动漫"] as const;
export type Category = (typeof CATEGORIES)[number];
export type Candidate = {
  kind: Category | "无";
  grid: number[];
  changed: number;
};

const rgb = colors.map((hex) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)),
);
const lum = rgb.map((c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]);
const chroma = rgb.map((c) => Math.max(...c) - Math.min(...c));

function gap(a: number, b: number) {
  const [r, g, z] = rgb[a],
    [R, G, Z] = rgb[b];
  return Math.sqrt(
    0.3 * (r - R) ** 2 + 0.59 * (g - G) ** 2 + 0.11 * (z - Z) ** 2,
  );
}
// Strokes, highlights and saturated accents are evidence, never noise.
const anchor = (id: number) => lum[id] < 70 || lum[id] > 246 || chroma[id] > 90;

export function changed(a: number[], b: number[]) {
  return a.reduce((n, v, i) => n + Number(b[i] !== v), 0);
}

export function hashGrid(grid: number[]) {
  let h = 0x811c9dc5;
  for (const v of grid) h = Math.imul(h ^ (v + 1), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

function ring(i: number, w: number, size: number) {
  const x = i % w,
    out: number[] = [];
  if (x) out.push(i - 1);
  if (x < w - 1) out.push(i + 1);
  if (i - w >= 0) out.push(i - w);
  if (i + w < size) out.push(i + w);
  return out;
}

// Only an isolated cell surrounded by four filled neighbours can be a speck.
function merge(
  base: number[],
  w: number,
  limit: number,
  tone: number,
  keep: Set<number>,
) {
  const out = base.slice();
  for (let i = 0; i < base.length; i++) {
    const id = base[i];
    if (id < 0 || anchor(id) || keep.has(i)) continue;
    const ns = ring(i, w, base.length);
    if (ns.length !== 4 || ns.some((k) => base[k] < 0)) continue;
    if (ns.some((k) => base[k] === id)) continue;
    const votes = new Map<number, number>();
    for (const k of ns) votes.set(base[k], (votes.get(base[k]) ?? 0) + 1);
    const top = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (!top || top[1] < 3) continue;
    const d = top[0];
    if (anchor(d) || gap(id, d) > limit) continue;
    // Preserve diagonal strands and the edge of contrasting features.
    if (
      [-w - 1, -w + 1, w - 1, w + 1].some(
        (offset) => base[i + offset] === id,
      ) ||
      ns.some((k) => Math.abs(lum[id] - lum[base[k]]) > 48)
    )
      continue;
    if (Math.abs(lum[id] - lum[d]) > tone) continue;
    out[i] = d;
  }
  return out;
}

// Bridge a one-cell gap only where the line pass found a dark stroke.
// Require a filled, non-highlight cell and independent line evidence.
function bridge(
  base: number[],
  w: number,
  mark: number[] | undefined,
  keep: Set<number>,
) {
  const out = base.slice(),
    size = base.length;
  if (!mark || mark.length !== size) return out;
  for (let i = 0; i < size; i++) {
    if (base[i] < 0 || lum[base[i]] > 224 || lum[base[i]] < 70 || keep.has(i))
      continue;
    if (mark[i] < 0 || lum[mark[i]] >= 100 || lum[mark[i]] + 15 > lum[base[i]])
      continue;
    const axes: number[][] = [];
    if (i % w && i % w < w - 1) axes.push([i - 1, i + 1]);
    if (i - w >= 0 && i + w < size) axes.push([i - w, i + w]);
    if (i % w && i % w < w - 1 && i >= w && i + w < size) {
      axes.push([i - w - 1, i + w + 1], [i - w + 1, i + w - 1]);
    }
    for (const [a, b] of axes) {
      if (base[a] < 0 || base[a] !== base[b] || lum[base[a]] >= 70) continue;
      out[i] = base[a];
      break;
    }
  }
  return out;
}

function wrap(base: number[], grid: number[], kind: Category): Candidate {
  return { kind, grid, changed: changed(base, grid) };
}

export function candidate(
  base: number[],
  w: number,
  h: number,
  kind: Category | string,
  mark?: number[],
  keep?: Iterable<number>,
): Candidate {
  const protectedCells = new Set<number>(keep ?? []);
  if (kind === "人像")
    return wrap(base, merge(base, w, 21, 17, protectedCells), kind);
  if (kind === "宠物")
    return wrap(base, merge(base, w, 29, 26, protectedCells), kind);
  if (kind === "动漫")
    return wrap(base, bridge(base, w, mark, protectedCells), kind);
  return { kind: "无", grid: base, changed: 0 };
}

export function boxCells(box: number[], w: number, h: number) {
  const [x0, y0, x1, y1] = [
    Math.min(box[0], box[2]),
    Math.min(box[1], box[3]),
    Math.max(box[0], box[2]),
    Math.max(box[1], box[3]),
  ];
  const out: number[] = [];
  for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++)
    for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++)
      out.push(y * w + x);
  return out;
}
