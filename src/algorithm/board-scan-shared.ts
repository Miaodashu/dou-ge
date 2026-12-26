export function validBoardSize(cols: number, rows: number) {
  return [cols, rows].every((n) => Number.isInteger(n) && n >= 4 && n <= 128);
}

export function assertBoardSize(cols: number, rows: number) {
  if (!validBoardSize(cols, rows)) throw Error("宽高必须是 4 到 128 的整数");
}

export function pointInNormalizedRegions(
  nx: number,
  ny: number,
  regions: readonly (readonly [number, number, number, number])[] | undefined,
): boolean {
  if (!regions?.length) return false;
  for (const r of regions) {
    if (
      nx >= Math.min(r[0], r[2]) &&
      nx <= Math.max(r[0], r[2]) &&
      ny >= Math.min(r[1], r[3]) &&
      ny <= Math.max(r[1], r[3])
    ) {
      return true;
    }
  }
  return false;
}

// A cell whose bounding box (plus a small safety margin) overlaps a watermark
// rectangle has part of its annulus contaminated by text strokes, so it must
// enter the watermark mask rather than leak into the "clean perimeter" ring.
export function cellTouchesNormalizedRegions(
  i: number,
  j: number,
  w: number,
  h: number,
  regions: readonly (readonly [number, number, number, number])[] | undefined,
  padCells = 0.25,
): boolean {
  if (!regions?.length || w <= 0 || h <= 0) return false;
  const cx0 = (i - padCells) / w;
  const cx1 = (i + 1 + padCells) / w;
  const cy0 = (j - padCells) / h;
  const cy1 = (j + 1 + padCells) / h;
  for (const r of regions) {
    const rx0 = Math.min(r[0], r[2]);
    const rx1 = Math.max(r[0], r[2]);
    const ry0 = Math.min(r[1], r[3]);
    const ry1 = Math.max(r[1], r[3]);
    if (cx1 >= rx0 && cx0 <= rx1 && cy1 >= ry0 && cy0 <= ry1) {
      return true;
    }
  }
  return false;
}
