import { miniature } from "./mini";
import {
  CORE_PALETTE_COUNT,
  linearToOklab,
  oklabDistSq,
  paletteDeltaE00,
  paletteOklab,
  paletteOklabDistSq,
  rgbToOklab,
  srgbLinear,
} from "./color";
import { snapSupersampledDetail } from "./grid-snap";

const colors: number[][] = paletteOklab;
const distances: number[][] = paletteOklabDistSq;

// Perceptual distance combining Oklab squared Euclidean + scaled CIEDE2000^2
// for accurate skin/blue/dark-hue discrimination during palette reduction.
const perceptualCost: number[][] = colors.map((_, i) =>
  colors.map((__, j) => distances[i][j] + 0.00001 * paletteDeltaE00[i][j] ** 2),
);

// Default photo-to-bead conversion uses the 221 core solid MARD colours unless
// an explicit `allowed` pool (which may include extended P/Q/R/T/Y/ZG IDs) is given.
const allSorted = colors
  .slice(0, CORE_PALETTE_COUNT)
  .map((_, i) => i)
  .sort((a, b) => colors[a][0] - colors[b][0]);
const allPacked = Float64Array.from(allSorted.flatMap((i) => colors[i]));

let activeAllowedKey = "";
let activeSorted = allSorted;
let activePacked = allPacked;

// A bounded direct-mapped cache never changes precision on a miss.
// Sorted lightness bounds the exact nearest-neighbour search in OKLab.
const keys = new Uint32Array(1 << 18),
  ids = new Uint16Array(keys.length);

function setAllowedPalette(allowed?: number[]) {
  const valid =
    Array.isArray(allowed) && allowed.length > 0
      ? [
          ...new Set(
            allowed.filter(
              (id) => Number.isInteger(id) && id >= 0 && id < colors.length,
            ),
          ),
        ]
      : null;
  const nextIds = valid && valid.length > 0 ? valid : null;
  const key = nextIds
    ? nextIds
        .slice()
        .sort((a, b) => a - b)
        .join(",")
    : "";
  if (key === activeAllowedKey) return false;
  activeAllowedKey = key;
  if (!nextIds) {
    activeSorted = allSorted;
    activePacked = allPacked;
  } else {
    activeSorted = nextIds.slice().sort((a, b) => colors[a][0] - colors[b][0]);
    activePacked = Float64Array.from(activeSorted.flatMap((i) => colors[i]));
  }
  keys.fill(0);
  return true;
}

function nearestOklab(l: number, a: number, z: number): number {
  let lo = 0,
    hi = activeSorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (activePacked[mid * 3] < l) lo = mid + 1;
    else hi = mid;
  }
  let best = Infinity,
    id = activeSorted[0] ?? 0;
  for (let dir = -1; dir <= 1; dir += 2) {
    for (
      let j = dir === -1 ? lo - 1 : lo;
      j >= 0 && j < activeSorted.length;
      j += dir
    ) {
      const p = j * 3,
        d = activePacked[p] - l;
      if (d * d >= best) break;
      const da = activePacked[p + 1] - a,
        dz = activePacked[p + 2] - z;
      const cur = d * d + da * da + dz * dz;
      if (cur < best || (cur === best && activeSorted[j] < id)) {
        best = cur;
        id = activeSorted[j];
      }
    }
  }
  return id;
}

function match(r: number, g: number, b: number) {
  const key = ((r << 16) | (g << 8) | b) + 1;
  const slot = Math.imul(key, 0x9e3779b1) >>> 14;
  if (keys[slot] === key) return ids[slot];
  const [l, a, z] = rgbToOklab(r, g, b);
  const id = nearestOklab(l, a, z);
  keys[slot] = key;
  ids[slot] = id;
  return id;
}

// Detect small, locally high-contrast semantic anchors (eye highlights, pupils,
// saturated focal accents) that would otherwise be swallowed by large fills.
function detectAnchors(
  grid: number[],
  w: number,
  hist: number[],
  totalFg: number,
): { ranked: number[]; contrast: Float64Array } {
  const contrast = new Float64Array(colors.length);
  if (w <= 0 || totalFg <= 0) return { ranked: [], contrast };
  const len = grid.length;
  for (let k = 0; k < len; k++) {
    const id = grid[k];
    if (id < 0) continue;
    const x = k % w;
    let minOther = Infinity,
      diffCount = 0,
      sameCount = 0;
    const adj = [
      x > 0 ? k - 1 : -1,
      x + 1 < w ? k + 1 : -1,
      k >= w ? k - w : -1,
      k + w < len ? k + w : -1,
    ];
    for (const n of adj) {
      if (n < 0 || grid[n] < 0) continue;
      const nid = grid[n];
      if (nid === id) sameCount++;
      else {
        diffCount++;
        const d = distances[id][nid];
        if (d < minOther) minOther = d;
      }
    }
    if (diffCount >= 2 && sameCount <= 2 && minOther < Infinity) {
      if (minOther > contrast[id]) contrast[id] = minOther;
    }
  }
  const maxRare = Math.max(8, Math.floor(totalFg * 0.035));
  const candidates: number[] = [];
  for (let id = 0; id < colors.length; id++) {
    const n = hist[id];
    if (n <= 0 || n > maxRare) continue;
    const [l, a, b] = colors[id];
    const chroma = Math.hypot(a, b);
    const salient = l < 0.3 || l > 0.955 || chroma > 0.105;
    if (salient && contrast[id] >= 0.018) candidates.push(id);
  }
  candidates.sort((u, v) => {
    const cu =
      contrast[u] *
      (1 +
        Math.hypot(colors[u][1], colors[u][2]) * 3 +
        (colors[u][0] > 0.955 || colors[u][0] < 0.3 ? 0.45 : 0));
    const cv =
      contrast[v] *
      (1 +
        Math.hypot(colors[v][1], colors[v][2]) * 3 +
        (colors[v][0] > 0.955 || colors[v][0] < 0.3 ? 0.45 : 0));
    return cv - cu || hist[v] - hist[u] || u - v;
  });
  return { ranked: candidates, contrast };
}

// Anchor-protected perceptual palette reduction + weighted K-Medoids (PAM) refinement.
function limit(grid: number[], max: number, w = 0) {
  const hist = colors.map(() => 0);
  let totalFg = 0;
  for (const i of grid) {
    if (i >= 0) {
      hist[i]++;
      totalFg++;
    }
  }
  const ids = hist.flatMap((n, i) => (n ? [i] : []));
  if (ids.length <= max) return grid;

  const { ranked: anchorCandidates } = detectAnchors(grid, w, hist, totalFg);
  const anchorBudget =
    max >= 6
      ? Math.min(3, Math.max(2, Math.floor(max * 0.3)))
      : max >= 4
        ? 1
        : 0;

  const chosen: number[] = [];
  const lockedAnchors = new Set<number>();
  const errors = colors.map(() => Infinity);

  function addMedoid(pick: number, lock = false) {
    if (chosen.includes(pick)) return;
    chosen.push(pick);
    if (lock) lockedAnchors.add(pick);
    for (const j of ids) {
      const c = perceptualCost[j][pick];
      if (c < errors[j]) errors[j] = c;
    }
  }

  // 1. Dominant coverage shade.
  const dominant = ids.reduce((a, b) => (hist[a] >= hist[b] ? a : b));
  addMedoid(dominant, false);

  // 2. Reserve bounded slots for distinct high-contrast semantic anchors.
  for (const anc of anchorCandidates) {
    if (lockedAnchors.size >= anchorBudget || chosen.length >= max) break;
    if (errors[anc] >= 0.015) addMedoid(anc, true);
  }

  // 3. Coverage-weighted farthest-point seeding for remaining slots.
  while (chosen.length < max) {
    let bestPick = -1,
      bestScore = -1;
    for (const id of ids) {
      const score = errors[id] * Math.sqrt(hist[id]);
      if (score > bestScore) {
        bestScore = score;
        bestPick = id;
      }
    }
    if (bestPick < 0 || errors[bestPick] === 0) break;
    addMedoid(bestPick, false);
  }

  // 4. Weighted K-Medoids (PAM) local swaps to minimize global perceptual error
  // while keeping semantic anchors locked.
  if (chosen.length >= 2 && ids.length <= colors.length) {
    const inChosen = new Uint8Array(colors.length);
    for (const c of chosen) inChosen[c] = 1;
    const altBest = new Float64Array(ids.length);

    const totalCost = () => {
      let sum = 0;
      for (const j of ids) {
        let best = Infinity;
        for (const c of chosen) {
          const d = perceptualCost[j][c];
          if (d < best) best = d;
        }
        sum += hist[j] * best;
      }
      return sum;
    };

    let curTotal = totalCost();
    for (let pass = 0; pass < 3; pass++) {
      let improved = false;
      for (let slot = 0; slot < chosen.length; slot++) {
        const current = chosen[slot];
        if (lockedAnchors.has(current)) continue;
        for (let idx = 0; idx < ids.length; idx++) {
          const j = ids[idx];
          let second = Infinity;
          for (let s = 0; s < chosen.length; s++) {
            if (s === slot) continue;
            const d = perceptualCost[j][chosen[s]];
            if (d < second) second = d;
          }
          altBest[idx] = second;
        }
        let bestCand = current,
          bestCost = curTotal;
        for (const cand of ids) {
          if (inChosen[cand]) continue;
          let sum = 0;
          for (let idx = 0; idx < ids.length; idx++) {
            const j = ids[idx];
            const d = perceptualCost[j][cand];
            sum += hist[j] * (d < altBest[idx] ? d : altBest[idx]);
            if (sum >= bestCost) break;
          }
          if (sum < bestCost - 1e-9) {
            bestCost = sum;
            bestCand = cand;
          }
        }
        if (bestCand !== current) {
          inChosen[current] = 0;
          inChosen[bestCand] = 1;
          chosen[slot] = bestCand;
          curTotal = bestCost;
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  const mapping = colors.map(() => -1);
  for (const j of ids) {
    let bestP = chosen[0],
      bestC = Infinity;
    for (const p of chosen) {
      const c = perceptualCost[j][p];
      if (
        c < bestC ||
        (Math.abs(c - bestC) <= 1e-12 && distances[j][p] < distances[j][bestP])
      ) {
        bestC = c;
        bestP = p;
      }
    }
    mapping[j] = bestP;
  }
  return grid.map((x) => (x < 0 ? -1 : mapping[x]));
}

// Consolidate ultra-rare non-anchor confetti colors below minBeads threshold.
function consolidateRareColors(
  grid: number[],
  w: number,
  minBeads: number,
): number[] {
  if (minBeads < 2) return grid;
  const out = grid.slice();
  const hist = colors.map(() => 0);
  let totalFg = 0;
  for (const id of out) {
    if (id >= 0) {
      hist[id]++;
      totalFg++;
    }
  }
  const { ranked } = detectAnchors(out, w, hist, totalFg);
  const anchors = new Set(ranked);

  while (true) {
    const present = hist.flatMap((n, i) => (n > 0 ? [i] : []));
    if (present.length <= 1) break;
    let rare = -1,
      rareCount = Infinity;
    for (const id of present) {
      if (hist[id] >= minBeads) continue;
      // Protect extreme high-contrast anchors unless perceptually near-duplicate exists.
      if (anchors.has(id)) {
        const nearestOther = present
          .filter((x) => x !== id)
          .reduce(
            (best, x) => Math.min(best, paletteDeltaE00[id][x]),
            Infinity,
          );
        if (nearestOther > 7.5) continue;
      }
      if (hist[id] < rareCount) {
        rareCount = hist[id];
        rare = id;
      }
    }
    if (rare < 0) break;

    // Prefer a perceptually close neighbor color touching the rare cells; otherwise global nearest in chart.
    const neighborVotes = new Map<number, number>();
    for (let k = 0; k < out.length; k++) {
      if (out[k] !== rare) continue;
      const x = k % w;
      for (const n of [
        x > 0 ? k - 1 : -1,
        x + 1 < w ? k + 1 : -1,
        k >= w ? k - w : -1,
        k + w < out.length ? k + w : -1,
      ]) {
        if (n >= 0 && out[n] >= 0 && out[n] !== rare) {
          neighborVotes.set(out[n], (neighborVotes.get(out[n]) ?? 0) + 1);
        }
      }
    }
    let replacement = -1,
      bestScore = Infinity;
    for (const cand of present) {
      if (cand === rare) continue;
      const de = paletteDeltaE00[rare][cand];
      const adjBonus = neighborVotes.has(cand) && de <= 24 ? 0.72 : 1;
      const score = de * adjBonus;
      if (score < bestScore) {
        bestScore = score;
        replacement = cand;
      }
    }
    if (replacement < 0) break;
    for (let k = 0; k < out.length; k++) {
      if (out[k] === rare) out[k] = replacement;
    }
    hist[replacement] += hist[rare];
    hist[rare] = 0;
  }

  // Also smooth single-bead non-anchor low-contrast confetti speckles.
  const copy = out.slice();
  for (let k = 0; k < copy.length; k++) {
    const id = copy[k];
    if (id < 0 || anchors.has(id)) continue;
    const x = k % w;
    const ortho = [
      x > 0 ? k - 1 : -1,
      x + 1 < w ? k + 1 : -1,
      k >= w ? k - w : -1,
      k + w < copy.length ? k + w : -1,
    ].filter((n) => n >= 0);
    if (ortho.length < 3 || ortho.some((n) => copy[n] === id || copy[n] < 0))
      continue;
    let maj = -1,
      majCount = 0;
    for (const n of ortho) {
      const c = ortho.filter((m) => copy[m] === copy[n]).length;
      if (c > majCount) {
        majCount = c;
        maj = copy[n];
      }
    }
    if (
      maj >= 0 &&
      majCount >= 3 &&
      paletteDeltaE00[id][maj] <= 11 + minBeads
    ) {
      out[k] = maj;
    }
  }
  return out;
}

// Serpentine Atkinson dithering in Oklab space restricted to the mode's capped palette.
function ditherOklab(
  grid: number[],
  w: number,
  h: number,
  cells: Evidence[],
  strength: number,
): number[] {
  if (strength <= 0 || w < 2 || h < 2 || cells.length !== w * h) return grid;
  const present = [...new Set(grid.filter((id) => id >= 0))];
  if (present.length < 2) return grid;

  const out = grid.slice();
  const len = w * h;
  const errL = new Float64Array(len),
    errA = new Float64Array(len),
    errB = new Float64Array(len);
  const gain = Math.min(100, Math.max(0, strength)) / 100 / 8;

  const isLocked = (k: number) => {
    const id = grid[k];
    if (id < 0) return true;
    const cell = cells[k];
    // Never dither dark ink strokes, blush accents, or high-contrast dark features.
    if (cell.solid >= 80 || cell.blush > 40 || colors[id][0] < 0.34)
      return true;
    return false;
  };

  const clamp = (v: number, lim: number) =>
    v < -lim ? -lim : v > lim ? lim : v;

  for (let y = 0; y < h; y++) {
    const reverse = (y & 1) === 1;
    const startX = reverse ? w - 1 : 0,
      endX = reverse ? -1 : w,
      step = reverse ? -1 : 1;

    for (let x = startX; x !== endX; x += step) {
      const k = y * w + x;
      if (isLocked(k)) continue;
      const cell = cells[k];
      const tl = cell.labL + clamp(errL[k], 0.075),
        ta = cell.labA + clamp(errA[k], 0.045),
        tb = cell.labB + clamp(errB[k], 0.045);

      let best = out[k],
        bestDist = Infinity;
      for (const cand of present) {
        if (colors[cand][0] < 0.3 && colors[grid[k]][0] > 0.5) continue;
        const dl = tl - colors[cand][0],
          da = ta - colors[cand][1],
          db = tb - colors[cand][2];
        const d = dl * dl + da * da + db * db;
        if (d < bestDist) {
          bestDist = d;
          best = cand;
        }
      }
      out[k] = best;
      const dl = (cell.labL + clamp(errL[k], 0.075) - colors[best][0]) * gain,
        da = (cell.labA + clamp(errA[k], 0.045) - colors[best][1]) * gain,
        db = (cell.labB + clamp(errB[k], 0.045) - colors[best][2]) * gain;

      // Atkinson 6-neighbor kernel
      const offsets = [
        [step, 0],
        [step * 2, 0],
        [-step, 1],
        [0, 1],
        [step, 1],
        [0, 2],
      ];
      for (const [dx, dy] of offsets) {
        const nx = x + dx,
          ny = y + dy;
        if (nx < 0 || nx >= w || ny >= h) continue;
        const nk = ny * w + nx;
        if (isLocked(nk)) continue;
        errL[nk] += dl;
        errA[nk] += da;
        errB[nk] += db;
      }
    }
  }
  return out;
}

// High-resolution cartoon pass. Keep dark coverage independent of palette IDs.
// Local contrast reweighting, followed by a separate line-aware categorical pass.
// Both use the original grid and never synthesize facial geometry.
function preserve(
  data: Uint8ClampedArray,
  mask: Uint8Array,
  w: number,
  h: number,
) {
  const W = w * 16,
    H = h * 16,
    len = w * h;
  const mean = new Float32Array(len * 3),
    linMean = new Float64Array(len * 3),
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
    const r = data[4 * i],
      g = data[4 * i + 1],
      b = data[4 * i + 2];
    mean[k * 3] += r;
    mean[k * 3 + 1] += g;
    mean[k * 3 + 2] += b;
    linMean[k * 3] += srgbLinear[r];
    linMean[k * 3 + 1] += srgbLinear[g];
    linMean[k * 3 + 2] += srgbLinear[b];
    lum[i] = (r + 2 * g + b) / 4;
  }
  const contrast: number[] = [],
    scores: number[] = [],
    fill: number[] = [],
    mass: number[] = [];
  const black = match(1, 1, 1);
  const votes = new Float64Array(colors.length),
    touched = new Uint16Array(colors.length);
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
    const sumLin = [0, 0, 0];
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
        sumLin[0] += srgbLinear[r] * v;
        sumLin[1] += srgbLinear[g] * v;
        sumLin[2] += srgbLinear[b] * v;
        const center = 1.5 - Math.max(Math.abs(i - 7.5), Math.abs(j - 7.5)) / 8;
        const id = match(r, g, b);
        if (!votes[id]) touched[used++] = id;
        votes[id] += center * (1 + Math.min(delta / 135, 0.65));
        if (lum[p] < 125 && Math.max(r, g, b) - Math.min(r, g, b) < 120) {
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
        : nearestOklab(
            ...linearToOklab(
              sumLin[0] / weight,
              sumLin[1] / weight,
              sumLin[2] / weight,
            ),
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
  // Linear-light averaging prevents gamma darkening halos along opposing colors.
  const original = Array.from(count, (n, k) =>
    n < 128
      ? -1
      : nearestOklab(
          ...linearToOklab(
            linMean[3 * k] / n,
            linMean[3 * k + 1] / n,
            linMean[3 * k + 2] / n,
          ),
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

// Detect dominant exterior border background color in Oklab when bgTolerance > 0.
function detectExteriorBackground(
  data: Uint8ClampedArray,
  W: number,
  H: number,
): { lab: [number, number, number]; rgb: [number, number, number] } | null {
  const bins = new Map<
    number,
    {
      n: number;
      l: number;
      a: number;
      b: number;
      r: number;
      g: number;
      z: number;
    }
  >();
  let totalOpaque = 0;

  const addPixel = (x: number, y: number, weight = 1) => {
    const p = (y * W + x) * 4;
    if (data[p + 3] < 128) return;
    const r = data[p],
      g = data[p + 1],
      z = data[p + 2];
    const [l, a, b] = rgbToOklab(r, g, z);
    const bl = Math.round(l * 16),
      ba = Math.round((a + 0.5) * 24),
      bb = Math.round((b + 0.5) * 24);
    const key = (bl << 16) | (ba << 8) | bb;
    let slot = bins.get(key);
    if (!slot) {
      slot = { n: 0, l: 0, a: 0, b: 0, r: 0, g: 0, z: 0 };
      bins.set(key, slot);
    }
    slot.n += weight;
    slot.l += l * weight;
    slot.a += a * weight;
    slot.b += b * weight;
    slot.r += r * weight;
    slot.g += g * weight;
    slot.z += z * weight;
    totalOpaque += weight;
  };

  for (let x = 0; x < W; x++) {
    addPixel(x, 0, 1);
    if (H > 1) addPixel(x, H - 1, 1);
  }
  for (let y = 1; y < H - 1; y++) {
    addPixel(0, y, 1);
    if (W > 1) addPixel(W - 1, y, 1);
  }
  // Extra weight on 4 corners
  const corners = [
    [0, 0],
    [W - 1, 0],
    [0, H - 1],
    [W - 1, H - 1],
  ];
  for (const [cx, cy] of corners) addPixel(cx, cy, 4);

  if (totalOpaque <= 0 || !bins.size) return null;
  const top = [...bins.values()].sort((u, v) => v.n - u.n)[0];
  const seedLab: [number, number, number] = [
    top.l / top.n,
    top.a / top.n,
    top.b / top.n,
  ];
  let support = 0,
    sl = 0,
    sa = 0,
    sb = 0,
    sr = 0,
    sg = 0,
    sz = 0;
  for (const slot of bins.values()) {
    const mLab = [slot.l / slot.n, slot.a / slot.n, slot.b / slot.n];
    if (oklabDistSq(mLab, seedLab) <= 0.004) {
      support += slot.n;
      sl += slot.l;
      sa += slot.a;
      sb += slot.b;
      sr += slot.r;
      sg += slot.g;
      sz += slot.z;
    }
  }
  if (support < totalOpaque * 0.28) return null;
  return {
    lab: [sl / support, sa / support, sb / support],
    rgb: [sr / support, sg / support, sz / support],
  };
}

// K-Centroid (K=2 in Oklab) for crisp cell downsampling without muddy mixed borders.
function kCentroidOklab(
  samplesL: Float64Array,
  samplesA: Float64Array,
  samplesB: Float64Array,
  samplesW: Float64Array,
  count: number,
  meanL: number,
  meanA: number,
  meanB: number,
  totalW: number,
): [number, number, number] {
  if (count < 4 || totalW <= 0) return [meanL, meanA, meanB];
  let varSum = 0,
    far0 = 0,
    maxD0 = -1;
  for (let i = 0; i < count; i++) {
    const dl = samplesL[i] - meanL,
      da = samplesA[i] - meanA,
      db = samplesB[i] - meanB;
    const d = dl * dl + da * da + db * db;
    varSum += d * samplesW[i];
    if (d > maxD0) {
      maxD0 = d;
      far0 = i;
    }
  }
  // Fast path: flat fill or gentle gradient needs no clustering.
  if (varSum / totalW < 0.003) return [meanL, meanA, meanB];

  let c0L = samplesL[far0],
    c0A = samplesA[far0],
    c0B = samplesB[far0];
  let far1 = 0,
    maxD1 = -1;
  for (let i = 0; i < count; i++) {
    const dl = samplesL[i] - c0L,
      da = samplesA[i] - c0A,
      db = samplesB[i] - c0B;
    const d = dl * dl + da * da + db * db;
    if (d > maxD1) {
      maxD1 = d;
      far1 = i;
    }
  }
  let c1L = samplesL[far1],
    c1A = samplesA[far1],
    c1B = samplesB[far1];
  let w0 = 0,
    w1 = 0;

  for (let iter = 0; iter < 3; iter++) {
    let s0L = 0,
      s0A = 0,
      s0B = 0,
      s1L = 0,
      s1A = 0,
      s1B = 0;
    w0 = 0;
    w1 = 0;
    for (let i = 0; i < count; i++) {
      const l = samplesL[i],
        a = samplesA[i],
        b = samplesB[i],
        w = samplesW[i];
      const d0 = (l - c0L) ** 2 + (a - c0A) ** 2 + (b - c0B) ** 2;
      const d1 = (l - c1L) ** 2 + (a - c1A) ** 2 + (b - c1B) ** 2;
      if (d0 <= d1) {
        w0 += w;
        s0L += l * w;
        s0A += a * w;
        s0B += b * w;
      } else {
        w1 += w;
        s1L += l * w;
        s1A += a * w;
        s1B += b * w;
      }
    }
    if (!w0 || !w1) return [meanL, meanA, meanB];
    c0L = s0L / w0;
    c0A = s0A / w0;
    c0B = s0B / w0;
    c1L = s1L / w1;
    c1A = s1A / w1;
    c1B = s1B / w1;
  }

  const sep = (c0L - c1L) ** 2 + (c0A - c1A) ** 2 + (c0B - c1B) ** 2;
  if (sep < 0.006 || Math.min(w0, w1) < totalW * 0.12)
    return [meanL, meanA, meanB];
  return w0 >= w1 ? [c0L, c0A, c0B] : [c1L, c1A, c1B];
}

function cartoon(
  rawDetail: Uint8ClampedArray,
  w: number,
  h: number,
  remove: boolean,
  bgTolerance = 0,
  snap = false,
) {
  const s = 16,
    W = w * s,
    H = h * s,
    N = rawDetail.length / 4;
  const data = snap ? snapSupersampledDetail(rawDetail, w, h, s) : rawDetail;
  const mask = new Uint8Array(N),
    queue = new Int32Array(N);
  let end = 0;

  const customBg =
    remove && bgTolerance > 0 ? detectExteriorBackground(data, W, H) : null;
  const tolDistSq =
    customBg && bgTolerance > 0
      ? (0.025 + (Math.min(100, bgTolerance) / 100) * 0.18) ** 2
      : 0;
  const stepLimitSq = tolDistSq * 0.55;
  const bgRgb = customBg ? customBg.rgb : [255, 255, 255];

  for (let i = 0; i < N; i++) {
    const p = i * 4,
      r = data[p],
      g = data[p + 1],
      b = data[p + 2];
    // 3 = transparent but not yet connected to the exterior. An interior
    // transparent hole must not seed removal of white foreground touching it.
    if (data[p + 3] < 128) mask[i] = remove ? 3 : 2;
    else if (remove) {
      const nearWhite =
        Math.min(r, g, b) >= 245 && Math.max(r, g, b) - Math.min(r, g, b) < 9;
      if (customBg) {
        const pixLab = rgbToOklab(r, g, b);
        if (
          oklabDistSq(pixLab, customBg.lab) <= tolDistSq ||
          (customBg.lab[0] > 0.93 && nearWhite)
        )
          mask[i] = 1;
      } else if (nearWhite) {
        mask[i] = 1;
      }
    }
    if (
      remove &&
      mask[i] &&
      (i < W || i >= N - W || i % W === 0 || i % W === W - 1)
    ) {
      mask[i] = 2;
      queue[end++] = i;
    }
  }
  function visit(from: number, i: number) {
    if (i < 0 || i >= N) return;
    if (mask[i] === 3) {
      mask[i] = 2;
      queue[end++] = i;
      return;
    }
    if (mask[i] === 1) {
      if (customBg && data[from * 4 + 3] >= 128 && data[i * 4 + 3] >= 128) {
        const fp = from * 4,
          ip = i * 4;
        const dr = data[fp] - data[ip],
          dg = data[fp + 1] - data[ip + 1],
          db = data[fp + 2] - data[ip + 2];
        // Prevent flood-fill leaking across sharp foreground contour edges.
        if (
          dr * dr + dg * dg + db * db > 2600 &&
          oklabDistSq(
            rgbToOklab(data[fp], data[fp + 1], data[fp + 2]),
            rgbToOklab(data[ip], data[ip + 1], data[ip + 2]),
          ) > stepLimitSq
        )
          return;
      }
      mask[i] = 2;
      queue[end++] = i;
    }
  }
  for (let n = 0; n < end; n++) {
    const i = queue[n];
    if (i % W) visit(i, i - 1);
    if (i % W < W - 1) visit(i, i + 1);
    if (i >= W) visit(i, i - W);
    if (i + W < N) visit(i, i + W);
  }
  if (remove) for (let i = 0; i < N; i++) if (mask[i] === 3) mask[i] = 2;
  if (Math.max(w, h) <= 36) sourceMini = { data, mask };

  const black = match(1, 1, 1);
  const sampL = new Float64Array(256),
    sampA = new Float64Array(256),
    sampB = new Float64Array(256),
    sampW = new Float64Array(256);

  const cells = Array.from({ length: w * h }, (_, k) => {
    let visible = false;
    let blush = 0,
      dark = 0,
      solid = 0,
      fg = 0,
      white = 0,
      weight = 0,
      sumL = 0,
      sumA = 0,
      sumB = 0,
      dr = 0,
      dg = 0,
      db = 0,
      sampCount = 0;

    for (let j = 0; j < s; j++)
      for (let i = 0; i < s; i++) {
        const X = (k % w) * s + i,
          Y = Math.floor(k / w) * s + j;
        const idx = Y * W + X;
        const p = idx * 4;
        const alpha = data[p + 3];
        visible ||= alpha !== 0;
        if (mask[idx] === 2) continue;

        let R = data[p],
          G = data[p + 1],
          B = data[p + 2];

        // Unmix background color contamination on semi-transparent / anti-aliased edge pixels.
        const touchesRemovedBg =
          remove &&
          ((X > 0 && mask[idx - 1] === 2) ||
            (X + 1 < W && mask[idx + 1] === 2) ||
            (Y > 0 && mask[idx - W] === 2) ||
            (Y + 1 < H && mask[idx + W] === 2));

        let edgePenalty = 1;
        if (touchesRemovedBg && alpha >= 128 && alpha < 250) {
          const aNorm = alpha / 255;
          R = Math.max(
            0,
            Math.min(255, Math.round((R - (1 - aNorm) * bgRgb[0]) / aNorm)),
          );
          G = Math.max(
            0,
            Math.min(255, Math.round((G - (1 - aNorm) * bgRgb[1]) / aNorm)),
          );
          B = Math.max(
            0,
            Math.min(255, Math.round((B - (1 - aNorm) * bgRgb[2]) / aNorm)),
          );
          edgePenalty = 0.55;
        } else if (touchesRemovedBg && customBg) {
          const dBg = oklabDistSq(rgbToOklab(R, G, B), customBg.lab);
          if (dBg < tolDistSq * 2.2) {
            R = Math.max(
              0,
              Math.min(255, Math.round((R - 0.32 * bgRgb[0]) / 0.68)),
            );
            G = Math.max(
              0,
              Math.min(255, Math.round((G - 0.32 * bgRgb[1]) / 0.68)),
            );
            B = Math.max(
              0,
              Math.min(255, Math.round((B - 0.32 * bgRgb[2]) / 0.68)),
            );
            edgePenalty = 0.35;
          }
        }

        const l = (R + G * 2 + B) / 4;
        const d = Math.min(i, j, s - 1 - i, s - 1 - j),
          v = (1 + d * 0.32) * edgePenalty;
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
          const [ol, oa, ob] = rgbToOklab(R, G, B);
          weight += v;
          sumL += ol * v;
          sumA += oa * v;
          sumB += ob * v;
          sampL[sampCount] = ol;
          sampA[sampCount] = oa;
          sampB[sampCount] = ob;
          sampW[sampCount] = v;
          sampCount++;
        }
      }

    let labL = 0,
      labA = 0,
      labB = 0;
    let base = black;
    if (weight > 0) {
      const mL = sumL / weight,
        mA = sumA / weight,
        mB = sumB / weight;
      const [cL, cA, cB] = kCentroidOklab(
        sampL,
        sampA,
        sampB,
        sampW,
        sampCount,
        mL,
        mA,
        mB,
        weight,
      );
      labL = cL;
      labA = cA;
      labB = cB;
      base = nearestOklab(cL, cA, cB);
    } else if (solid > 0) {
      [labL, labA, labB] = rgbToOklab(
        Math.round(dr / solid),
        Math.round(dg / solid),
        Math.round(db / solid),
      );
    }
    const shade = solid
      ? match(
          Math.round(dr / solid),
          Math.round(dg / solid),
          Math.round(db / solid),
        )
      : black;
    return {
      blush,
      base,
      shade,
      fg,
      white,
      dark,
      solid,
      weight,
      visible,
      labL,
      labA,
      labB,
    };
  });
  const neighbors = (k: number) =>
    [k % w ? k - 1 : -1, k % w < w - 1 ? k + 1 : -1, k - w, k + w].map(
      (i) => cells[i],
    );
  evidence = cells;
  const resolve = preserve(data, mask, w, h);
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
  labL: number;
  labA: number;
  labB: number;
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
    [i % w ? i - 1 : -1, i % w < w - 1 ? k1(i) : -1, i - w, i + w].filter(
      (k) => k >= 0 && k < g.length,
    );
  function k1(i: number) {
    return i + 1;
  }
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
        const tint: [number, number, number] = [
          l + (colors[base][0] - l) * 0.34,
          a,
          b - 0.012,
        ];
        out[i] = nearestOklab(tint[0], tint[1], tint[2]);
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
      w,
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
let prevBgTolerance = 0;
let prevSnap = false;
let cachedRaw:
  | {
      pixels: Uint8ClampedArray;
      detail?: Uint8ClampedArray;
      w: number;
      h: number;
    }
  | undefined;
let previous: number[][] | undefined;
let resolveInk: ReturnType<typeof cartoon> | undefined;
let previousInk = 65;
let previousStyle = "";
let recolor: ReturnType<typeof designModes> | undefined;

function sampleGrids(
  pixels: Uint8ClampedArray,
  detail: Uint8ClampedArray | undefined,
  w: number,
  h: number,
  ink: number,
  remove: boolean,
  bgTolerance: number,
  snap: boolean,
) {
  const grids: number[][] = [[], [], [], []];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const counts = new Map<number, number>();
      let center = -1,
        rl = 0,
        gl = 0,
        bl = 0,
        n = 0;
      for (let j = 0; j < 6; j++)
        for (let i = 0; i < 6; i++) {
          const p = ((y * 6 + j) * w * 6 + x * 6 + i) * 4;
          if (pixels[p + 3] < 128) continue;
          const id = match(pixels[p], pixels[p + 1], pixels[p + 2]);
          counts.set(id, (counts.get(id) || 0) + 1);
          if (i === 3 && j === 3) center = id;
          rl += srgbLinear[pixels[p]];
          gl += srgbLinear[pixels[p + 1]];
          bl += srgbLinear[pixels[p + 2]];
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
        n >= 18 ? nearestOklab(...linearToOklab(rl / n, gl / n, bl / n)) : -1,
      );
      grids[2].push(main);
      grids[3].push(line?.[0] ?? main);
    }
  sourceMini = undefined;
  recolor = undefined;
  resolveInk = undefined;
  if (detail) {
    whiteMask = remove;
    prevBgTolerance = bgTolerance;
    prevSnap = snap;
    previousInk = ink;
    resolveInk = cartoon(detail, w, h, remove, bgTolerance, snap);
    grids.splice(3, 1, ...resolveInk(ink));
  }
  return grids;
}

self.onmessage = ({
  data: {
    pixels,
    detail,
    remove,
    bgTolerance,
    snap,
    allowed,
    minBeads = 0,
    dither = 0,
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
  const paletteChanged =
    (!reuse || allowed !== undefined) && setAllowedPalette(allowed);

  function finish(raw: number[][]) {
    const style = [outline, shadows, previousInk, activeAllowedKey].join("/");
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
    const result = all.map((g, modeIdx) => {
      const clean = protectBlanks
        ? g.map((id, k) => (evidence[k].visible ? id : -1))
        : g;
      let capped = limit(clean, max, w);
      if (minBeads >= 2) capped = consolidateRareColors(capped, w, minBeads);
      if (dither > 0 && (modeIdx === 6 || modeIdx === 7))
        capped = ditherOklab(capped, w, h, evidence, dither);
      return capped;
    });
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
    const nextRemove = remove !== undefined ? !!remove : whiteMask;
    const nextTol = bgTolerance !== undefined ? bgTolerance : prevBgTolerance;
    const nextSnap = snap !== undefined ? !!snap : prevSnap;
    const nextInk = ink !== undefined ? ink : previousInk;
    if (
      cachedRaw &&
      (paletteChanged ||
        nextRemove !== whiteMask ||
        nextTol !== prevBgTolerance ||
        nextSnap !== prevSnap)
    ) {
      previous = sampleGrids(
        cachedRaw.pixels,
        cachedRaw.detail,
        w,
        h,
        nextInk,
        nextRemove,
        nextTol,
        nextSnap,
      );
    } else if (resolveInk && ink !== undefined && ink !== previousInk) {
      previous.splice(3, 4, ...resolveInk(ink));
      previousInk = ink;
    }
    finish(previous);
    return;
  }

  const effRemove = !!remove;
  const effTol = bgTolerance ?? 0;
  const effSnap = !!snap;
  const effInk = ink ?? 65;
  cachedRaw = { pixels, detail, w, h };
  previous = sampleGrids(
    pixels,
    detail,
    w,
    h,
    effInk,
    effRemove,
    effTol,
    effSnap,
  );
  finish(previous);
};
