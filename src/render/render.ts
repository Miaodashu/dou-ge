import palette from "../assets/palette.json";
export const codes = Object.keys(palette),
  colors = Object.values(palette);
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
export function paint(
  c: HTMLCanvasElement,
  g: number[],
  w: number,
  h: number,
  grid: boolean,
  print = false,
) {
  const s = print ? 32 : Math.ceil(750 / Math.max(w, h)),
    o = print ? 44 : 0;
  const list = stats(g),
    cols = Math.max(3, Math.floor((w * s) / 145));
  c.width = print ? Math.max(w * s + 88, 500) : w * s;
  c.height = h * s + (print ? 170 + Math.ceil(list.length / cols) * 36 : 0);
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
      const color = colors[id];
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
    }
    if (grid || print) {
      ctx.strokeStyle = "#77777755";
      ctx.strokeRect(x + 0.5, y + 0.5, s, s);
    }
  });
  if (print) {
    ctx.fillStyle = "#273c38";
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
            String(i),
            horizontal ? i * s - 16 : -22,
            horizontal ? -20 : i * s - 16,
          );
      }
    ctx.textAlign = "left";
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(
      "MARD · " +
        w +
        " × " +
        h +
        "   " +
        list.length +
        " 色   " +
        g.filter((i) => i >= 0).length +
        " 颗    空格不放豆",
      0,
      h * s + 40,
    );
    list.forEach(([id, n], k) => {
      const x = (k % cols) * 145,
        y = h * s + 80 + Math.floor(k / cols) * 36;
      ctx.fillStyle = colors[id];
      ctx.fillRect(x, y - 12, 24, 24);
      ctx.strokeRect(x, y - 12, 24, 24);
      ctx.fillStyle = "#223833";
      ctx.fillText(codes[id] + " × " + n, x + 32, y);
    });
  }
}
export { drawFrame, type Frame } from "./frame.mjs";
export const full: import("./frame.mjs").Frame = { zoom: 1, x: 0.5, y: 0.5 };
