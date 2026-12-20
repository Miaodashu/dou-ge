import { structure } from "./structure";

export function pendantPrint(
  base: number[],
  candidate: number[],
  w: number,
  h: number,
  colors: readonly string[],
) {
  if (
    ![w, h].every((n) => Number.isInteger(n) && n >= 16 && n <= 36) ||
    ![base, candidate].every(
      (g) =>
        g.length === w * h &&
        g.every((n) => Number.isInteger(n) && n >= -1 && n < colors.length),
    )
  )
    throw Error("须使用 16–36 格的同尺寸挂件图纸");

  function panel(grid: number[], label: string) {
    const { parts, weak } = structure(grid, w);
    const detached = new Set(parts.slice(1).flat());
    const weakCells = new Set(weak);
    const cells = grid
      .map((id, i) => {
        const x = i % w,
          y = Math.floor(i / w);
        const color = /^#[\da-f]{6}$/i.test(colors[id] ?? "")
          ? colors[id]
          : "#fff";
        return (
          `<rect x="${x}" y="${y}" width="1" height="1" fill="${id < 0 ? "#fff" : color}" stroke="#aaa" stroke-width=".035"/>` +
          (id >= 0 && /^#fff(?:fff)?$/i.test(color)
            ? `<rect x="${x + 0.24}" y="${y + 0.24}" width=".52" height=".52" fill="none" stroke="#333" stroke-width=".07"/>`
            : "") +
          (detached.has(i)
            ? `<rect x="${x + 0.08}" y="${y + 0.08}" width=".84" height=".84" fill="none" stroke="#b00020" stroke-width=".13" stroke-dasharray=".23 .11"/>`
            : "") +
          (weakCells.has(i)
            ? `<circle cx="${x + 0.5}" cy="${y + 0.5}" r=".22" fill="#ffd740" stroke="#111" stroke-width=".09"/>`
            : "")
        );
      })
      .join("");
    const names = (indices: Iterable<number>) =>
      [...indices]
        .sort((a, b) => a - b)
        .map((i) => `R${Math.floor(i / w) + 1}C${(i % w) + 1}`)
        .join("、") || "无";
    return `<section><h2>${label}</h2><p>${parts.length} 块 · ${detached.size} 颗分离豆 · ${weak.length} 处细连接</p>
<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}网格" viewBox="0 0 ${w} ${h}">${cells}</svg>
<p>分离豆：${names(detached)}</p><p>细连接：${names(weak)}</p></section>`;
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>豆格 · 挂件试拼检查单</title>
<style>body{font:14px system-ui,sans-serif;margin:20px;color:#111}.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px}section{min-width:0;overflow-wrap:anywhere}svg{display:block;width:100%;max-height:105mm;print-color-adjust:exact}h1,h2,p{margin:0 0 7px}li{margin:.2em 0}@media print{body{margin:0}svg{break-inside:avoid}h2{break-after:avoid}}</style>
<h1>豆格 · 挂件试拼检查单</h1><p>${w} × ${h} 格 · 同取景、同网格 · 上左为第 1 行、第 1 列</p>
<p>白色豆格内有小方框，区别于留空。红色虚线框：最大连通块之外的豆子。带描边圆点：可能断开的细连接。坐标也列在图下，便于黑白打印。</p>
<p>打开 HTML 后用浏览器打印或另存为 PDF。仅用于位置核对，不是 1:1 模板；四邻接结构提示不能代替试拼或证明挂点强度。</p>
<div class="pair">${panel(base, "基线（精细像素化）")}${panel(candidate, "候选（小挂件）")}</div>
<h2>实物记录（打印后手填）</h2><ul><li>日期／豆粒规格：________________</li><li>分离豆是否按设计保留：________________</li><li>熨烫冷却后细连接与挂点是否完整：________________</li><li>调整坐标及复测结果：________________</li></ul></html>`;
}
