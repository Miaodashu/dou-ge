import { miniature } from "./mini";
import palette from "../assets/palette.json";
type RGB = number[];
// OKLab coordinates for perceptual matching
const linear = Float64Array.from({ length: 256 }, (_, v) =>
  v <= 10.314 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4,
);
function lab(rgb: RGB) {
  const r = linear[rgb[0]],
    g = linear[rgb[1]],
    b = linear[rgb[2]];
  const l = Math.cbrt(0.412221 * r + 0.536333 * g + 0.051446 * b),
    m = Math.cbrt(0.211903 * r + 0.6807 * g + 0.107397 * b),
    s = Math.cbrt(0.088302 * r + 0.281719 * g + 0.629979 * b);
  return [
    0.210454 * l + 0.793618 * m - 0.004072 * s,
    1.977998 * l - 2.428592 * m + 0.450594 * s,
    0.025904 * l + 0.782772 * m - 0.808676 * s,
  ];
}
const colors = Object.values(palette).map((hex) =>
  lab(
    hex
      .slice(1)
      .match(/../g)!
      .map((x) => parseInt(x, 16)),
  ),
);
function dist(a: RGB, b: RGB) {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}
const distances = colors.map((a) => colors.map((b) => dist(a, b)));
// A bounded direct-mapped cache never changes precision on a miss.
// Sorted lightness bounds the exact nearest-neighbour search in OKLab.
const sorted = colors
  .map((_, i) => i)
  .sort((a, b) => colors[a][0] - colors[b][0]);
const packed = Float64Array.from(sorted.flatMap((i) => colors[i]));
const keys = new Uint32Array(1 << 18),
  ids = new Uint8Array(keys.length);
function match(r: number, g: number, b: number) {
  const key = ((r << 16) | (g << 8) | b) + 1;
  const slot = Math.imul(key, 0x9e3779b1) >>> 14;
  if (keys[slot] === key) return ids[slot];
  const [l, a, z] = lab([r, g, b]);
  let lo = 0,
    hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (packed[mid * 3] < l) lo = mid + 1;
    else hi = mid;
  }
  let best = Infinity,
    id = 0;
  for (let dir = -1; dir <= 1; dir += 2) {
    for (
      let j = dir === -1 ? lo - 1 : lo;
      j >= 0 && j < sorted.length;
      j += dir
    ) {
      const p = j * 3,
        d = packed[p] - l;
      if (d * d > best) break;
      const u = packed[p + 1] - a,
        v = packed[p + 2] - z,
        score = d * d + u * u + v * v;
      if (score < best || (score === best && sorted[j] < id)) {
        id = sorted[j];
        best = score;
      }
    }
  }
  keys[slot] = key;
  ids[slot] = id;
  return id;
}
// Greedily retain shades accounting for coverage and contrast.
function limit(grid: number[], max: number) {
  const hist = colors.map(() => 0);
  grid.forEach((i) => {
    if (i >= 0) hist[i]++;
  });
  const ids = hist.flatMap((n, i) => (n ? [i] : []));
  if (ids.length <= max) return grid;
  const errors = colors.map(() => Infinity),
    mapping = colors.map(() => -1);
  for (let k = 0; k < max; k++) {
    const pick = ids.reduce((a, b) =>
      k === 0
        ? hist[a] >= hist[b]
          ? a
          : b
        : errors[a] * Math.sqrt(hist[a]) >= errors[b] * Math.sqrt(hist[b])
          ? a
          : b,
    );
    for (const j of ids)
      if (distances[j][pick] < errors[j]) {
        errors[j] = distances[j][pick];
        mapping[j] = pick;
      }
  }
  return grid.map((x) => (x < 0 ? -1 : mapping[x]));
}
// High-resolution cartoon pass. Keep dark coverage independent of palette IDs.
// Local contrast reweighting, followed by a separate line-aware categorical pass.
// Both use the original grid and never synthesize facial geometry.
function preserve(
  data: Uint8ClampedArray,
  mask: Uint8Array,
  w: number,
  h: number,
  ink: number,
) {
  const W = w * 16,
    H = h * 16,
    len = w * h;
  const mean = new Float32Array(len * 3),
    count = new Uint16Array(len);
  const lum = new Uint8Array(W * H);
  const tile = (x: number, y: number) => (y >> 4) * w + (x >> 4);
  for (let i = 0; i < lum.length; i++) {
    if (mask[i] === 2) {
      lum[i] = 255;
      continue;
    }
    const k = tile(i % W, Math.floor(i / W));
    count[k]++;
    for (let c = 0; c < 3; c++) mean[k * 3 + c] += data[4 * i + c];
    lum[i] = (data[4 * i] + 2 * data[4 * i + 1] + data[4 * i + 2]) / 4;
  }
  const contrast: number[] = [],
    scores: number[] = [],
    fill: number[] = [],
    mass: number[] = [];
  const black = match(1, 1, 1);
  const votes = new Float64Array(colors.length),
    touched = new Uint8Array(colors.length);
  const directions = [5, 5 * W, 4 * W + 4, 4 * W - 4];
  for (let k = 0; k < len; k++) {
    const x = k % w,
      y = Math.floor(k / w);
    const ref = [0, 0, 0];
    let total = 0;
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        if (x + i < 0 || x + i >= w || y + j < 0 || y + j >= h) continue;
        const t = k + j * w + i,
          v = (i ? 1 : 2) * (j ? 1 : 2);
        total += count[t] * v;
        for (let c = 0; c < 3; c++) ref[c] += mean[t * 3 + c] * v;
      }
    for (let c = 0; c < 3; c++) ref[c] /= total || 1;
    const sum = [0, 0, 0];
    let used = 0;
    let weight = 0,
      line = 0,
      area = 0;
    for (let j = 0; j < 16; j++)
      for (let i = 0; i < 16; i++) {
        const X = x * 16 + i,
          Y = y * 16 + j,
          p = Y * W + X,
          q = p * 4;
        if (mask[p] === 2) continue;
        const r = data[q],
          g = data[q + 1],
          b = data[q + 2];
        const delta = Math.sqrt(
          (r - ref[0]) ** 2 + (g - ref[1]) ** 2 + (b - ref[2]) ** 2,
        );
        const v = 1 + delta / 32;
        weight += v;
        sum[0] += r * v;
        sum[1] += g * v;
        sum[2] += b * v;
        const center = 1.5 - Math.max(Math.abs(i - 7.5), Math.abs(j - 7.5)) / 8;
        const id = match(r, g, b);
        if (!votes[id]) touched[used++] = id;
        votes[id] += center * (1 + Math.min(delta / 135, 0.65));
        if (lum[p] < 125) {
          area += center;
          if (X >= 5 && Y >= 5 && X < W - 5 && Y < H - 5) {
            let response = 0;
            for (const d of directions) {
              response = Math.max(
                response,
                Math.min(lum[p - d], lum[p + d]) - lum[p],
              );
            }
            line += center * Math.max(0, (response - 65) / 160);
          }
        }
      }
    contrast.push(
      count[k] < 105
        ? -1
        : match(
            Math.round(sum[0] / weight),
            Math.round(sum[1] / weight),
            Math.round(sum[2] / weight),
          ),
    );
    let dominant = -1,
      top = 0;
    for (let i = 0; i < used; i++) {
      const id = touched[i];
      if (votes[id] > top) {
        dominant = id;
        top = votes[id];
      }
      votes[id] = 0;
    }
    fill.push(count[k] < 112 ? -1 : dominant);
    scores.push(line);
    mass.push(area);
  }
  const original = Array.from(count, (n, k) =>
    n < 128
      ? -1
      : match(
          Math.round(mean[3 * k] / n),
          Math.round(mean[3 * k + 1] / n),
          Math.round(mean[3 * k + 2] / n),
        ),
  );
  return (ink: number) => {
    const ridge: number[] = [];
    const threshold = 19 - ink * 0.16;
    for (let k = 0; k < len; k++) {
      const adj = [
        k % w ? k - 1 : -1,
        k % w < w - 1 ? k + 1 : -1,
        k - w,
        k + w,
      ];
      const strong = scores[k] >= threshold;
      const peak = !adj.some((i) => scores[i] > scores[k] * 1.55);
      const border = adj.some((i) => fill[i] === -1);
      const edge = border && mass[k] > 8 && count[k] >= 112;
      const dark = fill[k] >= 0 && colors[fill[k]][0] < 0.48;
      const stroke = strong && (peak || scores[k] > threshold * 2.5);
      ridge.push(!dark && (stroke || edge) ? black : fill[k]);
    }
    return [contrast, ridge, original];
  };
}

function cartoon(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  ink: number,
  remove: boolean,
) {
  const s = 16,
    W = w * s,
    N = data.length / 4;
  const mask = new Uint8Array(N),
    queue = new Int32Array(N);
  let end = 0;
  for (let i = 0; i < N; i++) {
    const p = i * 4,
      r = data[p],
      g = data[p + 1],
      b = data[p + 2];
    // 3 = transparent but not yet connected to the exterior. An interior
    // transparent hole must not seed removal of white foreground touching it.
    if (data[p + 3] < 128) mask[i] = remove ? 3 : 2;
    else if (
      remove &&
      Math.min(r, g, b) >= 245 &&
      Math.max(r, g, b) - Math.min(r, g, b) < 9
    )
      mask[i] = 1;
    if (
      remove &&
      mask[i] &&
      (i < W || i >= N - W || i % W === 0 || i % W === W - 1)
    ) {
      mask[i] = 2;
      queue[end++] = i;
    }
  }
  function visit(i: number) {
    if (mask[i] === 1 || mask[i] === 3) {
      mask[i] = 2;
      queue[end++] = i;
    }
  }
  for (let n = 0; n < end; n++) {
    const i = queue[n];
    if (i % W) visit(i - 1);
    if (i % W < W - 1) visit(i + 1);
    visit(i - W);
    visit(i + W);
  }
  if (remove) for (let i = 0; i < N; i++) if (mask[i] === 3) mask[i] = 2;
  if (Math.max(w, h) <= 36) sourceMini = { data, mask };
  const black = match(1, 1, 1);
  const cells = Array.from({ length: w * h }, (_, k) => {
    let visible = false;
    let blush = 0,
      dark = 0,
      solid = 0,
      fg = 0,
      white = 0,
      weight = 0,
      r = 0,
      g = 0,
      b = 0,
      dr = 0,
      dg = 0,
      db = 0;
    for (let j = 0; j < s; j++)
      for (let i = 0; i < s; i++) {
        const idx = (Math.floor(k / w) * s + j) * W + (k % w) * s + i;
        const p = idx * 4;
        visible ||= data[p + 3] !== 0;
        if (mask[idx] === 2) continue;
        const R = data[p],
          G = data[p + 1],
          B = data[p + 2],
          l = (R + G * 2 + B) / 4;
        const d = Math.min(i, j, s - 1 - i, s - 1 - j),
          v = 1 + d * 0.32;
        if (R > 225 && G > 160 && R - G > 21 && B > G - 6 && B < G + 20)
          blush++;
        fg++;
        if (mask[idx] === 1) white++;
        if (l < 115 && Math.max(R, G, B) - Math.min(R, G, B) < 65) {
          solid++;
          dark += v;
          dr += R;
          dg += G;
          db += B;
        } else {
          weight += v;
          r += R * v;
          g += G * v;
          b += B * v;
        }
      }
    const base = weight
      ? match(
          Math.round(r / weight),
          Math.round(g / weight),
          Math.round(b / weight),
        )
      : black;
    const shade = solid
      ? match(
          Math.round(dr / solid),
          Math.round(dg / solid),
          Math.round(db / solid),
        )
      : black;
    return { blush, base, shade, fg, white, dark, solid, weight, visible };
  });
  const neighbors = (k: number) =>
    [k % w ? k - 1 : -1, k % w < w - 1 ? k + 1 : -1, k - w, k + w].map(
      (i) => cells[i],
    );
  evidence = cells;
  const resolve = preserve(data, mask, w, h, ink);
  return (ink: number) => {
    const threshold = 52 - ink * 0.44;
    const paper = match(255, 255, 255),
      pink = match(255, 195, 193);

    const output = cells.map(
      ({ base, shade, fg, white, dark, solid, blush }, k) => {
        const near = neighbors(k);
        const edge = near.some((a) => a && a.fg - a.white < 78);
        if (white > fg * 0.68 && edge && fg < 240) return -1;
        if (fg < 84) {
          if (
            solid >= 16 &&
            dark >= threshold &&
            near.some((a) => a && a.solid >= 16 && a.solid < 75) &&
            !near.some((a) => a && a.solid > 120)
          )
            return black;
          return -1;
        }
        if (solid >= 130) return shade;
        if (white >= 45 && fg > 240 && solid < 125) {
          if (
            solid > 30 &&
            solid < 78 &&
            near.some((a) => a && a.white > 120) &&
            near.some((a) => a && a.white < 14 && a.solid < 15)
          )
            return black;
          return paper;
        }
        if (edge && solid > 6 && fg - white < 190) return black;
        if (blush > 40 && blush < 190 && solid < 50) return pink;
        if (
          dark >= threshold * 0.65 &&
          cells[k + w]?.white >= 70 &&
          solid >= 12
        )
          return black;
        if (dark >= threshold) {
          const bigger = near.filter((a) => a && a.dark > dark * 1.25).length;
          if (!bigger || solid > 80 || (solid > 42 && fg < 245)) return black;
        }
        return base;
      },
    );
    // Outline exposed light shapes; avoid doubling strokes against existing dark fills.
    const light = (i: number) => i >= 0 && colors[i][0] > 0.7;
    const outlined = output.slice();
    output.forEach((id, k) => {
      if (id !== -1) return;
      const adj = [
        k % w ? k - 1 : -1,
        k % w < w - 1 ? k + 1 : -1,
        k - w,
        k + w,
      ];
      if (
        adj.some(
          (i) =>
            light(output[i]) &&
            cells[i].white < 90 &&
            cells[i].solid + cells[k].solid >= 8,
        )
      )
        outlined[k] = black;
    });
    const classic = outlined.map((id, k) => {
      if (id < 0) return id;
      const x = k % w;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          if (
            (i || j) &&
            x + i >= 0 &&
            x + i < w &&
            outlined[k + j * w + i] >= 0
          )
            return id;
        }
      return cells[k].fg >= 100 ? id : -1;
    });
    return [classic, ...resolve(ink)];
  };
}
// Restore uses the unsharpened coverage average. Fine combines ridge and
// silhouette evidence. Redraw regularizes areas and re-inks their perimeter.
// Work on the unquantized grid so one group's corrections do not consume
// another group's color budget. Never use image coordinates or saved edits.
type Evidence = {
  visible: boolean;
  base: number;
  shade: number;
  blush: number;
  fg: number;
  white: number;
  solid: number;
};
function polish(
  input: number[],
  w: number,
  cells: Evidence[],
  remove: boolean,
  outline: boolean,
  shadows: boolean,
) {
  const g = input.slice(),
    black = match(1, 1, 1);
  const near = (i: number) =>
    [i % w ? i - 1 : -1, i % w < w - 1 ? i + 1 : -1, i - w, i + w].filter(
      (k) => k >= 0 && k < g.length,
    );
  const neutral = (id: number) =>
    id >= 0 && Math.abs(colors[id][1]) + Math.abs(colors[id][2]) < 0.038;
  const dark = (id: number) => neutral(id) && colors[id][0] < 0.38;

  const core = (k: number) => dark(input[k]) && cells[k].solid >= 180;
  if (outline) {
    // Screen out thin strands separated from a large dark mass by paper.
    const peel = new Set<number>(),
      rim = new Set<number>();
    // A candidate strip must sit between a broad dark area and empty space.
    // Keep only stretches spanning consecutive parallel cross-sections.
    if (remove)
      for (const step of [-1, 1, -w, w]) {
        const bands = new Map<number, number[]>();
        for (let i = 0; i < g.length; i++) {
          if (!core(i) || near(i).filter(core).length < 2) continue;
          const strip: number[] = [];
          let whites = 0,
            closed = false;
          for (let j = 1; j <= 5; j++) {
            const k = i + j * step;
            if (
              !cells[k] ||
              (Math.abs(step) === 1 && Math.floor(k / w) !== Math.floor(i / w))
            )
              break;
            if (input[k] < 0) {
              closed = true;
              break;
            }
            const v = cells[k];
            if (v.solid >= 132 || v.white + v.solid + (256 - v.fg) < 190) break;
            if (v.white >= 165 && v.solid < 75) whites++;
            strip.push(k);
          }
          if (
            closed &&
            whites &&
            strip.length >= 2 &&
            strip.some((k) => dark(input[k]))
          )
            bands.set(i, strip);
        }
        for (const [i, strip] of bands) {
          const cross = Math.abs(step) === 1 ? w : 1;
          const support = (d: number) =>
            [-1, 0, 1].some((t) => bands.has(i + d * cross + t * step));
          if (!support(-1) && !support(1)) continue;
          if (
            strip.every(
              (k) =>
                !near(k).some(
                  (x) =>
                    !dark(input[x]) && input[x] >= 0 && cells[x].white < 85,
                ),
            )
          ) {
            const keep = cells[strip[0]].solid >= 38 ? 1 : 0;
            for (const k of strip.slice(keep)) peel.add(k);
            if (!keep || dark(input[strip[0]])) rim.add(keep ? strip[0] : i);
          }
        }
      }
    // Reject a run if removing it would disconnect surviving neighbours.
    const checked = new Set<number>();
    for (const start of peel) {
      if (checked.has(start)) continue;
      const run = [start],
        boundary = new Set<number>();
      checked.add(start);
      for (const i of run)
        for (const j of near(i)) {
          if (peel.has(j)) {
            if (!checked.has(j)) {
              checked.add(j);
              run.push(j);
            }
          } else if (input[j] >= 0) boundary.add(j);
        }
      const first = boundary.values().next().value;
      if (first === undefined) continue;
      const linked = new Set<number>([first]);
      for (const i of linked)
        for (const j of near(i)) if (boundary.has(j)) linked.add(j);
      // Allow contact through the next inner ring at bends.
      if (linked.size < boundary.size) {
        const inner = new Set<number>(boundary);
        for (const i of boundary)
          for (const j of near(i))
            if (input[j] >= 0 && !peel.has(j)) inner.add(j);
        for (const i of linked)
          for (const j of near(i)) if (inner.has(j)) linked.add(j);
      }
      if ([...boundary].every((i) => linked.has(i)))
        for (const i of run) g[i] = -1;
    }

    for (const k of rim)
      if (g[k] >= 0 && near(k).some((t) => peel.has(t) && g[t] < 0))
        g[k] = black;
    // Darken only partially inked edges, never invent a border on solid fills.
    for (let i = 0; i < g.length; i++) {
      if (!core(i) || !near(i).some((k) => g[k] < 0)) continue;
      const side = near(i);
      if (
        side.filter(core).length >= 2 &&
        (side.some((k) => peel.has(k) && g[k] < 0) ||
          (side.filter(core).length === 2 &&
            side.some((k) => input[k] === black)))
      )
        g[i] = black;
    }
  }
  if (shadows) {
    const hist = new Map<number, number>();
    for (const id of g) if (id >= 0) hist.set(id, (hist.get(id) || 0) + 1);
    const dominant = [...hist].sort((a, b) => b[1] - a[1]).map((v) => v[0]);
    const out = g.slice();
    for (let i = 0; i < g.length; i++) {
      const id = g[i];
      if (id < 0) continue;
      const [l, a, b] = colors[id];
      // Suppress weak color casts within near-black material.
      if (l < 0.36 && l > 0.21 && Math.hypot(a, b) > 0.019) {
        const main = dominant.find(
          (x) =>
            dark(x) &&
            Math.abs(colors[x][0] - l) < 0.045 &&
            hist.get(x)! > hist.get(id)! * 6,
        );
        if (main !== undefined && near(i).some((k) => g[k] === main))
          out[i] = main;
      }
      if (l < 0.61 || l > 0.84 || !neutral(id)) continue;
      const base = dominant.find(
        (x) =>
          neutral(x) &&
          colors[x][0] > 0.9 &&
          colors[x][0] < 0.982 &&
          hist.get(x)! >= hist.get(id)! * 2,
      );
      if (base === undefined) continue;
      let light = 0,
        same = 0;
      for (let y = -2; y <= 2; y++)
        for (let x = -2; x <= 2; x++) {
          if ((i % w) + x < 0 || (i % w) + x >= w) continue;
          const v = g[i + y * w + x];
          if (v >= 0 && distances[v][base] < 0.00025) light++;
          if (v === id) same++;
        }
      if (light >= 3 && same <= 8) out[i] = base;
      else if (light >= 3) {
        const tint = [l + (colors[base][0] - l) * 0.34, a, b - 0.012];
        out[i] = colors.reduce(
          (best, c, j) => (dist(c, tint) < dist(colors[best], tint) ? j : best),
          id,
        );
      }
    }
    return out;
  }
  return g;
}

// Single synchronous pass over the capped palette. Never change occupancy.
// Restrict candidates to existing shades and keep high-contrast accents intact.
function refineLocal(grid: number[], w: number, cells: Evidence[]) {
  const black = match(1, 1, 1);
  const hasInk = grid.includes(black);
  const neutralDark = (x: number) =>
    x >= 0 &&
    colors[x][0] < 0.38 &&
    Math.hypot(colors[x][1], colors[x][2]) < 0.035;
  return grid.map((id, i) => {
    if (id < 0 || id === black) return id;
    const ns = [i - w, i + w, i % w ? i - 1 : -1, i % w === w - 1 ? -1 : i + 1]
      .map((k) => grid[k])
      .filter((x) => x !== undefined);
    const cell = cells[i];
    // Continue an inked silhouette only along a substantial dark mass.
    if (
      hasInk &&
      neutralDark(id) &&
      ns.includes(-1) &&
      cell.solid >= 128 &&
      ns.filter(neutralDark).length >= 2 &&
      ns.includes(id)
    )
      return black;
    // In flat interiors, trade a small colour error for agreement with neighbours.
    if (
      ns.length !== 4 ||
      ns.some((x) => x < 0 || distances[id][x] > 0.01) ||
      cell.blush > 0 ||
      (cell.solid > 0 && cell.solid < 256)
    )
      return id;
    const ref = cell.solid ? cell.shade : cell.base;
    const score = (x: number) =>
      distances[ref][x] + 0.001 * ns.filter((n) => n !== x).length;
    let best = id;
    for (const x of ns)
      if (ns.filter((n) => n === x).length >= 3 && score(x) < score(best))
        best = x;
    return best;
  });
}

function designModes(
  base: number[],
  classic: number[],
  ridge: number[],
  w: number,
  evidence: Evidence[],
  remove: boolean,
  outline: boolean,
  shadows: boolean,
) {
  const ink = match(1, 1, 1);
  const dark = (id: number) => id >= 0 && colors[id][0] < 0.45;
  function adjacent(k: number) {
    return [
      k % w ? k - 1 : -1,
      k % w < w - 1 ? k + 1 : -1,
      k - w,
      k + w,
    ].filter((i) => i >= 0 && i < base.length);
  }
  const rawFine = ridge.map((id, k) => {
    const ns = adjacent(k);
    if (id < 0)
      return dark(classic[k]) && ns.some((i) => ridge[i] >= 0) && base[k] >= 0
        ? classic[k]
        : id;
    if (dark(id)) return id;
    if (dark(classic[k]) && base[k] >= 0) {
      const continued = ns.filter((i) => dark(ridge[i])).length >= 2;
      if (continued && colors[base[k]][0] < 0.88) return classic[k];
    }
    // Smooth low-contrast noise without deleting isolated bright highlights.
    const near = ns.map((i) => ridge[i]).filter((x) => x >= 0);
    return (
      near.find(
        (x) =>
          distances[x][id] < 0.004 && near.filter((v) => v === x).length >= 3,
      ) ?? id
    );
  });
  const fine = polish(rawFine, w, evidence, remove, outline, shadows);
  return (max: number) => {
    const flat = limit(
      fine,
      Math.min(max, Math.max(5, Math.round(max * 0.67))),
    );
    const redraw = flat.map((id, k) => {
      const ns = adjacent(k).map((i) => flat[i]);
      const fg = ns.filter((i) => i >= 0);
      if (id < 0) return fg.length >= 3 ? ink : -1;
      if (ns.includes(-1) && fg.length >= 2 && !dark(id)) return ink;
      if (dark(id)) return ns.includes(-1) ? ink : id;
      const majority = fg.find((i) => fg.filter((x) => x === i).length >= 3);
      if (
        majority !== undefined &&
        !dark(majority) &&
        distances[id][majority] < 0.06
      )
        return majority;
      return id;
    });
    return [fine, redraw];
  };
}

let sourceMini: { data: Uint8ClampedArray; mask: Uint8Array } | undefined;
let evidence: Evidence[] = [];
let whiteMask = false;
let previous: number[][] | undefined;
let resolveInk: ReturnType<typeof cartoon> | undefined;
let previousInk = 65;
let previousStyle = "";
let recolor: ReturnType<typeof designModes> | undefined;
self.onmessage = ({
  data: {
    pixels,
    detail,
    remove,
    w,
    h,
    max,
    ink,
    reuse,
    outline = true,
    shadows = true,
    local = false,
    mini = false,
  },
}) => {
  function finish(raw: number[][]) {
    const style = [outline, shadows, previousInk].join("/");
    if (raw.length === 7 && (!recolor || style !== previousStyle)) {
      recolor = designModes(
        raw[6],
        raw[3],
        raw[5],
        w,
        evidence,
        whiteMask,
        outline,
        shadows,
      );
      previousStyle = style;
    }
    const all = recolor ? [...raw, ...recolor(max)] : raw;
    // Do not let redraw or an inferred outline fill fully transparent
    // source tiles; apply this before limiting so phantom ink cannot use a color.
    const protectBlanks =
      raw.length === 7 && evidence.some((cell) => !cell.visible);
    const result = all.map((g) =>
      limit(
        protectBlanks ? g.map((id, k) => (evidence[k].visible ? id : -1)) : g,
        max,
      ),
    );
    if (local && result[7]) result[7] = refineLocal(result[7], w, evidence);
    if (mini && sourceMini && result[7])
      result.push(
        miniature(
          sourceMini.data,
          sourceMini.mask,
          w,
          h,
          result[7],
          max,
          previousInk,
          colors,
          distances,
          match,
        ),
      );
    self.postMessage(result);
  }
  if (reuse && previous) {
    if (resolveInk && ink !== undefined && ink !== previousInk) {
      previous.splice(3, 4, ...resolveInk(ink));
      previousInk = ink;
    }
    finish(previous);
    return;
  }
  const grids: number[][] = [[], [], [], []];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const counts = new Map<number, number>();
      let center = -1,
        r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let j = 0; j < 6; j++)
        for (let i = 0; i < 6; i++) {
          const p = ((y * 6 + j) * w * 6 + x * 6 + i) * 4;
          if (pixels[p + 3] < 128) continue;
          const id = match(pixels[p], pixels[p + 1], pixels[p + 2]);
          counts.set(id, (counts.get(id) || 0) + 1);
          if (i === 3 && j === 3) center = id;
          r += pixels[p];
          g += pixels[p + 1];
          b += pixels[p + 2];
          n++;
        }
      const ordered = detail ? [] : [...counts].sort((a, b) => b[1] - a[1]);
      let main = -1,
        highest = 0;
      if (n >= 18)
        for (const [id, num] of counts)
          if (num > highest) {
            highest = num;
            main = id;
          }
      const line = ordered.find(
        ([id, num]) =>
          num >= Math.ceil(16 - ink * 0.13) &&
          colors[id][0] < 0.52 &&
          (main < 0 || colors[id][0] + 0.17 < colors[main][0]),
      );
      grids[0].push(center);
      grids[1].push(
        n >= 18
          ? match(Math.round(r / n), Math.round(g / n), Math.round(b / n))
          : -1,
      );
      grids[2].push(main);
      grids[3].push(line?.[0] ?? main);
    }
  sourceMini = undefined;
  recolor = undefined;
  resolveInk = undefined;
  if (detail) {
    whiteMask = remove;
    previousInk = ink;
    resolveInk = cartoon(detail, w, h, ink, remove);
    grids.splice(3, 1, ...resolveInk(ink));
  }
  previous = grids;
  finish(grids);
};
