import palette291Entries from "../assets/palette-mard-291.json";
export const codes = palette291Entries.map((item) => item.code),
  colors = palette291Entries.map((item) => item.hex),
  colorNamesZh = palette291Entries.map((item) => item.nameZh),
  colorCalibrated = palette291Entries.map((item) => item.calibrated);
export const modes = [
  "中心取样",
  "区域平均",
  "区域主色",
  "动漫线稿",
  "对比增强",
  "细线追踪",
  "原图还原",
  "精细像素化",
  "像素画重绘",
];
export function stats(g: number[]) {
  const count = new Map<number, number>();
  g.forEach((i) => {
    if (i >= 0) count.set(i, (count.get(i) || 0) + 1);
  });
  return [...count].sort((a, b) => b[1] - a[1]);
}
const oklabLightness = (hex: string) => {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((a) => parseInt(a, 16) / 255)
    .map((c) =>
      c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4),
    );
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l),
    m_ = Math.cbrt(m),
    s_ = Math.cbrt(s);
  return 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
};
// Near-white beads (Oklab L > 0.955) nearly vanish on white paper and pale
// checkerboards. Drawings add an inner frame so they stay distinct from empty
// cells; the pure 成品 PNG path (grid=false, print=false) never touches them.
export const nearWhite = colors.map((color) => oklabLightness(color) > 0.955);

export type PaintSeam = {
  top?: number[];
  bottom?: number[];
  left?: number[];
  right?: number[];
};
export type PaintLayout = {
  fills?: readonly string[];
  // 0-based global column/row of the first cell on this sheet.
  offsetX?: number;
  offsetY?: number;
  // One-cell reference strips from the neighbouring boards (global grid ids).
  seam?: PaintSeam;
  // Board position map drawn in the page footer, current sheet highlighted.
  boardMap?: { rows: number; cols: number; current: number };
};

function boardMapMetrics(map: { rows: number; cols: number }) {
  const cell = Math.max(
    5,
    Math.min(12, Math.floor(60 / Math.max(map.rows, map.cols))),
  );
  const gap = 2;
  const mapW = map.cols * cell + (map.cols - 1) * gap;
  const mapH = map.rows * cell + (map.rows - 1) * gap;
  return { cell, gap, mapW, mapH };
}

function drawSeam(
  ctx: CanvasRenderingContext2D,
  seam: PaintSeam,
  w: number,
  h: number,
  s: number,
) {
  const strips = [
    {
      data: seam.top,
      x: 0,
      y: -s,
      cols: w,
      rows: 1,
      hint: "↑ 接上板",
      short: "↑",
    },
    {
      data: seam.bottom,
      x: 0,
      y: h * s,
      cols: w,
      rows: 1,
      hint: "↓ 接下板",
      short: "↓",
    },
    {
      data: seam.left,
      x: -s,
      y: 0,
      cols: 1,
      rows: h,
      hint: "← 接左板",
      short: "←",
    },
    {
      data: seam.right,
      x: w * s,
      y: 0,
      cols: 1,
      rows: h,
      hint: "→ 接右板",
      short: "→",
    },
  ];
  for (const strip of strips) {
    if (!strip.data) continue;
    ctx.save();
    ctx.globalAlpha = 0.35;
    for (let i = 0; i < strip.data.length; i++) {
      const id = strip.data[i];
      if (id < 0) continue;
      const cx = strip.x + (strip.cols === 1 ? 0 : i * s);
      const cy = strip.y + (strip.rows === 1 ? 0 : i * s);
      ctx.fillStyle = colors[id];
      ctx.fillRect(cx, cy, s, s);
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#273c38aa";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(
      strip.x + 0.5,
      strip.y + 0.5,
      strip.cols * s,
      strip.rows * s,
    );
    ctx.setLineDash([]);
    const hx = strip.x + (strip.cols * s) / 2;
    const hy = strip.y + (strip.rows * s) / 2;
    ctx.font = "bold 10px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (strip.cols === 1 && strip.rows >= 2) {
      // Vertical strip: rotate the capsule so its thickness only occupies the
      // strip itself and never bleeds into the main bead grid.
      ctx.translate(hx, hy);
      ctx.rotate(-Math.PI / 2);
      const tw = ctx.measureText(strip.hint).width;
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      ctx.fillRect(-tw / 2 - 4, -8, tw + 8, 16);
      ctx.fillStyle = "#273c38";
      ctx.fillText(strip.hint, 0, 0);
    } else if (strip.cols === 1) {
      // 1×1 corner strip has no room for a phrase; use a short arrow.
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      ctx.fillRect(hx - 8, hy - 8, 16, 16);
      ctx.fillStyle = "#273c38";
      ctx.fillText(strip.short, hx, hy);
    } else {
      const tw = ctx.measureText(strip.hint).width;
      const bw = Math.min(tw + 8, strip.cols * s - 4);
      ctx.fillStyle = "rgba(255,255,255,0.88)";
      ctx.fillRect(hx - bw / 2, hy - 8, bw, 16);
      ctx.fillStyle = "#273c38";
      ctx.fillText(strip.hint, hx, hy);
    }
    ctx.restore();
  }
}

function drawBoardMap(
  ctx: CanvasRenderingContext2D,
  map: { rows: number; cols: number; current: number },
  x0: number,
  y0: number,
  cell: number,
  gap: number,
  mapH: number,
) {
  ctx.save();
  ctx.font = "bold 11px sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#273c38";
  ctx.fillText("板位", x0 - 34, y0 + mapH / 2);
  for (let r = 0; r < map.rows; r++) {
    for (let c = 0; c < map.cols; c++) {
      const idx = r * map.cols + c;
      const x = x0 + c * (cell + gap);
      const y = y0 + r * (cell + gap);
      ctx.fillStyle = idx === map.current ? "#273c38" : "#d9e3e1";
      ctx.fillRect(x, y, cell, cell);
      ctx.strokeStyle = "#273c38";
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, cell - 1, cell - 1);
    }
  }
  ctx.restore();
}

export function paint(
  c: HTMLCanvasElement,
  g: number[],
  w: number,
  h: number,
  grid: boolean,
  print = false,
  layout?: PaintLayout,
) {
  const s = print ? 32 : Math.ceil(750 / Math.max(w, h));
  const hasSeam = print && !!layout?.seam;
  const o = print ? (hasSeam ? 44 + s : 44) : 0;
  const bottomPad = print && layout?.seam?.bottom ? s : 0;
  const list = stats(g),
    cols = Math.max(3, Math.floor((w * s) / 145));
  const summaryText =
    "MARD · " +
    w +
    " × " +
    h +
    "   " +
    list.length +
    " 色   " +
    g.filter((i) => i >= 0).length +
    " 颗    空格不放豆";
  const mapInfo = layout?.boardMap ? boardMapMetrics(layout.boardMap) : null;
  // Measure the summary before sizing so a narrow sheet can widen to fit the
  // footer board map without clipping or overlapping the summary text.
  c.width = print ? Math.max(w * s + o * 2, 500) : w * s;
  c.height = 1;
  const measure = c.getContext("2d")!;
  measure.font = "bold 18px sans-serif";
  const summaryWidth = Math.ceil(measure.measureText(summaryText).width);
  const mapW = mapInfo?.mapW ?? 0;
  const mapH = mapInfo?.mapH ?? 0;
  c.width = print
    ? Math.max(
        o * 2 +
          Math.max(
            w * s,
            layout?.boardMap ? Math.max(430, summaryWidth + 52) + mapW : 0,
          ),
        500,
      )
    : w * s;
  c.height =
    h * s +
    (print
      ? o +
        bottomPad +
        (layout?.boardMap ? Math.max(126, 90 + mapH) : 126) +
        Math.ceil(list.length / cols) * 36
      : 0);
  const ctx = c.getContext("2d")!;
  if (print) {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, c.width, c.height);
  }
  ctx.translate(o, o);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold 13px sans-serif";
  g.forEach((id, k) => {
    const x = (k % w) * s,
      y = Math.floor(k / w) * s;
    if (id >= 0) {
      const color = layout?.fills?.[k] || colors[id];
      ctx.fillStyle = color;
      ctx.fillRect(x, y, s, s);
      if (print) {
        const [r, b, t] = color
          .slice(1)
          .match(/../g)!
          .map((a) => parseInt(a, 16));
        ctx.fillStyle =
          r * 0.3 + b * 0.59 + t * 0.11 > 145 ? "#151515" : "white";
        ctx.fillText(codes[id], x + 16, y + 16);
      }
      if ((grid || print) && (layout?.fills ? oklabLightness(color) > 0.955 : nearWhite[id])) {
        const inset = Math.max(1.5, s * 0.14);
        ctx.save();
        ctx.strokeStyle = "#6f858c";
        ctx.lineWidth = Math.max(1, s * 0.055);
        ctx.strokeRect(x + inset, y + inset, s - inset * 2, s - inset * 2);
        ctx.restore();
      }
    }
    if (grid || print) {
      ctx.strokeStyle = "#77777755";
      ctx.strokeRect(x + 0.5, y + 0.5, s, s);
    }
  });
  if (print) {
    if (layout?.seam) drawSeam(ctx, layout.seam, w, h, s);
    ctx.fillStyle = "#273c38";
    const ox = layout?.offsetX ?? 0,
      oy = layout?.offsetY ?? 0;
    for (const horizontal of [true, false])
      for (let i = 0; i <= (horizontal ? w : h); i++) {
        if (i % 5 === 0)
          ctx.fillRect(
            horizontal ? i * s : 0,
            horizontal ? 0 : i * s,
            horizontal ? 2 : w * s,
            horizontal ? h * s : 2,
          );
        if (i > 0)
          ctx.fillText(
            String((horizontal ? ox : oy) + i),
            horizontal ? i * s - 16 : hasSeam ? -s - 14 : -22,
            horizontal ? (hasSeam ? -s - 14 : -20) : i * s - 16,
          );
      }
    ctx.textAlign = "left";
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(summaryText, 0, h * s + bottomPad + 40);
    const legendStartY =
      h * s +
      bottomPad +
      (layout?.boardMap ? Math.max(80, 44 + mapH) : 80);
    list.forEach(([id, n], k) => {
      const x = (k % cols) * 145,
        y = legendStartY + Math.floor(k / cols) * 36;
      ctx.fillStyle = colors[id];
      ctx.fillRect(x, y - 12, 24, 24);
      ctx.strokeRect(x, y - 12, 24, 24);
      ctx.fillStyle = "#223833";
      ctx.fillText(codes[id] + " × " + n, x + 32, y);
    });
    if (layout?.boardMap && mapInfo) {
      const x0 = Math.max(w * s - mapW, summaryWidth + 52);
      const y0 = h * s + bottomPad + 24;
      drawBoardMap(
        ctx,
        layout.boardMap,
        x0,
        y0,
        mapInfo.cell,
        mapInfo.gap,
        mapInfo.mapH,
      );
    }
  }
}
export { drawFrame, type Frame } from "./frame.mjs";
export const full: import("./frame.mjs").Frame = { zoom: 1, x: 0.5, y: 0.5 };
