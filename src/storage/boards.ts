// Pure helpers for board splitting and stock arithmetic.
// No side effects, no I/O, no other imports.

function positive(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(name + " 必须是正整数");
  return value;
}

function empty(value: unknown): boolean {
  return typeof value !== "number" || !Number.isFinite(value) || value < 0;
}

// Row-major split of a w*h image into boards of bw*bh cells. Every board holds
// full-image row-major 0-based cell indices; edge boards are clipped, so each
// cell appears exactly once and no cell is repeated.
export function boards(
  w: number,
  h: number,
  bw: number,
  bh: number,
): number[][] {
  positive("w", w);
  positive("h", h);
  positive("bw", bw);
  positive("bh", bh);
  const out: number[][] = [];
  for (let by = 0; by < h; by += bh) {
    const yEnd = Math.min(by + bh, h);
    for (let bx = 0; bx < w; bx += bw) {
      const xEnd = Math.min(bx + bw, w);
      const cells: number[] = [];
      for (let y = by; y < yEnd; y++)
        for (let x = bx; x < xEnd; x++) cells.push(y * w + x);
      out.push(cells);
    }
  }
  return out;
}

// Keep only the completed cells that stayed the same non-empty colour, so an
// edit resets just the changed cells instead of the whole board.
export function retain(
  done: number[],
  before: number[],
  after: number[],
): number[] {
  return done.filter((i) => {
    if (!Number.isSafeInteger(i) || i < 0) return false;
    const a = before[i],
      b = after[i];
    return !empty(a) && !empty(b) && a === b;
  });
}

// Apply a batch of integer deltas to stock without touching either input.
// Missing keys count as 0; results must stay non-negative safe integers.
export function adjust(
  stock: Record<string, number>,
  delta: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...stock };
  for (const key of Object.keys(delta)) {
    const step = delta[key];
    if (!Number.isSafeInteger(step))
      throw new RangeError("增量必须是整数: " + key);
    const base = Object.prototype.hasOwnProperty.call(stock, key)
      ? stock[key]
      : 0;
    if (!Number.isSafeInteger(base))
      throw new RangeError("库存必须是整数: " + key);
    const next = base + step;
    if (!Number.isSafeInteger(next) || next < 0)
      throw new RangeError("库存结果无效: " + key);
    out[key] = next;
  }
  return out;
}
