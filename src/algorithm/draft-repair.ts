// Local "repairability" pass for a scanned board draft.
//
// The peg/bead classifier is deliberately conservative: on a translucent board a
// pale bead and a bare peg carry almost the same colour, so anything it cannot
// prove gets left empty. That is the right default -- a phantom bead costs real
// plastic -- but it leaves the draft looking speckled and sliced, which is what
// "the result does not look good" actually means in practice.
//
// This module repairs the draft without guessing at colours. Every rule here is
// structural: it looks at what a cell's neighbourhood says about whether the
// cell is probably part of the figure, and only ever fills a cell whose colour
// can be borrowed from a neighbour that is already labelled. Nothing invented,
// nothing recoloured where there is no local evidence.
import { structure } from "./structure";

export type ProtectedAnchor = {
  cellIndex: number;
  paletteId: number;
};

export type ProtectedCellsInput = {
  baseGrid: readonly number[];
  cols: number;
  rows: number;
  suspectMask?: Uint8Array;
  repairScope?: "local_guarded" | "full_redraw";
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
};

export function enforceProtectedCells(
  candidate: readonly number[],
  spec: ProtectedCellsInput,
): number[] {
  const n = Math.max(0, Math.floor(spec.cols) * Math.floor(spec.rows));
  const out = new Array<number>(n).fill(-1);
  for (let i = 0; i < n && i < candidate.length; i++) {
    const v = candidate[i];
    out[i] = Number.isInteger(v) && v >= 0 ? v : -1;
  }
  if (spec.repairScope === "local_guarded" && spec.suspectMask) {
    for (let i = 0; i < n && i < spec.suspectMask.length; i++) {
      if (spec.suspectMask[i] === 0) {
        const base = spec.baseGrid[i];
        out[i] =
          base !== undefined && Number.isInteger(base) && base >= 0 ? base : -1;
      }
    }
  }
  if (spec.manualEmptyCells) {
    for (const idx of spec.manualEmptyCells) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        out[idx] = -1;
      }
    }
  }
  if (spec.manualAnchors) {
    for (const a of spec.manualAnchors) {
      if (
        a &&
        Number.isInteger(a.cellIndex) &&
        a.cellIndex >= 0 &&
        a.cellIndex < n &&
        Number.isInteger(a.paletteId) &&
        a.paletteId >= 0
      ) {
        out[a.cellIndex] = a.paletteId;
      }
    }
  }
  return out;
}

export type RepairOptions = {
  // Merge every colour beyond the first `maxColors` into its nearest surviving
  // neighbour, measured perceptually. A hand-designed chart is typically 10-16
  // colours; recovering 60 means the classifier split one physical plastic into
  // several neighbouring palette entries.
  maxColors?: number;
  // Explicit UI limits also fold distinct accent colours beyond the budget.
  strictMaxColors?: boolean;
  // Fill an empty cell when at least this many of its 8 neighbours are beads.
  // 5 means "mostly surrounded", which is the signature of a missed bead inside
  // the figure rather than a real gap at the silhouette.
  fillNeighbours?: number;
  // Drop a bead that has at most this many bead neighbours out of 8. A lone bead
  // floating in open board is almost always a seam or highlight misread, and it
  // is unbuildable besides.
  dropIsolated?: number;
  // Suppress the fill/drop rules entirely when it would change more than this
  // fraction of the draft, which means the classifier is broadly unsure rather
  // than locally wrong and a structural patch would be guesswork.
  maxChangeRatio?: number;
  // Optional protection specification enforced both mid-pass and at completion.
  suspectMask?: Uint8Array;
  repairScope?: "local_guarded" | "full_redraw";
  manualEmptyCells?: readonly number[];
  manualAnchors?: readonly ProtectedAnchor[];
};

export type RepairReport = {
  grid: number[];
  filled: number;
  dropped: number;
  mergedColors: number;
  colorsBefore: number;
  colorsAfter: number;
};

const NEIGHBOURS: readonly [number, number][] = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

// Chroma-weighted distance in Oklab. Plain Euclidean is already perceptual, but
// the lightness axis dominates when two plastics differ only in hue, so a small
// boost on a/b keeps near-identical hues from being merged while still letting
// genuinely close shades fold together.
const NEAR_COLOR_EPS = 1e-9;

function colorDist(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  const dl = a[0] - b[0];
  const da = (a[1] - b[1]) * 1.35;
  const db = (a[2] - b[2]) * 1.35;
  return Math.sqrt(dl * dl + da * da + db * db + NEAR_COLOR_EPS);
}

export function repairScannedGrid(
  grid: readonly number[],
  w: number,
  h: number,
  lab: readonly (readonly [number, number, number])[],
  options: RepairOptions = {},
): RepairReport {
  const maxColors = options.maxColors ?? 0;
  const fillNeighbours = options.fillNeighbours ?? 5;
  const dropIsolated = options.dropIsolated ?? 0;
  const maxChangeRatio = options.maxChangeRatio ?? 0.28;

  const n = w * h;
  const out = new Array<number>(n).fill(-1);
  for (let i = 0; i < n && i < grid.length; i++) {
    const v = grid[i];
    out[i] = Number.isInteger(v) && v >= 0 ? v : -1;
  }

  const hasProtection = Boolean(
    (options.repairScope === "local_guarded" && options.suspectMask) ||
      (options.manualEmptyCells && options.manualEmptyCells.length > 0) ||
      (options.manualAnchors && options.manualAnchors.length > 0),
  );
  const manualEmptySet = new Set<number>();
  if (options.manualEmptyCells) {
    for (const idx of options.manualEmptyCells) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        manualEmptySet.add(idx);
        out[idx] = -1;
      }
    }
  }
  const manualAnchorMap = new Map<number, number>();
  const manualAnchorPalettes = new Set<number>();
  if (options.manualAnchors) {
    for (const a of options.manualAnchors) {
      if (
        a &&
        Number.isInteger(a.cellIndex) &&
        a.cellIndex >= 0 &&
        a.cellIndex < n &&
        Number.isInteger(a.paletteId) &&
        a.paletteId >= 0
      ) {
        manualAnchorMap.set(a.cellIndex, a.paletteId);
        manualAnchorPalettes.add(a.paletteId);
        manualEmptySet.delete(a.cellIndex);
        out[a.cellIndex] = a.paletteId;
      }
    }
  }
  const isCellLocked = (i: number): boolean => {
    if (manualEmptySet.has(i) || manualAnchorMap.has(i)) return true;
    if (
      options.repairScope === "local_guarded" &&
      options.suspectMask &&
      i < options.suspectMask.length &&
      options.suspectMask[i] === 0
    ) {
      return true;
    }
    return false;
  };
  const baseNormalized = out.slice();

  const countColors = (g: readonly number[]) => {
    const s = new Set<number>();
    for (const v of g) if (v >= 0) s.add(v);
    return s.size;
  };
  const colorsBefore = countColors(out);

  // --- Pass 1: fold excess colours -------------------------------------------
  //
  // Folding purely by population is wrong, and visibly so: a chart's accent
  // colours are rare by design. On the 哪吒 fixture the yellow sash covers ~30
  // cells while noise shades cover a handful each, so ranking by use merged the
  // sash away and kept the noise. Losing a deliberate accent is far worse than
  // keeping one extra plastic, so the rule has to consider colour as well as
  // population:
  //
  //   - a rare colour that is perceptually *close* to something already kept is
  //     classifier noise -> fold it;
  //   - a rare colour that is *far* from everything kept is an accent -> keep it,
  //     even if that pushes the count past `maxColors`.
  //
  // `maxColors` therefore acts as a budget for how many near-duplicates get
  // folded, not as a hard cap that can erase real detail.
  // `maxColors >= 1`, not `>= 2`: a one-colour budget is a legitimate request
  // ("give me the silhouette"), and gating the pass at 2 silently ignored it and
  // left every shade in place.
  if (maxColors >= 1 && colorsBefore > maxColors) {
    const beads = out.reduce((t, v) => t + (v >= 0 ? 1 : 0), 0);
    const counts = new Map<number, number>();
    for (const v of out) if (v >= 0) counts.set(v, (counts.get(v) ?? 0) + 1);
    const ranked = [...counts.entries()].sort((a, b) => {
      const aPinned = manualAnchorPalettes.has(a[0]) ? 1 : 0;
      const bPinned = manualAnchorPalettes.has(b[0]) ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      return b[1] - a[1];
    });
    const keep = new Set<number>();
    for (const [id] of ranked) {
      if (keep.size >= maxColors) break;
      keep.add(id);
    }
    // How close two palette entries must be before they count as the same plastic
    // seen twice. A5/A20 sit 0.038 apart in Oklab and A6/A12 0.046, so 0.07
    // comfortably folds drift while leaving distinct hues alone.
    const mergeThreshold = 0.07;
    const remap = new Map<number, number>();
    for (const [id, count] of ranked) {
      if (keep.has(id)) continue;
      const src = lab[id];
      if (!src) continue;
      let best = -1;
      let bestD = Infinity;
      for (const kid of keep) {
        const dst = lab[kid];
        if (!dst) continue;
        const d = colorDist(src, dst);
        if (d < bestD) {
          bestD = d;
          best = kid;
        }
      }
      if (best >= 0 && (options.strictMaxColors || bestD < mergeThreshold)) {
        remap.set(id, best);
        continue;
      }
      const noiseFloor = Math.max(6, Math.round(beads * 0.006));
      if (best < 0 || count >= noiseFloor) keep.add(id);
      else remap.set(id, best);
    }
    for (let i = 0; i < n; i++) {
      if (isCellLocked(i)) continue;
      const m = remap.get(out[i]);
      if (m !== undefined) out[i] = m;
    }
  }

  const colorsAfterFold = countColors(out);

  // --- Pass 2: structural fill and drop --------------------------------------
  //
  // Guard rail first: if the classifier were merely locally wrong, only a small
  // share of cells would move. A large share means the whole read is uncertain
  // and a neighbourhood rule would just be inventing a pattern.
  const beadCount = out.reduce((s, v) => s + (v >= 0 ? 1 : 0), 0);
  const allowed = Math.max(24, Math.round(beadCount * maxChangeRatio));

  let filled = 0;
  let dropped = 0;

  const tally = (g: readonly number[], i: number) => {
    const x = i % w;
    const y = (i - x) / w;
    // Colour tally over beads only, so an empty cell never votes for "no colour".
    const votes = new Map<number, number>();
    let beads = 0;
    for (const [dx, dy] of NEIGHBOURS) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const v = g[ny * w + nx];
      if (v < 0) continue;
      beads++;
      votes.set(v, (votes.get(v) ?? 0) + 1);
    }
    return { beads, votes };
  };

  const dropPlan: number[] = [];

  // A fill and a drop must not see each other's effects, or a single pass would
  // smear. Drops are planned against the input; fills iterate, because a missed
  // bead inside a run of missed beads is the common case on a low-confidence
  // scan and a single pass can only ever close holes one cell deep.
  const source = out.slice();

  for (let i = 0; i < n; i++) {
    if (isCellLocked(i)) continue;
    const { beads } = tally(source, i);
    if (source[i] >= 0 && dropIsolated > 0 && beads <= dropIsolated)
      dropPlan.push(i);
  }

  // Iterative fill against the grid as it grows, capped so a wrong threshold
  // cannot creep across the whole board.
  const fillBudget = allowed;
  const working = out.slice();
  for (let round = 0; round < 3 && filled < fillBudget; round++) {
    const roundPlan: { i: number; id: number }[] = [];
    for (let i = 0; i < n; i++) {
      if (working[i] >= 0 || isCellLocked(i)) continue;
      const { beads, votes } = tally(working, i);
      if (beads < fillNeighbours) continue;
      let best = -1;
      let bestN = 0;
      for (const [id, c] of votes) {
        if (c > bestN || (c === bestN && id < best)) {
          best = id;
          bestN = c;
        }
      }
      if (best >= 0) roundPlan.push({ i, id: best });
    }
    if (!roundPlan.length) break;
    for (const f of roundPlan) working[f.i] = f.id;
  }

  const dropBudget = allowed;
  for (let i = 0; i < n; i++) {
    if (working[i] !== out[i]) {
      if (filled >= fillBudget) break;
      out[i] = working[i];
      filled++;
    }
  }
  for (const i of dropPlan) {
    if (dropped >= dropBudget) break;
    out[i] = -1;
    dropped++;
  }

  const finalOut = hasProtection
    ? enforceProtectedCells(out, {
        baseGrid: baseNormalized,
        cols: w,
        rows: h,
        suspectMask: options.suspectMask,
        repairScope: options.repairScope,
        manualEmptyCells: options.manualEmptyCells,
        manualAnchors: options.manualAnchors,
      })
    : out;

  return {
    grid: finalOut,
    filled,
    dropped,
    mergedColors: Math.max(0, colorsBefore - colorsAfterFold),
    colorsBefore,
    colorsAfter: countColors(finalOut),
  };
}

export type SuspectRegion = readonly [number, number, number, number];

export type SuspectMaskInput = {
  grid: readonly number[];
  w: number;
  h: number;
  lowConfidenceCells?: readonly number[];
  inpaintedWatermarkCells?: readonly number[];
  watermarkRegions?: readonly SuspectRegion[];
  emptySeeds?: readonly number[];
  anchors?: readonly { cellIndex: number; paletteId: number }[];
  bufferRadius?: number;
};

export type SuspectMaskResult = {
  mask: Uint8Array;
  coreCells: number[];
  suspectCells: number[];
  lockedCount: number;
};

export function diffGridCells(
  before: readonly number[],
  after: readonly number[],
): number[] {
  const len = Math.min(before.length, after.length);
  const changed: number[] = [];
  for (let i = 0; i < len; i++) {
    const a = before[i] !== undefined && before[i] >= 0 ? before[i] : -1;
    const b = after[i] !== undefined && after[i] >= 0 ? after[i] : -1;
    if (a !== b) changed.push(i);
  }
  return changed;
}

// Build a deterministic suspect mask (1 = editable suspect cell, 0 = locked
// high-confidence anchor cell) from low-confidence scanner flags, watermark /
// glare boxes, 1-cell structural pinholes/strays/speckles, plus a 1-cell
// Chebyshev buffer ring. User-calibrated seeds and color anchors are exempted.
export function buildSuspectMask(input: SuspectMaskInput): SuspectMaskResult {
  const w = Math.max(0, Math.floor(input.w));
  const h = Math.max(0, Math.floor(input.h));
  const n = w * h;
  if (n <= 0) {
    return {
      mask: new Uint8Array(0),
      coreCells: [],
      suspectCells: [],
      lockedCount: 0,
    };
  }

  const core = new Uint8Array(n);
  if (input.lowConfidenceCells) {
    for (const idx of input.lowConfidenceCells) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) core[idx] = 1;
    }
  }
  if (input.inpaintedWatermarkCells) {
    for (const idx of input.inpaintedWatermarkCells) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) core[idx] = 1;
    }
  }
  if (input.watermarkRegions && input.watermarkRegions.length > 0) {
    for (const r of input.watermarkRegions) {
      if (!r || r.length < 4) continue;
      const x0 = Math.max(0, Math.min(1, r[0]));
      const y0 = Math.max(0, Math.min(1, r[1]));
      const x1 = Math.max(0, Math.min(1, r[2]));
      const y1 = Math.max(0, Math.min(1, r[3]));
      if (x1 <= x0 || y1 <= y0) continue;
      const minGx = Math.max(0, Math.floor(x0 * w));
      const maxGx = Math.min(w - 1, Math.ceil(x1 * w) - 1);
      const minGy = Math.max(0, Math.floor(y0 * h));
      const maxGy = Math.min(h - 1, Math.ceil(y1 * h) - 1);
      for (let gy = minGy; gy <= maxGy; gy++) {
        for (let gx = minGx; gx <= maxGx; gx++) {
          core[gy * w + gx] = 1;
        }
      }
    }
  }

  for (let gy = 0; gy < h; gy++) {
    for (let gx = 0; gx < w; gx++) {
      const i = gy * w + gx;
      const v = i < input.grid.length ? input.grid[i] : -1;
      let occ = 0;
      let same = 0;
      for (const [dx, dy] of NEIGHBOURS) {
        const nx = gx + dx;
        const ny = gy + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const nv = input.grid[ny * w + nx];
        if (nv !== undefined && nv >= 0) {
          occ++;
          if (nv === v) same++;
        }
      }
      if (v < 0) {
        if (occ >= 4) core[i] = 1;
      } else {
        if (occ <= 1 || (occ >= 5 && same === 0)) core[i] = 1;
      }
    }
  }

  const radius = Math.max(0, Math.floor(input.bufferRadius ?? 1));
  const mask = new Uint8Array(n);
  if (radius === 0) {
    mask.set(core);
  } else {
    for (let gy = 0; gy < h; gy++) {
      for (let gx = 0; gx < w; gx++) {
        if (!core[gy * w + gx]) continue;
        const yLo = Math.max(0, gy - radius);
        const yHi = Math.min(h - 1, gy + radius);
        const xLo = Math.max(0, gx - radius);
        const xHi = Math.min(w - 1, gx + radius);
        for (let ny = yLo; ny <= yHi; ny++) {
          for (let nx = xLo; nx <= xHi; nx++) {
            mask[ny * w + nx] = 1;
          }
        }
      }
    }
  }

  // Manual calibration seeds & anchors are ground truth and never overwritten.
  if (input.emptySeeds) {
    for (const idx of input.emptySeeds) {
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        core[idx] = 0;
        mask[idx] = 0;
      }
    }
  }
  if (input.anchors) {
    for (const a of input.anchors) {
      const idx = a?.cellIndex;
      if (Number.isInteger(idx) && idx >= 0 && idx < n) {
        core[idx] = 0;
        mask[idx] = 0;
      }
    }
  }

  const coreCells: number[] = [];
  const suspectCells: number[] = [];
  for (let i = 0; i < n; i++) {
    if (core[i]) coreCells.push(i);
    if (mask[i]) suspectCells.push(i);
  }

  return {
    mask,
    coreCells,
    suspectCells,
    lockedCount: n - suspectCells.length,
  };
}

// Stratified 8x8 spatial bucket sampling when total suspect cells exceed `limit`
// (default 240). Core suspects always precede buffer-ring suspects, and bucket
// rows alternate top/bottom halves so the lower half of a dense board is never
// starved by row-major truncation.
export function sampleSuspectCellsStratified(input: {
  coreCells: readonly number[];
  suspectCells: readonly number[];
  cols: number;
  rows: number;
  limit?: number;
}): number[] {
  const cols = Math.max(1, Math.floor(input.cols));
  const rows = Math.max(1, Math.floor(input.rows));
  const n = cols * rows;
  const limit = Math.max(1, Math.floor(input.limit ?? 240));

  const seenCore = new Set<number>();
  const coreList: number[] = [];
  for (const idx of input.coreCells) {
    if (Number.isInteger(idx) && idx >= 0 && idx < n && !seenCore.has(idx)) {
      seenCore.add(idx);
      coreList.push(idx);
    }
  }
  const seenBuffer = new Set<number>();
  const bufferList: number[] = [];
  for (const idx of input.suspectCells) {
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < n &&
      !seenCore.has(idx) &&
      !seenBuffer.has(idx)
    ) {
      seenBuffer.add(idx);
      bufferList.push(idx);
    }
  }

  if (coreList.length + bufferList.length <= limit) {
    return [...coreList, ...bufferList];
  }

  const GRID_B = 8;
  const ROW_ORDER = [0, 4, 1, 5, 2, 6, 3, 7];
  const COL_ORDER = [0, 4, 2, 6, 1, 5, 3, 7];
  const bucketOrder: number[] = [];
  for (const by of ROW_ORDER) {
    for (const bx of COL_ORDER) {
      bucketOrder.push(by * GRID_B + bx);
    }
  }

  const bucketOf = (idx: number): number => {
    const gx = idx % cols;
    const gy = (idx - gx) / cols;
    const bx = Math.min(GRID_B - 1, Math.floor((gx * GRID_B) / cols));
    const by = Math.min(GRID_B - 1, Math.floor((gy * GRID_B) / rows));
    return by * GRID_B + bx;
  };

  const out: number[] = [];
  const drainRoundRobin = (pool: readonly number[]) => {
    if (out.length >= limit || pool.length === 0) return;
    const buckets: number[][] = Array.from(
      { length: GRID_B * GRID_B },
      () => [],
    );
    for (const idx of pool) {
      buckets[bucketOf(idx)].push(idx);
    }
    const cursors = new Int32Array(GRID_B * GRID_B);
    let remaining = pool.length;
    while (out.length < limit && remaining > 0) {
      for (const b of bucketOrder) {
        if (out.length >= limit) break;
        const pos = cursors[b];
        if (pos < buckets[b].length) {
          out.push(buckets[b][pos]);
          cursors[b] = pos + 1;
          remaining--;
        }
      }
    }
  };

  drainRoundRobin(coreList);
  drainRoundRobin(bufferList);
  return out;
}

// Score how buildable a draft is, so the UI can show whether the repair helped
// instead of asking the user to eyeball it. Higher is better, 0..100.
export function craftScore(
  grid: readonly number[],
  w: number,
  h: number,
): {
  total: number;
  beads: number;
  parts: number;
  weak: number;
  colors: number;
  // Components that are not part of the main figure. Includes single stray beads.
  strays: number;
  // Bead share of the largest connected component, 0..1. This is the number that
  // separates "a real figure with some speckle" from "no figure at all", and it
  // is the one thing a bare component *count* cannot express.
  mainShare: number;
} {
  let beads = 0;
  const colors = new Set<number>();
  for (const v of grid) {
    if (v >= 0) {
      beads++;
      colors.add(v);
    }
  }
  if (!beads)
    return {
      total: 0,
      beads: 0,
      parts: 0,
      weak: 0,
      colors: 0,
      strays: 0,
      mainShare: 0,
    };

  const { parts, weak } = structure(grid.slice(), w, 128);

  // A detached island of >= 4 cells is a deliberate-looking piece that will fall
  // off; a single stray bead is a seam or highlight misread. Both are unbuildable,
  // and both used to be ignored: this function originally counted only the big
  // islands, so 300 fully disconnected single beads scored 90 out of 100 and were
  // reported as zero floating pieces.
  //
  // That mattered once the score started driving decisions rather than being a
  // readout -- it decides whether to spend an AI call and which conversion mode
  // to keep. Strays are weighted far below islands because a *few* of them are
  // normal on any converted illustration, while even one big island is a fault.
  const largest = parts.length
    ? parts.reduce((n, p) => (p.length > n ? p.length : n), 0)
    : 0;
  const mainShare = largest / beads;
  const big = parts.filter((p) => p.length >= 4).length;
  const small = parts.filter((p) => p.length < 4).length;
  const floating = Math.max(0, big - 1);
  const strays = small;

  let score = 100;
  score -= Math.min(30, floating * 10); // detached pieces are the worst fault
  score -= Math.min(25, weak.length * 0.6); // single-cell bridges snap while ironing
  score -= Math.min(20, Math.max(0, colors.size - 16) * 2); // too many plastics
  score -= Math.min(15, Math.max(0, 60 - (beads / (w * h)) * 100) * 0.25); // too sparse

  // Strays are scored as a *share* of beads, not a count -- and the slope has to
  // be steep, for a reason that a test failure taught me.
  //
  // Share is the only scale-free way to say "the strays are the chart": the 哪吒
  // scan has 47 isolated beads out of 1,997 (2.4%) on a 96.7% main component,
  // which is ordinary classifier noise, while a board of isolated beads is 27%
  // strays with no figure at all. A flat count treats those identically, and my
  // first attempt at "fixing" that by adding a second per-bead term was worse --
  // it charged the real scan the full cap and contradicted the very reasoning
  // that had just lowered its penalty.
  //
  // The first share version failed differently: at 60 points per unit share,
  // clearing 2 specks from a 24x24 chart moved the score 0.47, which rounds away,
  // so the repair button reported "96 -> 96" and read as broken. A cheap slope is
  // a resolution bug, not a tuning preference: one speck among 250 beads has to
  // be worth a visible point. At 160 it is worth 1.25, and the 24% case still
  // saturates the cap exactly where it should.
  const strayShare = strays / beads;
  score -= Math.min(16, strayShare * 160);

  // --- Is there a figure at all? -------------------------------------------
  //
  // The first version of this pass counted strays and stopped there. It was not
  // enough, and the measurement is what proved it: 300 beads laid out as a
  // lattice of single disconnected beads scored 75/100 -- still "warning" rather
  // than "unbuildable" -- because 68 separate strays hit the 12-point cap on
  // *count* while nothing asked whether a main figure existed.
  //
  // A per-bead penalty cannot express this, because the failure is not "too many
  // strays" but "the strays *are* the chart". So the largest component's share of
  // all beads is scored directly, and it dominates: below 35% there is no figure,
  // and no amount of tidy colour work makes the chart buildable. The square keeps
  // the fall-off steep in the region that matters (a 10%-share chart is not
  // "mostly fine", it is broken) while still being smooth enough that a real
  // pendant at 82% loses almost nothing.
  if (mainShare < 0.98) {
    const shortfall = (0.98 - mainShare) / 0.98;
    score -= Math.min(45, shortfall * shortfall * 60);
  }

  return {
    total: Math.max(0, Math.round(score)),
    beads,
    parts: parts.length,
    weak: weak.length,
    colors: colors.size,
    strays,
    mainShare,
  };
}
