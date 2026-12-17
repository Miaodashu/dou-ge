import { colors } from "../render/render";
export type Box = { x: number; y: number; width: number; height: number };
export function selection(a: number, b: number, w: number): Box {
  const x = a % w,
    y = Math.floor(a / w),
    u = b % w,
    v = Math.floor(b / w);
  return {
    x: Math.min(x, u),
    y: Math.min(y, v),
    width: Math.abs(x - u) + 1,
    height: Math.abs(y - v) + 1,
  };
}
export type Adjustment =
  | { kind: "净化杂色"; strength: number }
  | { kind: "局部换色"; from: number; to: number }
  | { kind: "借用方案"; source: number[] }
  | { kind: "五官微移"; dx: number; dy: number };
const rgb = colors.map((c) =>
  c
    .slice(1)
    .match(/../g)!
    .map((x) => parseInt(x, 16)),
);
function distance(a: number, b: number) {
  const [r, g, z] = rgb[a],
    [R, G, Z] = rgb[b];
  return Math.sqrt(
    0.3 * (r - R) ** 2 + 0.59 * (g - G) ** 2 + 0.11 * (z - Z) ** 2,
  );
}
// Read exclusively from the pre-adjustment grid, even when moving a feature.
export function retouch(
  grid: number[],
  w: number,
  area: Box,
  op: Adjustment,
  protect?: number[],
) {
  const out = grid.slice(),
    { x, y, width, height } = area;
  const right = x + width - 1,
    bottom = y + height - 1;
  for (let v = y; v <= bottom; v++)
    for (let u = x; u <= right; u++) {
      const i = v * w + u,
        id = grid[i];
      if (protect && protect[i] !== id) continue;
      if (op.kind === "借用方案") {
        out[i] = op.source[i] ?? id;
        continue;
      }
      if (id < 0) continue;
      if (op.kind === "局部换色") {
        if (id === op.from && op.to >= 0) out[i] = op.to;
        continue;
      }
      if (op.kind === "五官微移") {
        const a = Math.max(x, Math.min(right, u - op.dx)),
          b = Math.max(y, Math.min(bottom, v - op.dy));
        const other = grid[b * w + a];
        if (other >= 0) out[i] = other;
        continue;
      }
      // Skip strokes, highlights and weak majorities. A diagonal alone cannot win.
      const ring = [-w - 1, -w, 1 - w, -1, 1, w - 1, w, w + 1].map((d, k) =>
        (!u && [0, 3, 5].includes(k)) || (u === w - 1 && [2, 4, 7].includes(k))
          ? -1
          : (grid[i + d] ?? -1),
      );
      if (ring.some((n) => n < 0)) continue;
      // At normal strength, preserve connected shading and the tips of lines.
      if (op.strength < 75 && ring.includes(id)) continue;
      if (
        [
          [0, 7],
          [1, 6],
          [2, 5],
          [3, 4],
        ].some(([a, b]) => ring[a] === id && ring[b] === id)
      )
        continue;
      const votes = new Map<number, number>();
      for (const n of ring) votes.set(n, (votes.get(n) ?? 0) + 1);
      const min = op.strength < 35 ? 7 : op.strength < 75 ? 6 : 5;
      for (const [n, count] of votes)
        if (
          n !== id &&
          count >= min &&
          [1, 3, 4, 6].filter((k) => ring[k] === n).length >= 2 &&
          distance(n, id) <= 8 + op.strength * 0.64
        )
          out[i] = n;
    }
  return out;
}
