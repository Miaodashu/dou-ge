import { frontColors, type Chart } from "./chart";

export type Painter = {
  rect(x: number, y: number, w: number, h: number, color: string): void;
  // Text positions are optical centres vertically. Fit the entire text, including the code.
  text(
    value: string,
    x: number,
    y: number,
    size: number,
    color: string,
    maxWidth: number,
    align?: "left" | "center" | "right",
    bold?: boolean,
  ): void;
};

const teal = "#206660",
  ink = "#162f33",
  muted = "#455e60",
  red = "#bc380d";
const num = (n: number) => String(n).padStart(2, "0");
const rowsFor = (n: number) => Math.max(8, Math.ceil(n / 3));
const pngPitch = (n: number) => Math.max(11, Math.min(20.6, 165 / rowsFor(n)));
export const pngHeight = (c: Chart) => {
  const n = c.pages[0].area.legend.length;
  return 8486 + Math.max(0, Math.ceil((rowsFor(n) * pngPitch(n) - 165) * 10));
};

type Area = Chart["pages"][number]["area"];
function drawGrid(p: Painter, c: Chart, a: Area) {
  const cell = Math.min(532 / a.width, 462 / a.height, 46);
  const w = a.width * cell,
    h = a.height * cell;
  const left = 300 - w / 2,
    top = 327 - h / 2;
  const line = Math.min(0.32, cell * 0.043);
  for (let row = 0; row < a.height; row++) {
    for (let col = 0; col < a.width; col++) {
      const index = (a.y + row) * c.w + a.x + col;
      const id = c.grid[index];
      if (id === -1) continue;
      const color = c.colors[id];
      const fill = c.fills?.[index] ?? color;
      const x = left + col * cell,
        y = top + row * cell;
      p.rect(x, y, cell, cell, fill.hex);
      if (c.fallback?.[index])
        p.rect(
          x + cell * 0.81,
          y + cell * 0.06,
          cell * 0.13,
          cell * 0.13,
          fill.ink,
        );
      if (c.inferred?.[index])
        p.rect(
          x + cell * 0.06,
          y + cell * 0.06,
          cell * 0.13,
          cell * 0.13,
          fill.ink,
        );
      p.text(
        color.code,
        x + cell / 2,
        y + cell / 2,
        cell * 0.46,
        fill.ink,
        cell * 0.86,
        "center",
        true,
      );
    }
  }
  for (const vertical of [true, false]) {
    const start = vertical ? a.x : a.y;
    const length = vertical ? a.width : a.height;
    for (let i = 0; i <= length; i++) {
      const pos = (vertical ? left : top) + i * cell;
      const major = !i || i === length || (start + i) % 5 === 0;
      const t = major ? line * 2.6 : line;
      const stroke = major ? "#28464d" : "#879b9d";
      if (vertical) p.rect(pos - t / 2, top, t, h, stroke);
      else p.rect(left, pos - t / 2, w, t, stroke);
      if (i === length) continue;
      const n = start + i + 1,
        bold = n % 5 === 0;
      const size = Math.min(7.5, 0.65 * cell);
      const mid = pos + cell / 2;
      for (const edge of vertical
        ? [top - 7.5, top + h + 8]
        : [left - 11, left + w + 11])
        p.text(
          String(n),
          vertical ? mid : edge,
          vertical ? edge : mid,
          size,
          bold ? red : muted,
          vertical ? cell * 0.88 : 17,
          "center",
          bold,
        );
    }
  }
}

// Logical sheet width 600. Both backends scale the same coordinates uniformly.
export function drawPage(p: Painter, c: Chart, pageIndex: number, png = false) {
  const { area: a, start, end } = c.pages[pageIndex];
  const section = a.index > 0;
  const col = (a.index - 1) % c.cols,
    row = Math.floor((a.index - 1) / c.cols);
  const scope = section ? "分区 " + a.index : "总图";
  const location =
    c.cols === 2 && c.rows === 2
      ? (col ? "右" : "左") + (row ? "下" : "上") + "区"
      : "第 " + (row + 1) + " 排第 " + (col + 1) + " 区";
  const title = c.title + (section ? "  /  " + location : "");
  const range = section
    ? `第 ${a.x + 1}–${a.x + a.width} 列    /    第 ${a.y + 1}–${a.y + a.height} 行       坐标与总图一致，分区之间没有重复格。`
    : `${c.w} 列 × ${c.h} 行    /    每格一颗，空格留空。左上角为第 1 行、第 1 列。`;
  p.rect(32, 25, 5, 31, teal);
  p.text(c.label, 45, 29, 9, teal, 354);
  if (title.length <= 35) p.text(title, 45, 48, 19, ink, 354);
  else {
    const mid = Math.ceil(title.length / 2);
    p.text(title.slice(0, mid), 45, 40, 10, ink, 354);
    p.text(title.slice(mid), 45, 52, 10, ink, 354);
  }
  p.text(scope + (start ? " · 用量续表" : ""), 568, 31, 10, teal, 102, "right");
  p.text(
    a.total.toLocaleString("en-US") + " 颗    ·    " + a.legend.length + " 色",
    568,
    49,
    11,
    ink,
    104,
    "right",
  );
  p.text(range, 32, 71, 9, muted, 536);
  if (section) {
    const dx = 39 / c.cols,
      dy = 28 / c.rows;
    for (let i = 0; i < c.cols * c.rows; i++)
      p.rect(
        418 + (i % c.cols) * dx,
        26 + Math.floor(i / c.cols) * dy,
        dx - 1.2,
        dy - 1.2,
        i === a.index - 1 ? teal : "#dde7e4",
      );
  }

  if (!start) drawGrid(p, c, a);
  const entries = png ? a.legend : a.legend.slice(start, end);
  const rows = rowsFor(entries.length);
  const y = start ? 93 : 582;
  const pitch = png ? pngPitch(entries.length) : 20.6;
  const size = Math.min(9.5, pitch * 0.65);
  const firstExtra = c.pages.findIndex(
    (page) => page.area === a && page.start === frontColors,
  );
  const more =
    !png && !start && firstExtra >= 0
      ? "    /    续表见第 " + (firstExtra + 1) + " 页"
      : "";
  p.rect(32, y, 536, 0.7, teal);
  p.text(
    (section ? "本区" : "全图") + "用量" + (start ? " · 续表" : ""),
    32,
    y + 13,
    11,
    teal,
    150,
  );
  p.text(
    "每 5 格一条粗线    /    数量单位为颗" + more,
    568,
    y + 13,
    8,
    muted,
    380,
    "right",
  );
  if (!entries.length)
    p.text("本区为空，无需取豆。", 32, y + 37, 10, muted, 400);
  entries.forEach((item, i) => {
    const x = 32 + Math.floor(i / rows) * 183;
    const top = y + 26 + (i % rows) * pitch,
      mid = top + (pitch - 1.4) / 2;
    p.rect(x, top, 170, pitch - 1.4, (i % rows) % 2 ? "#fafbf9" : "#f1f6f4");
    p.rect(x + 4, mid - pitch * 0.32, 17, pitch * 0.64, item.hex);
    if (item.sample)
      p.rect(x + 4, mid - pitch * 0.32, 8.5, pitch * 0.64, item.sample);
    p.text(item.code, x + 27, mid, size, ink, 32, "left", true);
    p.text(item.name, x + 63, mid, size * 0.92, muted, 62);
    p.text(String(item.count), x + 162, mid, size, ink, 33, "right", true);
  });
  const bottom = png ? pngHeight(c) / 10 - 66 : 782.6;
  p.rect(32, bottom, 536, 0.45, "#90a6a5");
  p.text(c.note, 32, bottom + 14, 8.5, muted, 536);
  p.text(
    "请按色号取豆，打印尺寸不对应实物比例。",
    32,
    bottom + 31,
    8.5,
    muted,
    445,
  );
  p.text(
    num(pageIndex + 1) + "    /    " + num(c.pages.length),
    568,
    bottom + 31,
    8.5,
    teal,
    76,
    "right",
    true,
  );
}
