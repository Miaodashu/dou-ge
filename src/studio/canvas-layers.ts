import type { Structure } from "../algorithm/structure";
import { colors, codes, nearWhite } from "../render/render";
import type { box } from "./draw";

function prepareLayer(c: HTMLCanvasElement, width: number, height: number) {
  const resized = c.width !== width || c.height !== height;
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  const ctx = c.getContext("2d")!;
  if (!resized) ctx.clearRect(0, 0, width, height);
  return ctx;
}

export function paintBeads(
  c: HTMLCanvasElement,
  w: number,
  h: number,
  g: number[],
  labels: boolean,
  fills?: readonly string[],
) {
  const s = 24;
  const ctx = prepareLayer(c, w * s, h * s);
  ctx.textAlign = "center";
  ctx.font = "bold 10px sans-serif";
  g.forEach((id, i) => {
    if (id < 0) return;
    const x = (i % w) * s,
      y = Math.floor(i / w) * s;
    const color = fills?.[i] || colors[id];
    ctx.fillStyle = color;
    ctx.fillRect(x, y, s, s);
    if (nearWhite[id]) {
      ctx.strokeStyle = "#6f858c";
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 4, y + 4, s - 8, s - 8);
    }
    if (labels) {
      ctx.fillStyle =
        parseInt(color.slice(3, 5), 16) > 140 ? "#121b19" : "white";
      ctx.fillText(codes[id], x + 12, y + 15);
    }
  });
}

export function paintGrid(
  c: HTMLCanvasElement,
  w: number,
  h: number,
  lines: boolean,
  selection: ReturnType<typeof box> | undefined,
  risk: Structure | null,
) {
  const s = 16;
  const ctx = prepareLayer(c, w * s, h * s);
  if (lines) {
    ctx.strokeStyle = "#43545233";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= w; x++) {
      ctx.moveTo(x * s, 0);
      ctx.lineTo(x * s, c.height);
    }
    for (let y = 0; y <= h; y++) {
      ctx.moveTo(0, y * s);
      ctx.lineTo(c.width, y * s);
    }
    ctx.stroke();
    ctx.strokeStyle = "#43545266";
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let x = 0; x <= w; x += 5) {
      ctx.moveTo(x * s, 0);
      ctx.lineTo(x * s, c.height);
    }
    for (let y = 0; y <= h; y += 5) {
      ctx.moveTo(0, y * s);
      ctx.lineTo(c.width, y * s);
    }
    ctx.stroke();
    ctx.lineWidth = 1;
  }
  if (selection) {
    const { x, y, r, d } = selection;
    ctx.strokeStyle = "#00ac96";
    ctx.lineWidth = 2;
    ctx.strokeRect(x * s, y * s, (r - x + 1) * s, (d - y + 1) * s);
  }
  if (risk) {
    ctx.strokeStyle = "#fe3063";
    ctx.lineWidth = 2;
    for (const i of risk.parts.slice(1).flat())
      ctx.strokeRect((i % w) * s + 1, Math.floor(i / w) * s + 1, s - 2, s - 2);
    ctx.fillStyle = "#fdb336";
    for (const i of risk.weak)
      ctx.fillRect((i % w) * s + 5, Math.floor(i / w) * s + 5, 6, 6);
  }
}
