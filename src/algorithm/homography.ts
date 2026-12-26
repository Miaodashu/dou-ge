export type Point2D = { x: number; y: number };

export type QuadCorners = readonly [Point2D, Point2D, Point2D, Point2D];

// Row-major 3x3 with h33 fixed at 1: [h11, h12, h13, h21, h22, h23, h31, h32, 1].
export type HomographyMatrix = Float64Array;

export const DEFAULT_CELL_PX = 24;

// Screen coordinates in TL, TR, BR, BL order, initially inset from the frame.
export function defaultQuadCorners(
  width: number,
  height: number,
  inset = 0.04,
): [Point2D, Point2D, Point2D, Point2D] {
  const ix = width * inset,
    iy = height * inset;
  return [
    { x: ix, y: iy },
    { x: width - ix, y: iy },
    { x: width - ix, y: height - iy },
    { x: ix, y: height - iy },
  ];
}

function denominator(H: HomographyMatrix, u: number, v: number) {
  const den = H[6] * u + H[7] * v + H[8];
  if (!Number.isFinite(den) || Math.abs(den) < 1e-12) throw Error("投影无效");
  return den;
}

export function projectPoint(
  H: HomographyMatrix,
  u: number,
  v: number,
): Point2D {
  const den = denominator(H, u, v);
  const x = (H[0] * u + H[1] * v + H[2]) / den;
  const y = (H[3] * u + H[4] * v + H[5]) / den;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error("投影无效");
  return { x, y };
}

export function inverseProjectPoint(
  H: HomographyMatrix,
  x: number,
  y: number,
): Point2D {
  // Solve the two projected equations directly for u and v.
  const a = H[0] - x * H[6],
    b = H[1] - x * H[7],
    c = x * H[8] - H[2];
  const d = H[3] - y * H[6],
    e = H[4] - y * H[7],
    f = y * H[8] - H[5];
  const det = a * e - b * d;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw Error("投影无效");
  const u = (c * e - b * f) / det;
  const v = (a * f - c * d) / det;
  denominator(H, u, v);
  return { x: u, y: v };
}

type GridOptions = {
  stepX?: number;
  stepY?: number;
  skipEvery?: number;
  bounds?: { u0: number; u1: number; v0: number; v1: number };
};

export function projectGridLines(
  H: HomographyMatrix,
  cols: number,
  rows: number,
  { stepX = 1, stepY = 1, skipEvery, bounds }: GridOptions = {},
): [Point2D, Point2D][] {
  if (!(stepX > 0 && stepY > 0)) throw Error("投影无效");
  const { u0, u1, v0, v1 } = bounds ?? { u0: 0, u1: cols, v0: 0, v1: rows };
  const spanU = Math.max(0.01, u1 - u0);
  const spanV = Math.max(0.01, v1 - v0);
  const lines: [Point2D, Point2D][] = [];
  for (let i = 0; i <= cols; i += stepX) {
    if (skipEvery && i % skipEvery === 0) continue;
    const u = u0 + (spanU * i) / cols;
    lines.push([projectPoint(H, u, v0), projectPoint(H, u, v1)]);
  }
  for (let j = 0; j <= rows; j += stepY) {
    if (skipEvery && j % skipEvery === 0) continue;
    const v = v0 + (spanV * j) / rows;
    lines.push([projectPoint(H, u0, v), projectPoint(H, u1, v)]);
  }
  return lines;
}

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function quadArea(corners: QuadCorners): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i],
      b = corners[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

// Reject self-intersecting or nearly collinear quads before they poison the
// 8x8 solve. Corners are expected in TL, TR, BR, BL order.
export function isConvexClockwiseQuad(corners: QuadCorners): boolean {
  for (const p of corners) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  }
  if (quadArea(corners) <= 64) return false;
  // Screen space is y-down, so a clockwise traversal gives positive cross
  // products everywhere. A single negative sign means a reflex corner.
  for (let i = 0; i < 4; i++) {
    const sign = cross(corners[i], corners[(i + 1) % 4], corners[(i + 2) % 4]);
    if (sign <= 0) return false;
  }
  return true;
}

// Solve the 8 unknowns of the plane-to-plane homography mapping
// (u, v) in [0, w] x [0, h] onto the quad in source-image pixels.
export function computeHomography(
  w: number,
  h: number,
  corners: QuadCorners,
): HomographyMatrix {
  const dstU = [0, w, w, 0];
  const dstV = [0, 0, h, h];
  // Unknowns ordered [h11, h12, h13, h21, h22, h23, h31, h32].
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstU[i],
      v = dstV[i],
      x = corners[i].x,
      y = corners[i].y;
    a.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
    b.push(x);
    a.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
    b.push(y);
  }
  const h8 = solve8(a, b);
  return Float64Array.from([...h8, 1]);
}

// Gaussian elimination with partial pivoting on an 8x8 system.
function solve8(a: number[][], b: number[]): number[] {
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) {
      throw new Error("四角退化，无法计算透视变换");
    }
    if (pivot !== col) {
      [a[pivot], a[col]] = [a[col], a[pivot]];
      [b[pivot], b[col]] = [b[col], b[pivot]];
    }
    const diag = a[col][col];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / diag;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Array<number>(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x;
}

export type WarpResult = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
};

// Bilinear inverse-map the quad onto a (w * cellPx) x (h * cellPx) buffer.
export function warpBoardImage(
  srcRgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  w: number,
  h: number,
  H: HomographyMatrix,
  cellPx = DEFAULT_CELL_PX,
): WarpResult {
  // A one-pixel warp also serves arbitrary-size image probes and reference crops.
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw Error("透视尺寸必须是正整数");
  const outW = w * cellPx,
    outH = h * cellPx;
  const out = new Uint8ClampedArray(outW * outH * 4);
  const [h11, h12, h13, h21, h22, h23, h31, h32, h33] = H;
  for (let py = 0; py < outH; py++) {
    // Map the pixel centre back into the target plane.
    const v = (py + 0.5) / cellPx;
    for (let px = 0; px < outW; px++) {
      const u = (px + 0.5) / cellPx;
      const denom = h31 * u + h32 * v + h33;
      if (denom === 0) continue;
      const sx = (h11 * u + h12 * v + h13) / denom - 0.5;
      const sy = (h21 * u + h22 * v + h23) / denom - 0.5;
      const o = (py * outW + px) * 4;
      if (sx < 0 || sy < 0 || sx > srcWidth - 1 || sy > srcHeight - 1) {
        continue;
      }
      const x0 = Math.floor(sx),
        y0 = Math.floor(sy);
      const fx = sx - x0,
        fy = sy - y0;
      const i00 = (y0 * srcWidth + x0) * 4;
      // Exact edge samples are valid even without a neighbour beyond the frame.
      const x1 = Math.min(x0 + 1, srcWidth - 1);
      const y1 = Math.min(y0 + 1, srcHeight - 1);
      const i10 = (y0 * srcWidth + x1) * 4;
      const i01 = (y1 * srcWidth + x0) * 4;
      const i11 = (y1 * srcWidth + x1) * 4;
      const w00 = (1 - fx) * (1 - fy),
        w10 = fx * (1 - fy),
        w01 = (1 - fx) * fy,
        w11 = fx * fy;
      for (let c = 0; c < 4; c++) {
        out[o + c] =
          srcRgba[i00 + c] * w00 +
          srcRgba[i10 + c] * w10 +
          srcRgba[i01 + c] * w01 +
          srcRgba[i11 + c] * w11;
      }
    }
  }
  return { rgba: out, width: outW, height: outH };
}
