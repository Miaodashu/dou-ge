import { boards } from "../storage/boards";

// Indices always refer to the displayed, full-size grid. A mirror reverses
// whole rows before slicing, so clipped boards stay at the right edge.
export function boardSource(
  work: { grid: number[]; original: number[]; cfg: { w: number } },
  original: boolean,
  mirror: boolean,
) {
  const src = original ? work.original : work.grid;
  const { w } = work.cfg;
  const grid = mirror ? src.map((_, i) => src[i + w - 1 - 2 * (i % w)]) : src;
  return { src, grid };
}

export function boardLayout(
  w: number,
  h: number,
  bw: number,
  bh: number,
  parts = boards(w, h, bw, bh),
) {
  const cols = Math.ceil(w / bw),
    rows = Math.ceil(h / bh);
  const tiles = parts.map((indices, index) => {
    const x0 = indices[0] % w,
      y0 = Math.floor(indices[0] / w);
    const tileW = Math.min(bw, w - x0);
    const tileH = Math.max(1, Math.round(indices.length / tileW));
    return {
      index,
      indices,
      col: Math.floor(x0 / bw),
      row: Math.floor(y0 / bh),
      x0,
      y0,
      tileW,
      tileH,
      x1: x0 + tileW,
      y1: y0 + tileH,
    };
  });
  return {
    w,
    h,
    bw,
    bh,
    cols,
    rows,
    tiles,
    indexAt: (x: number, y: number) =>
      Math.floor(y / bh) * cols + Math.floor(x / bw),
  };
}
type Layout = ReturnType<typeof boardLayout>;

// Read only the requested sheet and (for printing) its one-cell neighbours.
export function sliceTile(
  layout: Layout,
  index: number,
  grid: number[],
  seams: boolean,
) {
  const { w, h, tiles } = layout;
  const tile = tiles[index];
  const { x0, y0, x1, y1, tileW, tileH } = tile;
  const row = (y: number) =>
    Array.from({ length: tileW }, (_, i) => grid[y * w + x0 + i]);
  const column = (x: number) =>
    Array.from({ length: tileH }, (_, i) => grid[(y0 + i) * w + x]);
  return {
    ...tile,
    position: (k: number) => ({
      x: x0 + (k % tileW),
      y: y0 + Math.floor(k / tileW),
    }),
    data: tile.indices.map((i) => grid[i]),
    seam:
      seams && tiles.length > 1
        ? {
            top: y0 > 0 ? row(y0 - 1) : undefined,
            bottom: y1 < h ? row(y1) : undefined,
            left: x0 > 0 ? column(x0 - 1) : undefined,
            right: x1 < w ? column(x1) : undefined,
          }
        : undefined,
  };
}

export function overviewPlan(layout: Layout, canvasW: number, canvasH: number) {
  const { w, h, bw, bh, tiles } = layout;
  const vertical: number[] = [];
  for (let x = bw; x < w; x += bw) vertical.push(x);
  const horizontal: number[] = [];
  for (let y = bh; y < h; y += bh) horizontal.push(y);
  const badges = tiles.map(({ index, x0, y0, tileW, tileH }) => {
    const pixelW = (tileW / w) * canvasW,
      pixelH = (tileH / h) * canvasH;
    return {
      index,
      label: "P" + (index + 1),
      x: (x0 / w) * canvasW,
      y: (y0 / h) * canvasH,
      cols: tileW,
      rows: tileH,
      showBadge: tiles.length <= 16 && pixelW >= 28 && pixelH >= 28,
    };
  });
  return { vertical, horizontal, badges };
}
