export type Structure = { parts: number[][]; weak: number[] };

// One depth-first pass for four-connected parts and articulation points.
// A detached single bead does not count as a second substantial piece.
export function structure(grid: number[], w: number): Structure {
  const parts: number[][] = [],
    weak: number[] = [];
  if (!Number.isInteger(w) || w < 1 || grid.length < w || w > 36)
    return { parts, weak };
  const n = Math.min(grid.length, w * 36);
  const order = new Int32Array(n),
    low = new Int32Array(n),
    size = new Int32Array(n),
    detached = new Int32Array(n),
    large = new Int32Array(n);
  let time = 0;
  function visit(i: number, parent: number, part: number[]) {
    part.push(i);
    order[i] = low[i] = ++time;
    size[i] = 1;
    for (const j of [
      i % w ? i - 1 : -1,
      i % w < w - 1 ? i + 1 : -1,
      i - w,
      i + w,
    ]) {
      if (j < 0 || j >= n || j === parent || grid[j] < 0) continue;
      if (order[j]) {
        low[i] = Math.min(low[i], order[j]);
        continue;
      }
      visit(j, i, part);
      low[i] = Math.min(low[i], low[j]);
      size[i] += size[j];
      if (low[j] >= order[i]) {
        detached[i] += size[j];
        if (size[j] >= 2) large[i]++;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (order[i] || grid[i] < 0) continue;
    const part: number[] = [];
    visit(i, -1, part);
    for (const k of part) {
      const rest = part.length - 1 - detached[k];
      if (large[k] + Number(rest >= 2) >= 2) weak.push(k);
    }
    parts.push(part.sort((a, b) => a - b));
  }
  parts.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return { parts, weak: weak.sort((a, b) => a - b) };
}
