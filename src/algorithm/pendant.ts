import { structure } from "./structure";
import { colors, type Frame } from "../render/render";

// Multi-source search from the largest part. Never erase a free-standing detail,
// fill a locked cell, or invent a long connecting bar across empty space.
export function connectShort(grid: number[], w: number, locked: number[]) {
  const { parts } = structure(grid, w);
  if (!parts.length) return grid;
  const out = grid.slice(),
    blocked = new Set(locked);
  const parent = new Int32Array(grid.length).fill(-1);
  const depth = new Int8Array(grid.length);
  const queue = parts[0].slice();
  for (const k of queue) parent[k] = k;
  for (const k of queue) {
    if (depth[k] >= 2) continue;
    for (const j of [
      k - w,
      k + w,
      k % w ? k - 1 : -1,
      k % w < w - 1 ? k + 1 : -1,
    ]) {
      if (grid[j] !== -1 || parent[j] !== -1 || blocked.has(j)) continue;
      parent[j] = k;
      depth[j] = depth[k] + 1;
      queue.push(j);
    }
  }
  for (const part of parts.slice(1)) {
    const near = part
      .flatMap((k) => [
        k - w,
        k + w,
        k % w ? k - 1 : -1,
        k % w < w - 1 ? k + 1 : -1,
      ])
      .filter((j) => parent[j] >= 0)
      .sort((a, b) => depth[a] - depth[b])[0];
    if (near === undefined) continue;
    let root = near;
    while (parent[root] !== root) root = parent[root];
    for (let j = near; j !== root; j = parent[j]) out[j] = grid[root];
  }
  // Accept an extra bead
  // only if recomputing articulation points proves a strict improvement.
  const added = out.flatMap((id, i) => (id >= 0 && grid[i] < 0 ? [i] : []));
  if (added.length <= 12) {
    let weak = structure(out, w).weak;
    // Try one-bead gussets at the original joints too. Bound extra filling
    // so a complex silhouette cannot drift or stall touch interaction.
    const attempts = [...new Set([...added, ...weak])].slice(0, 12);
    for (const i of attempts) {
      for (const j of [
        i - w,
        i + w,
        i % w ? i - 1 : -1,
        i % w < w - 1 ? i + 1 : -1,
      ]) {
        if (!weak.length || out[j] !== -1 || blocked.has(j)) continue;
        const support = [
          j - w,
          j + w,
          j % w ? j - 1 : -1,
          j % w < w - 1 ? j + 1 : -1,
        ].filter((k) => out[k] >= 0);
        if (support.length < 2 || support.length === 4) continue;
        out[j] = out[i];
        const next = structure(out, w).weak;
        if (next.length < weak.length) weak = next;
        else out[j] = -1;
      }
    }
  }
  return out;
}

// Optional upper-body crop based on contrast and occupied area, not face detection.
export function focusFrame(
  grid: number[],
  w: number,
  h: number,
  aspect: number,
): Frame {
  const l = colors.map(
    (c) =>
      [1, 3, 5].reduce((s, i) => s + parseInt(c.slice(i, i + 2), 16), 0) / 765,
  );
  let mass = 0,
    x = 0,
    y = 0;
  grid.forEach((id, i) => {
    if (id < 0) return;
    const row = Math.floor(i / w),
      col = i % w;
    const contrast = [
      i - w,
      i + w,
      col ? i - 1 : -1,
      col < w - 1 ? i + 1 : -1,
    ].reduce(
      (s, j) => s + (grid[j] >= 0 ? Math.abs(l[id] - l[grid[j]]) : 0),
      0,
    );
    const weight =
      (0.25 + contrast) * Math.exp(-(((row / h - 0.34) / 0.25) ** 2));
    mass += weight;
    x += (col + 0.5) * weight;
    y += (row + 0.5) * weight;
  });
  const zoom = 1.8;
  function pan(point: number, size: number, image: number) {
    if (!mass || image * zoom <= size) return 0.5;
    return Math.min(
      1,
      Math.max(
        0,
        ((point / mass - (size - image) / 2) * zoom - size / 2) /
          (image * zoom - size),
      ),
    );
  }
  return {
    zoom,
    x: pan(x, w, Math.min(w, h * aspect)),
    y: pan(y, h, Math.min(h, w / aspect)),
  };
}
