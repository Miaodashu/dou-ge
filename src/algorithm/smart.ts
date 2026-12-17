import { colors } from "../render/render";

export type Evidence = {
  ink: number;
  light: number;
  coverage: number;
  mean: number[];
};
export const scale = 8;
const rgb = colors.map((c) =>
  c
    .slice(1)
    .match(/../g)!
    .map((x) => parseInt(x, 16)),
);
function lum(c: number[]) {
  return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
}
const light = rgb.map(lum);
function distance(a: number[], b: number[]) {
  return Math.hypot(
    0.55 * (a[0] - b[0]),
    0.75 * (a[1] - b[1]),
    0.36 * (a[2] - b[2]),
  );
}
// Sample the aligned reference, without averaging dark lines into the fill.
export function sample(
  data: Uint8ClampedArray,
  w: number,
  h: number,
): Evidence[] {
  return Array.from({ length: w * h }, (_, i) => {
    let ink = 0,
      bright = 0,
      n = 0;
    const mean = [0, 0, 0];
    for (let y = 0; y < scale; y++)
      for (let x = 0; x < scale; x++) {
        const k =
          4 *
          ((Math.floor(i / w) * scale + y) * w * scale + (i % w) * scale + x);
        if (data[k + 3] < 128) continue;
        const l = 0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2];
        ink += Math.max(0, Math.min(1, (145 - l) / 65));
        if (l > 205) bright++;
        for (let j = 0; j < 3; j++) mean[j] += data[k + j];
        n++;
      }
    return {
      coverage: n / (scale * scale),
      ink: ink / (n || 1),
      light: bright / (n || 1),
      mean: mean.map((v) => v / (n || 1)),
    };
  });
}
export async function analyze(src: string, w: number, h: number) {
  const im = new Image();
  im.src = src;
  await im.decode();
  const c = document.createElement("canvas");
  c.width = w * scale;
  c.height = h * scale;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(im, 0, 0, c.width, c.height);
  return sample(ctx.getImageData(0, 0, c.width, c.height).data, w, h);
}
export type Fix = "五官校正" | "修补断线" | "色块整理" | "暗部偏色";
export const fixes: Fix[] = ["五官校正", "修补断线", "色块整理", "暗部偏色"];
export type Suggestion = { kind: Fix; changes: [number, number][] };
export function suggest(
  g: number[],
  w: number,
  ref: Evidence[] | undefined,
  strength: number,
) {
  const proposals: Suggestion[] = [],
    reserved = new Set<number>();
  const dark = (i: number) => g[i] >= 0 && light[g[i]] < 110;
  const pale = (i: number) => g[i] >= 0 && light[g[i]] > 155;
  function step(i: number, dx: number, dy: number) {
    const x = (i % w) + dx,
      k = i + dx + dy * w;
    return x < 0 || x >= w || k < 0 || k >= g.length ? -1 : k;
  }
  const dirs = [
    [0, -1],
    [0, 1],
    [-1, 0],
    [1, 0],
  ];
  const near = (i: number) =>
    dirs.map(([x, y]) => step(i, x, y)).filter((k) => k >= 0);
  function add(kind: Fix, changes: [number, number][]) {
    if (
      changes.length === 0 ||
      changes.some(([i, id]) => reserved.has(i) || g[i] < 0 || id < 0)
    )
      return;
    for (const [i] of changes) reserved.add(i);
    proposals.push({ kind, changes });
  }
  function components(
    same: (i: number, k: number) => boolean,
    accept: (i: number) => boolean,
  ) {
    const visited = new Uint8Array(g.length),
      parts: number[][] = [];
    for (let i = 0; i < g.length; i++) {
      if (visited[i] || !accept(i)) continue;
      const part = [i];
      visited[i] = 1;
      for (const j of part)
        for (const k of near(j))
          if (!visited[k] && same(i, k)) {
            visited[k] = 1;
            part.push(k);
          }
      parts.push(part);
    }
    return parts;
  }
  if (ref) {
    // Search rigid one-cell translations of small dark marks on light material.
    // Evaluate both newly covered and vacated pixels against the original.
    for (const part of components((_, k) => dark(k), dark)) {
      if (part.length > Math.min(42, Math.max(6, g.length * 0.016))) continue;
      const inside = new Set(part),
        border = [...new Set(part.flatMap(near).filter((k) => !inside.has(k)))];
      if (
        border.length < 4 ||
        border.some((k) => !pale(k) || ref[k].coverage < 0.85)
      )
        continue;
      let best = 0.48 - strength * 0.002,
        move: [number, number][] = [];
      for (const [dx, dy] of dirs) {
        const dest = part.map((j) => step(j, dx, dy));
        if (
          dest.some(
            (k) =>
              k < 0 ||
              (!inside.has(k) &&
                (!pale(k) || near(k).some((j) => dark(j) && !inside.has(j)))),
          )
        )
          continue;
        const gone = part.filter((j) => !dest.includes(j)),
          entered = dest.filter((j) => !inside.has(j));
        if (
          !gone.length ||
          gone.some((k) => ref[k].ink > 0.36) ||
          entered.some((k) => ref[k].light > 0.85)
        )
          continue;
        const gain =
          entered.reduce((v, k) => v + ref[k].ink, 0) -
          gone.reduce((v, k) => v + ref[k].ink, 0);
        if (gain / gone.length <= best) continue;
        best = gain / gone.length;
        move = [];
        dest.forEach((k, j) => {
          if (g[k] !== g[part[j]]) move.push([k, g[part[j]]]);
        });
        for (const j of gone) {
          const fill = border.reduce((a, b) =>
            distance(ref[j].mean, rgb[g[a]]) < distance(ref[j].mean, rgb[g[b]])
              ? a
              : b,
          );
          move.push([j, g[fill]]);
        }
      }
      add("五官校正", move);
    }
    for (let i = 0; i < g.length; i++) {
      if (
        !pale(i) ||
        ref[i].coverage < 0.9 ||
        ref[i].ink < 0.51 - strength * 0.0028 ||
        ref[i].light > 0.55
      )
        continue;
      for (const [dx, dy] of [
        [1, 0],
        [0, 1],
        [1, 1],
        [1, -1],
      ]) {
        const a = step(i, dx, dy),
          b = step(i, -dx, -dy);
        if (
          !dark(a) ||
          !dark(b) ||
          ref[a].ink < 0.21 ||
          ref[b].ink < 0.21 ||
          reserved.has(a) ||
          reserved.has(b)
        )
          continue;
        if (near(i).filter(dark).length >= 3) continue;
        add("修补断线", [[i, g[ref[a].ink > ref[b].ink ? a : b]]]);
        break;
      }
    }
  }
  // Compare the chroma of dark fills to the aligned source. Only offer a
  // neutral already in the local palette, and keep warm shadows if supported.
  if (ref) {
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    for (const { from, to } of pairs(g, w)) {
      if (
        light[from] > 110 ||
        light[to] > 110 ||
        spread(rgb[from]) < 30 ||
        spread(rgb[to]) > 8 ||
        Math.abs(light[from] - light[to]) > 30
      )
        continue;
      for (let i = 0; i < g.length; i++) {
        if (g[i] !== from) continue;
        const e = ref[i];
        if (
          e.coverage < 0.9 ||
          lum(e.mean) > 138 ||
          spread(e.mean) > 8 + strength * 0.32 ||
          e.light > 0.15
        )
          continue;
        if (near(i).filter(dark).length < 2) continue;
        add("暗部偏色", [[i, to]]);
      }
    }
  }
  // Merge small weakly contrasting patches with a dominant bordering shade.
  for (const part of components(
    (i, k) => g[i] === g[k],
    (i) => g[i] >= 0,
  )) {
    if (
      part.length > 1 + Math.floor(strength / 24) ||
      part.some((i) => reserved.has(i))
    )
      continue;
    const id = g[part[0]],
      votes = new Map<number, number>();
    let edges = 0;
    for (const i of part)
      for (const k of near(i))
        if (g[k] !== id) {
          edges++;
          if (g[k] >= 0) votes.set(g[k], (votes.get(g[k]) ?? 0) + 1);
        }
    const top = [...votes].sort((a, b) => b[1] - a[1])[0];
    if (!top || top[1] < Math.max(3, edges * (0.81 - strength * 0.003)))
      continue;
    const to = top[0],
      diff = distance(rgb[id], rgb[to]);
    if (diff > 14 + strength * 0.46 || light[id] < 15 || light[id] > 246)
      continue;
    if (
      part.some((i) => {
        const e = ref?.[i];
        return (
          e &&
          (e.coverage < 0.8 ||
            (strength < 70 &&
              light[id] < 90 &&
              distance(e.mean, rgb[id]) < 16) ||
            (e.ink > 0.15 && e.light > 0.15) ||
            distance(e.mean, rgb[to]) - distance(e.mean, rgb[id]) >
              strength * 0.22)
        );
      })
    )
      continue;
    add(
      "色块整理",
      part.map((i) => [i, to]),
    );
  }
  return proposals;
}
// Offer, but never silently apply, palette reductions. Prefer pairs sharing a
// long boundary, with a small perceptual gap. Keep black and white separate.
export function pairs(g: number[], w: number) {
  const counts = new Map<number, number>(),
    edges = new Map<number, number>();
  const size = colors.length;
  for (let i = 0; i < g.length; i++) {
    const a = g[i];
    if (a < 0) continue;
    counts.set(a, (counts.get(a) ?? 0) + 1);
    for (const b of [i % w ? g[i - 1] : -1, g[i - w]])
      if (b >= 0 && a !== b) {
        const key = Math.min(a, b) * size + Math.max(a, b);
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
  }
  const results = [];
  for (const [key, border] of edges) {
    const a = Math.floor(key / size),
      b = key % size,
      d = distance(rgb[a], rgb[b]);
    if (
      d > 56 ||
      Math.min(light[a], light[b]) < 12 ||
      Math.max(light[a], light[b]) > 247
    )
      continue;
    const ca = counts.get(a)!,
      cb = counts.get(b)!;
    // Dark fabric often picks up a brown cast from the neighbouring skin.
    // Offer the neutral version first when it is already present in the drawing.
    const chroma = (k: number) => Math.max(...rgb[k]) - Math.min(...rgb[k]);
    const neutralPair =
      Math.max(light[a], light[b]) < 110 &&
      Math.min(chroma(a), chroma(b)) < 8 &&
      Math.abs(chroma(a) - chroma(b)) > 25;
    const [from, to] = (neutralPair ? chroma(a) > chroma(b) : ca < cb)
      ? [a, b]
      : [b, a];
    results.push({
      from,
      to,
      score: (border / (12 + d)) * (neutralPair ? 2 : 1),
    });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 5);
}
