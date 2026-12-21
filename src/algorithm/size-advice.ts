import { structure } from "./structure";

export type Dimensions = { w: number; h: number };
export type Chart = Dimensions & { grid: number[] };
export type Measure = {
  silhouette: number;
  details: number | null;
  color: number;
  score: number;
  beads: number;
};
export type SizedChart = Chart & { metrics: Measure };

function fit(long: number, { w, h }: Dimensions): Dimensions {
  return w >= h
    ? { w: long, h: Math.max(1, Math.round((long * h) / w)) }
    : { w: Math.max(1, Math.round((long * w) / h)), h: long };
}
export function sizeTrials(board: Dimensions, mini: boolean) {
  const presets = mini ? [16, 20, 24, 29, 36] : [29, 52, 72, 96];
  const sizes = presets
    .map((long) => fit(long, board))
    .filter(({ w, h }) => !mini || Math.min(w, h) >= 16);
  if (mini && sizes.length === 1 && Math.max(board.w, board.h) !== 36)
    sizes.unshift({ ...board });
  return { sizes, reference: fit(mini ? 48 : 112, board) };
}

type RGB = readonly [number, number, number];
export function chartComparison(hex: readonly string[]) {
  const rgb = hex.map(
    (c) =>
      c
        .slice(1)
        .match(/../g)!
        .map((x) => parseInt(x, 16)) as unknown as RGB,
  );
  const distance = (a: number, b: number) => {
    if (a === b) return 0;
    const u = rgb[a],
      v = rgb[b];
    if (!u || !v) return 1;
    return (
      Math.hypot(
        (u[0] - v[0]) * 0.5,
        (u[1] - v[1]) * 0.74,
        (u[2] - v[2]) * 0.44,
      ) / 255
    );
  };
  return function reference(ref: Chart) {
    const subject = ref.grid.filter((x) => x >= 0).length;
    if (!subject) return null;
    const accent = Uint8Array.from(ref.grid, (v, i) => {
      if (v < 0) return 0;
      const x = i % ref.w;
      const neighbours = [
        x > 0 ? i - 1 : -1,
        x + 1 < ref.w ? i + 1 : -1,
        i - ref.w,
        i + ref.w,
      ];
      return neighbours.some(
        (k) => ref.grid[k] >= 0 && distance(v, ref.grid[k]) >= 0.28,
      )
        ? 1
        : 0;
    });
    return (candidate: Chart): Measure => {
      let intersection = 0,
        union = 0,
        matchedDetails = 0,
        details = 0,
        sim = 0;
      for (let y = 0; y < ref.h; y++)
        for (let x = 0; x < ref.w; x++) {
          const i = y * ref.w + x,
            a = ref.grid[i];
          const cx = Math.floor(((x + 0.5) * candidate.w) / ref.w);
          const cy = Math.floor(((y + 0.5) * candidate.h) / ref.h);
          const b = candidate.grid[cy * candidate.w + cx];
          if (a >= 0 || b >= 0) union++;
          if (a >= 0 && b >= 0) {
            intersection++;
            sim += 1 - distance(a, b);
          }
          if (accent[i]) {
            details++;
            if (b >= 0 && distance(a, b) <= 0.18) matchedDetails++;
          }
        }
      const silhouette = intersection / union;
      const color = sim / subject;
      const keptDetails = details >= 4 ? matchedDetails / details : null;
      return {
        silhouette,
        details: keptDetails,
        color,
        score: 0.55 * silhouette + 0.35 * (keptDetails ?? color) + 0.1 * color,
        beads: candidate.grid.filter((x) => x >= 0).length,
      };
    };
  };
}
export function chooseSize(
  trials: readonly SizedChart[],
  { singlePiece = false }: { singlePiece?: boolean } = {},
) {
  const valid = trials.filter((x) => x.metrics.beads > 0);
  if (!valid.length) return null;
  const eligible = singlePiece
    ? valid.filter(({ grid, w }) => structure(grid, w).parts.length === 1)
    : valid;
  const best = [...eligible].sort(
    (a, b) => b.metrics.score - a.metrics.score || a.w * a.h - b.w * b.h,
  )[0];
  // Pick the smallest option that reaches the estimated quality floor and
  // stays near the best option. If none does, expose that compromise.
  const near = eligible
    .filter(
      ({ metrics: m }) =>
        best &&
        m.silhouette >= 0.9 &&
        (m.details === null || m.details >= 0.78) &&
        m.score >= best.metrics.score - 0.04,
    )
    .sort((a, b) => a.w * a.h - b.w * b.h);
  const compact = [...valid].sort((a, b) => a.w * a.h - b.w * b.h)[0];
  const detail = [...valid].sort(
    (a, b) =>
      (b.metrics.details ?? b.metrics.score) -
        (a.metrics.details ?? a.metrics.score) ||
      b.metrics.score - a.metrics.score ||
      a.w * a.h - b.w * b.h,
  )[0];
  return {
    recommended: near[0] ?? best ?? null,
    compact,
    detail,
    meetsFloor: !!near.length,
  };
}
