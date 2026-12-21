export const version = "0.5.0";

export function stroke(
  grid: number[],
  w: number,
  start: number,
  end: number,
  color: number,
) {
  const next = grid.slice(),
    dx = (end % w) - (start % w),
    dy = Math.floor(end / w) - Math.floor(start / w),
    n = Math.max(1, Math.abs(dx), Math.abs(dy));
  for (let i = 0; i <= n; i++)
    next[start + Math.round((dx * i) / n) + w * Math.round((dy * i) / n)] =
      color;
  return next;
}
