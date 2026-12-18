// Small-grid pass. Reuse the original background mask and OKLab colour space.
// The union with the baseline stays within the cap, including after locking.
export function miniature(
  rgba: Uint8ClampedArray,
  mask: Uint8Array,
  w: number,
  h: number,
  base: number[],
  maxColors: number,
  ink: number,
  lab: number[][],
  distances: number[][],
  match: (r: number, g: number, b: number) => number,
) {
  const width = w * 16,
    counts = new Map<number, number>();
  for (const id of base) if (id >= 0) counts.set(id, (counts.get(id) ?? 0) + 1);
  if (!counts.size) return base.slice();
  // A dark feature completely lost by the initial reduction may use a free slot.
  // Never displace a baseline shade needed by a subsequently locked cell.
  if (
    counts.size < maxColors &&
    ![...counts.keys()].some((id) => lab[id][0] < 0.46)
  ) {
    let darkest = 120,
      shade = -1;
    for (let i = 0; i < mask.length; i++) {
      const p = i * 4,
        l = (rgba[p] + 2 * rgba[p + 1] + rgba[p + 2]) / 4;
      if (mask[i] !== 2 && l < darkest) {
        darkest = l;
        shade = match(rgba[p], rgba[p + 1], rgba[p + 2]);
      }
    }
    if (shade >= 0) counts.set(shade, 0);
  }
  if (counts.size < 2) return base.slice();
  // Collapse almost identical fills before voting. Retain distinct accents even at one bead.
  const shades: number[] = [];
  for (const [id] of [...counts].sort((a, b) => b[1] - a[1])) {
    if (!shades.some((c) => distances[c][id] < 0.00032)) shades.push(id);
  }
  const nearest = lab.map((_, i) =>
    shades.reduce((a, b) => (distances[i][a] <= distances[i][b] ? a : b)),
  );
  const samples = new Int16Array(mask.length).fill(-1);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 2) continue;
    const p = i * 4;
    samples[i] = nearest[match(rgba[p], rgba[p + 1], rgba[p + 2])];
  }
  // Map compact enclosed ink components to their centroids before downsampling.
  // One dark pupil can straddle four grid cells and lose every majority vote.
  const anchors = new Map<number, number>();
  const queue = new Int32Array(samples.length),
    seen = new Uint8Array(samples.length);
  for (let start = 0; start < samples.length; start++) {
    if (seen[start] || samples[start] < 0 || lab[samples[start]][0] > 0.46)
      continue;
    let size = 1,
      sx = 0,
      sy = 0,
      boundary = false;
    queue[0] = start;
    seen[start] = 1;
    for (let j = 0; j < size; j++) {
      const p = queue[j],
        x = p % width;
      sx += x;
      sy += Math.floor(p / width);
      if (!x || x === width - 1) boundary = true;
      for (const next of [
        p - width,
        p + width,
        x ? p - 1 : -1,
        x < width - 1 ? p + 1 : -1,
      ]) {
        if (!(samples[next] >= 0)) {
          boundary = true;
          continue;
        }
        if (!seen[next] && lab[samples[next]][0] < 0.46) {
          queue[size++] = next;
          seen[next] = 1;
        }
      }
    }
    if (boundary || size < 9 || size > 600) continue;
    const cell = Math.floor(sy / size / 16) * w + Math.floor(sx / size / 16);
    if (base[cell] >= 0) anchors.set(cell, samples[start]);
  }
  // A pupil touching an eyelid is part of a much larger dark component.
  // Look for consecutive short ink runs with bright flanks on both sides.
  // Collapse each track to a single cell to avoid thickening the entire line.
  type Track = {
    x: number;
    y: number;
    rows: number;
    id: number;
    last: number;
    span: number;
    bright: number;
  };
  const tracks: Track[] = [];
  let active: Track[] = [];
  const lightAt = (p: number) =>
    samples[p] >= 0
      ? Math.min(rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2])
      : 0;
  const inkAt = (p: number) =>
    samples[p] >= 0 &&
    Math.max(rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]) < 85;
  for (let y = 0; y < h * 16; y++) {
    active = active.filter((t) => t.last === y - 1);
    const row = y * width;
    for (let x = 2; x < width - 2; x++) {
      if (!inkAt(row + x)) continue;
      const left = x;
      while (x < width && inkAt(row + x)) x++;
      const span = x - left;
      if (span < 3 || span > 28 || x + 2 >= width || left < 3) continue;
      const a = Math.max(lightAt(row + left - 2), lightAt(row + left - 3));
      const b = Math.max(lightAt(row + x + 1), lightAt(row + x + 2));
      if (Math.min(a, b) < 175 || Math.max(a, b) < 232) continue;
      const mid = (left + x - 1) * 0.5;
      const prev = active.find(
        (t) => t.last === y - 1 && Math.abs(t.x / t.rows - mid) < 3,
      );
      if (prev) {
        prev.span += span;
        prev.bright += Math.max(a, b);
        prev.rows++;
        prev.x += mid;
        prev.y += y;
        prev.last = y;
      } else {
        const t = {
          span,
          bright: Math.max(a, b),
          x: mid,
          y,
          rows: 1,
          last: y,
          id: samples[row + left],
        };
        tracks.push(t);
        active.push(t);
      }
    }
  }
  // Prefer the strongest response within a one-bead neighbourhood.
  const picked = new Set<number>();
  for (const t of tracks.sort((a, b) => b.rows - a.rows)) {
    if (
      t.rows < 4 ||
      t.rows > 32 ||
      t.bright / t.rows < 244 ||
      t.rows * t.rows < 1.2 * t.span ||
      t.rows * t.rows > 3 * t.span
    )
      continue;
    const k = Math.floor(t.y / t.rows / 16) * w + Math.floor(t.x / t.rows / 16);
    if (base[k] < 0 || lab[t.id][0] >= 0.46) continue;
    const nearby = [
      k,
      k - w,
      k + w,
      k % w ? k - 1 : -1,
      k % w < w - 1 ? k + 1 : -1,
    ];
    if (!nearby.some((j) => picked.has(j))) {
      anchors.set(k, t.id);
      picked.add(k);
    }
  }
  const adjacent = base.map((_, i) =>
    [i - w, i + w, i % w ? i - 1 : -1, i % w < w - 1 ? i + 1 : -1].filter(
      (k) => base[k] >= 0,
    ),
  );
  const votes = new Float32Array(lab.length);
  function sample(i: number, dx: number, dy: number) {
    const left = (i % w) * 16 + dx,
      top = Math.floor(i / w) * 16 + dy;
    let weight = 0,
      dark = 0,
      light = 0;
    for (const id of shades) votes[id] = 0;
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) {
        if (left + x < 0 || left + x >= width) continue;
        const id = samples[(top + y) * width + left + x];
        if (!(id >= 0)) continue;
        const v = x >= 4 && x < 12 && y >= 4 && y < 12 ? 2 : 1;
        votes[id] += v;
        weight += v;
        if (lab[id][0] < 0.48) dark += v;
        if (lab[id][0] > 0.85) light += v;
      }
    const ratio = dark / weight;
    const edge = adjacent[i].length < 4;
    // Thin external strokes survive at lower coverage than internal shading.
    const line = ratio > (edge ? 0.33 : 0.51) - ink * 0.0015;
    let best = nearest[base[i]],
      max = 0;
    for (const id of shades) {
      if (!votes[id]) continue;
      const [l, a, b] = lab[id];
      const strength =
        votes[id] * (1 + Math.min(0.65, Math.hypot(a, b) * 4)) +
        (l < 0.48 === line ? weight * 0.42 : 0);
      if (strength > max) {
        max = strength;
        best = id;
      }
    }
    return { id: best, dark: ratio || 0, light: light / weight || 0 };
  }
  let bestGrid = base.slice(),
    bestScore = -Infinity;
  // A quarter-cell phase shift can separate a pupil and a nearby dark outline.
  // Compare against unshifted support so extra contrast alone cannot win.
  const center = base.map((id, i) => (id < 0 ? null : sample(i, 0, 0)));
  for (const y of [0, -4, 4])
    for (const x of [0, -4, 4]) {
      const cells =
        x || y ? center.map((c, i) => c && sample(i, x, y)) : center;
      const grid = cells.map((c, i) => {
        if (!c) return -1;
        const ref = center[i]!;
        if (anchors.has(i)) return anchors.get(i)!;
        // Retain a high-contrast silhouette where ink touches the outside.
        if (
          adjacent[i].length < 4 &&
          lab[base[i]][0] < 0.42 &&
          ref.dark > 0.08 &&
          c.light < 0.96
        )
          return base[i];
        return c.id;
      });
      let score = 0;
      for (let i = 0; i < grid.length; i++) {
        const c = cells[i],
          ref = center[i];
        if (!c || !ref) continue;
        const ns = adjacent[i],
          l = lab[c.id][0];
        const contrast = ns.map((j) => cells[j]!.dark);
        // Reward supported small dark peaks (eyes, nose) and enclosed negative space.
        const peak = c.dark - Math.max(...contrast, 0);
        const hole = Math.min(...contrast, 1) - c.dark;
        if (ns.length >= 3 && peak > 0.17 && l < 0.48) score += peak * 3;
        if (ns.length >= 3 && hole > 0.22 && c.light > 0.35 && l > 0.85)
          score += hole * 3;
        score -= Math.abs(ref.dark - Number(l < 0.48)) * 0.45;
        score -= distances[c.id][ref.id] * 0.28;
        for (const j of ns) {
          if (j > i) continue;
          const border = Math.abs(l - lab[cells[j]!.id][0]);
          score += border * (Math.abs(c.dark - cells[j]!.dark) - 0.24);
        }
        // Suppress only low-contrast specks surrounded by a repeated shade.
        const fill = ns
          .map((j) => cells[j]!.id)
          .find((id) => ns.filter((k) => cells[k]!.id === id).length >= 3);
        if (
          !anchors.has(i) &&
          fill !== undefined &&
          distances[fill][c.id] < 0.009 &&
          Math.hypot(lab[c.id][1], lab[c.id][2]) < 0.1
        )
          grid[i] = fill;
      }
      if (score > bestScore) {
        bestScore = score;
        bestGrid = grid;
      }
    }
  return bestGrid;
}
