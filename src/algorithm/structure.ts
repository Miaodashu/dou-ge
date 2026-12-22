export type Structure = { parts: number[][]; weak: number[] };

// One depth-first pass for four-connected parts and articulation points.
// A detached single bead does not count as a second substantial piece.
//
// The traversal is iterative (explicit stack) so that large boards do not
// exhaust the V8 call stack: a full 128x128 serpentine chain is 16,384 cells,
// far past the default recursion limit.
//
// maxDim keeps the historical contract: called with two arguments it still
// refuses w > 36 and clips the scan to w * 36 cells. Pass a larger maxDim
// (for example 128) to opt into bigger boards.
export function structure(grid: number[], w: number, maxDim = 36): Structure {
  const parts: number[][] = [],
    weak: number[] = [];
  const dim = Number.isInteger(maxDim) && maxDim >= 1 ? maxDim : 36;
  if (!Number.isInteger(w) || w < 1 || grid.length < w || w > dim)
    return { parts, weak };
  const n = Math.min(grid.length, w * dim);
  const order = new Int32Array(n),
    low = new Int32Array(n),
    size = new Int32Array(n),
    detached = new Int32Array(n),
    large = new Int32Array(n),
    parent = new Int32Array(n).fill(-1),
    // Neighbour cursor: 0 left, 1 right, 2 up, 3 down.
    cursor = new Uint8Array(n);
  let time = 0;
  const stack: number[] = [];
  const neighbour = (i: number, k: number) =>
    k === 0
      ? i % w
        ? i - 1
        : -1
      : k === 1
        ? i % w < w - 1
          ? i + 1
          : -1
        : k === 2
          ? i - w
          : i + w;
  for (let root = 0; root < n; root++) {
    if (order[root] || grid[root] < 0) continue;
    const part: number[] = [];
    order[root] = low[root] = ++time;
    size[root] = 1;
    part.push(root);
    stack.push(root);
    while (stack.length) {
      const i = stack[stack.length - 1];
      let descended = false;
      while (cursor[i] < 4) {
        const j = neighbour(i, cursor[i]++);
        if (j < 0 || j >= n || j === parent[i] || grid[j] < 0) continue;
        if (order[j]) {
          if (order[j] < low[i]) low[i] = order[j];
          continue;
        }
        order[j] = low[j] = ++time;
        size[j] = 1;
        parent[j] = i;
        part.push(j);
        stack.push(j);
        descended = true;
        break;
      }
      if (descended) continue;
      stack.pop();
      const p = parent[i];
      if (p < 0) continue;
      if (low[i] < low[p]) low[p] = low[i];
      size[p] += size[i];
      if (low[i] >= order[p]) {
        detached[p] += size[i];
        if (size[i] >= 2) large[p]++;
      }
    }
    for (const k of part) {
      const rest = part.length - 1 - detached[k];
      if (large[k] + Number(rest >= 2) >= 2) weak.push(k);
    }
    parts.push(part.sort((a, b) => a - b));
  }
  parts.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return { parts, weak: weak.sort((a, b) => a - b) };
}
