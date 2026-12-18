import { stroke } from "../storage/records";
export function box(w: number, a: number, b: number) {
  const x = Math.min(a % w, b % w),
    y = Math.floor(Math.min(a, b) / w);
  return { x, y, r: Math.max(a % w, b % w), d: Math.floor(Math.max(a, b) / w) };
}
export function draw(
  grid: number[],
  w: number,
  a: number,
  b: number,
  id: number,
  tool: string,
) {
  const old = grid[a];
  if (tool === "换色")
    return old < 0 ? grid : grid.map((v) => (v === old ? id : v));
  if (tool === "填充") {
    if (id === old) return grid;
    const next = grid.slice(),
      q = [a];
    next[a] = id;
    for (const i of q)
      for (const k of [
        i - w,
        i + w,
        i % w ? i - 1 : -1,
        i % w < w - 1 ? i + 1 : -1,
      ]) {
        if (next[k] === old) {
          next[k] = id;
          q.push(k);
        }
      }
    return next;
  }
  const { x, y, r, d } = box(w, a, b);
  if (tool === "矩形") {
    const tl = y * w + x,
      tr = y * w + r,
      bl = d * w + x,
      br = d * w + r;
    return stroke(
      stroke(stroke(stroke(grid, w, tl, tr, id), w, tr, br, id), w, br, bl, id),
      w,
      bl,
      tl,
      id,
    );
  }
  if (tool === "椭圆") {
    const next = grid.slice(),
      n = (r - x + d - y + 1) * 6;
    for (let k = 0; k < n; k++) {
      const t = (k / n) * 2 * Math.PI;
      next[
        Math.round((x + r + (r - x) * Math.cos(t)) / 2) +
          w * Math.round((y + d + (d - y) * Math.sin(t)) / 2)
      ] = id;
    }
    return next;
  }
  return stroke(grid, w, a, b, tool === "橡皮" ? -1 : id);
}
export function move(
  g: number[],
  w: number,
  s: ReturnType<typeof box>,
  dx: number,
  dy: number,
  action: string,
) {
  const next = g.slice(),
    h = g.length / w;
  const clipped =
    s.x + dx < 0 || s.r + dx >= w || s.y + dy < 0 || s.d + dy >= h;
  if (action === "移动选区")
    for (let y = s.y; y <= s.d; y++)
      next.fill(-1, y * w + s.x, y * w + s.r + 1);
  for (let y = s.y; y <= s.d; y++)
    for (let x = s.x; x <= s.r; x++) {
      const i = (action === "水平翻转" ? s.r + s.x - x : x) + dx,
        j = (action === "垂直翻转" ? s.d + s.y - y : y) + dy;
      if (i >= 0 && i < w && j >= 0 && j < h) next[j * w + i] = g[y * w + x];
    }
  return { next, clipped };
}
