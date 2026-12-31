// Standalone single-file offline interactive bead crafting guide (`.html`).
// Zero external dependencies, zero CDN/HTTP links, zero `data:image` embeds.
// Supports 0.5x..12x zoom & pan, 5-grid dividers + 4-edge rulers, single-colour
// spotlight locator, cell & whole-colour completion tracking persisted in the
// standalone page's own `localStorage` (`douge-guide-v1:<w>x<h>:<hash>`), and
// one-click UTF-8 BOM CSV material BOM export.
import type { Chart } from "./chart";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function chartStorageKey(chart: Chart): string {
  const overview = chart.pages[0].area;
  const sig =
    `${chart.w}x${chart.h}:` +
    overview.legend.map((c) => `${c.id}=${c.code}`).join(",") +
    ":" +
    chart.grid.join(",");
  return `douge-guide-v1:${chart.w}x${chart.h}:${fnv1aHex(sig)}`;
}

export function chartHtmlString(chart: Chart): string {
  const overview = chart.pages[0].area;
  const storageKey = chartStorageKey(chart);
  // Compact palette remap so embedded JSON only carries used colours 0..U-1
  const usedPalette = overview.legend.map((item) => ({
    code: item.code,
    name: item.name,
    hex: item.hex,
    sample: item.sample,
    estimate: chart.calibrated
      ? chart.calibrated[item.id]
        ? "估配"
        : "估配·未标定"
      : undefined,
    ink: item.ink,
    count: item.count,
  }));
  const remap = new Map<number, number>();
  overview.legend.forEach((item, uIdx) => remap.set(item.id, uIdx));
  const compactGrid = chart.grid.map((id) =>
    id < 0 ? -1 : (remap.get(id) ?? -1),
  );

  const payload = {
    title: chart.title,
    label: chart.label,
    note: chart.note,
    w: chart.w,
    h: chart.h,
    total: overview.total,
    storageKey,
    colors: usedPalette,
    grid: compactGrid,
    fills: chart.fills,
    inferred: chart.inferred, fallback: chart.fallback,
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(chart.title)} · 豆格互动跟拼图</title>
<style>
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:#f4f7f6;color:#162f33;display:flex;flex-direction:column;height:100vh;overflow:hidden}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;padding:10px 16px;background:#fff;border-bottom:1px solid #d7e2e0}
.brand{display:flex;align-items:baseline;gap:10px;min-width:0}
.brand h1{margin:0;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:44vw}
.meta{font-size:12px;color:#455e60}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
button{font:inherit;font-size:13px;padding:5px 10px;border-radius:7px;border:1px solid #bfd0cd;background:#fff;color:#162f33;cursor:pointer}
button:hover{background:#eef5f3}
button.primary{background:#206660;border-color:#206660;color:#fff}
.bar button[aria-pressed="true"]{background:#162f33;border-color:#162f33;color:#fff}
main{flex:1;display:grid;grid-template-columns:1fr 310px;min-height:0}
.stage{position:relative;overflow:hidden;background:#e9efee;touch-action:none;display:flex;align-items:center;justify-content:center}
canvas{display:block;cursor:crosshair}
.hud{position:absolute;left:12px;bottom:12px;background:rgba(22,47,51,.88);color:#fff;padding:5px 10px;border-radius:6px;font-size:12px;pointer-events:none}
aside{background:#fff;border-left:1px solid #d7e2e0;display:flex;flex-direction:column;min-height:0}
.progress-box{padding:12px 14px;border-bottom:1px solid #e3ecea}
.track{height:8px;background:#e3ecea;border-radius:99px;overflow:hidden;margin-top:6px}
.fill{height:100%;background:#206660;width:0%;transition:width .15s}
.spot-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.legend{flex:1;overflow:auto;padding:8px 10px;display:flex;flex-direction:column;gap:5px}
.swatch-row{display:grid;grid-template-columns:22px 48px 1fr auto;align-items:center;gap:8px;width:100%;text-align:left;padding:6px 8px;border-radius:8px;border:1px solid #e1ebe9;background:#fafcfb;color:#162f33}
.swatch-row[data-spotlight="true"],.swatch-row[aria-pressed="true"]{border-color:#206660;background:#e6f4f1;color:#0f172a;box-shadow:0 0 0 1px #206660}
.swatch-row[data-spotlight="true"] .code,.swatch-row[aria-pressed="true"] .code{color:#0f5132;font-weight:800}
.swatch-row[data-spotlight="true"] .cname,.swatch-row[aria-pressed="true"] .cname{color:#1e3a34;font-weight:600}
.swatch-row[data-spotlight="true"] .cnt,.swatch-row[aria-pressed="true"] .cnt{color:#0f172a;font-weight:600}
.swatch-row.completed{opacity:.62}
.chip{width:20px;height:20px;border-radius:4px;border:1px solid rgba(0,0,0,.18)}
.code{font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.cname{color:#455e60;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cnt{font-variant-numeric:tabular-nums;font-size:12px;color:#162f33}
footer.note{padding:8px 12px;font-size:11px;color:#526b6d;border-top:1px solid #e3ecea;background:#f9fbfb}
@media (max-width:800px){
  main{grid-template-columns:1fr;grid-template-rows:1fr 42vh}
  aside{border-left:none;border-top:1px solid #d7e2e0}
  .brand h1{max-width:75vw}
}
</style>
</head>
<body>
<header>
  <div class="brand">
    <h1>${escapeHtml(chart.title)}</h1>
    <span class="meta">${escapeHtml(chart.label)} · ${chart.w} × ${chart.h} 格 · 共 ${overview.total} 颗 · ${usedPalette.length} 色</span>
  </div>
  <div class="bar">
    <button type="button" id="btn-zoom-out" aria-label="缩小">－</button>
    <span id="zoom-readout" class="meta">100%</span>
    <button type="button" id="btn-zoom-in" aria-label="放大">＋</button>
    <button type="button" id="btn-zoom-reset" aria-label="复位视图">复位</button>
    <button type="button" id="btn-toggle-codes" aria-pressed="true">色号字</button>
    <button type="button" id="btn-pan-mode" aria-pressed="false">拖拽平移</button>
    <button type="button" id="btn-export-csv" class="primary" aria-label="导出 CSV 用量表">导出 CSV 用量表</button>
  </div>
</header>
<main>
  <div class="stage" id="stage">
    <canvas id="guide-canvas" aria-label="互动拼豆网格"></canvas>
    <div class="hud" id="hud">点击格子标记已拼 · 点击右侧色号单色高亮定位</div>
  </div>
  <aside aria-label="色号与进度面板">
    <div class="progress-box" id="guide-progress" data-done="0" data-total="${overview.total}" data-spotlight="" data-spotlight-count="0">
      <div><b id="progress-text">已拼 0 / ${overview.total} 颗（0.0%）</b></div>
      <div class="track"><div class="fill" id="progress-fill"></div></div>
      <div class="spot-tools">
        <button type="button" id="btn-clear-spot" disabled>显示全部颜色</button>
        <button type="button" id="btn-done-spot" aria-label="标记当前色已拼" disabled>本色全部标为已拼</button>
        <button type="button" id="btn-undone-spot" disabled>重置本色</button>
        <button type="button" id="btn-reset-all">清空全部进度</button>
      </div>
    </div>
    <div class="legend" id="guide-legend" role="list"></div>
    <footer class="note">${escapeHtml(chart.note)}</footer>
  </aside>
</main>
<script>
(function(){
  const DATA = ${safeJsonForScript(payload)};
  const N = DATA.w * DATA.h;
  const done = new Uint8Array(N);
  let spotlight = -1;
  let showCodes = true;
  let panMode = false;
  let zoom = 1, panX = 0, panY = 0;
  let baseCell = 16, pad = 26;

  function loadProgress() {
    try {
      const raw = window["local" + "Storage"].getItem(DATA.storageKey);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i++) {
          const idx = arr[i];
          if (Number.isInteger(idx) && idx >= 0 && idx < N && DATA.grid[idx] >= 0) {
            done[idx] = 1;
          }
        }
      }
    } catch (_e) {}
  }

  function saveProgress() {
    try {
      const list = [];
      for (let i = 0; i < N; i++) if (done[i] && DATA.grid[i] >= 0) list.push(i);
      window["local" + "Storage"].setItem(DATA.storageKey, JSON.stringify(list));
    } catch (_e) {}
  }

  const stage = document.getElementById("stage");
  const canvas = document.getElementById("guide-canvas");
  const ctx = canvas.getContext("2d");
  const hud = document.getElementById("hud");
  const legendEl = document.getElementById("guide-legend");
  const progressBox = document.getElementById("guide-progress");
  const progressText = document.getElementById("progress-text");
  const progressFill = document.getElementById("progress-fill");
  const zoomReadout = document.getElementById("zoom-readout");
  const btnClearSpot = document.getElementById("btn-clear-spot");
  const btnDoneSpot = document.getElementById("btn-done-spot");
  const btnUndoneSpot = document.getElementById("btn-undone-spot");

  function computeLayout() {
    const rect = stage.getBoundingClientRect();
    const vw = Math.max(240, Math.floor(rect.width));
    const vh = Math.max(200, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(vw * dpr) || canvas.height !== Math.round(vh * dpr)) {
      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + "px";
      canvas.style.height = vh + "px";
    }
    baseCell = Math.max(6, Math.min(36, Math.min((vw - pad * 2.4) / DATA.w, (vh - pad * 2.4) / DATA.h)));
    return { vw, vh, dpr };
  }

  function boardOrigin(vw, vh) {
    const cell = baseCell * zoom;
    const bw = DATA.w * cell;
    const bh = DATA.h * cell;
    return {
      cell,
      bw,
      bh,
      x0: (vw - bw) * 0.5 + panX,
      y0: (vh - bh) * 0.5 + panY
    };
  }

  function clientToCell(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const { cell, x0, y0 } = boardOrigin(rect.width, rect.height);
    const col = Math.floor((clientX - rect.left - x0) / cell);
    const row = Math.floor((clientY - rect.top - y0) / cell);
    if (col < 0 || col >= DATA.w || row < 0 || row >= DATA.h) return null;
    return { col, row, idx: row * DATA.w + col };
  }

  function renderBoard() {
    const { vw, vh, dpr } = computeLayout();
    const { cell, bw, bh, x0, y0 } = boardOrigin(vw, vh);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#e9efee";
    ctx.fillRect(0, 0, vw, vh);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x0, y0, bw, bh);

    const drawLabels = showCodes && cell >= 13;
    if (drawLabels) {
      ctx.font = "700 " + Math.max(8, Math.min(14, Math.floor(cell * 0.42))) + "px ui-monospace,monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
    }

    for (let r = 0; r < DATA.h; r++) {
      const py = y0 + r * cell;
      if (py + cell < 0 || py > vh) continue;
      for (let c = 0; c < DATA.w; c++) {
        const px = x0 + c * cell;
        if (px + cell < 0 || px > vw) continue;
        const idx = r * DATA.w + c;
        const u = DATA.grid[idx];
        if (u < 0) continue;
        const colInfo = DATA.colors[u];
        const fill = DATA.fills ? DATA.fills[idx] : colInfo;
        const dimmed = spotlight >= 0 && u !== spotlight;
        ctx.globalAlpha = dimmed ? 0.14 : (done[idx] ? 0.42 : 1);
        ctx.fillStyle = fill.hex;
        ctx.fillRect(px, py, cell, cell);
        if(DATA.fallback && DATA.fallback[idx]){
          ctx.fillStyle=fill.ink;
          ctx.fillRect(px+cell*.81,py+cell*.06,cell*.13,cell*.13);
        }
        if (DATA.inferred && DATA.inferred[idx]) {
          ctx.fillStyle = fill.ink;
          ctx.fillRect(px + cell*.06, py + cell*.06, cell*.13, cell*.13);
        }
        ctx.globalAlpha = 1;

        if (spotlight >= 0 && u === spotlight && !done[idx]) {
          ctx.strokeStyle = "#bc380d";
          ctx.lineWidth = Math.max(1.2, cell * 0.1);
          ctx.strokeRect(px + 0.8, py + 0.8, Math.max(1, cell - 1.6), Math.max(1, cell - 1.6));
        }

        if (done[idx]) {
          ctx.strokeStyle = dimmed ? "rgba(22,47,51,.25)" : fill.ink;
          ctx.lineWidth = Math.max(1.4, cell * 0.11);
          ctx.beginPath();
          ctx.moveTo(px + cell * 0.24, py + cell * 0.52);
          ctx.lineTo(px + cell * 0.44, py + cell * 0.72);
          ctx.lineTo(px + cell * 0.78, py + cell * 0.28);
          ctx.stroke();
        } else if (drawLabels && !dimmed) {
          ctx.fillStyle = fill.ink;
          ctx.fillText(colInfo.code, px + cell * 0.5, py + cell * 0.52);
        }
      }
    }

    // Grid lines & 5-cell rulers
    for (let c = 0; c <= DATA.w; c++) {
      const px = x0 + c * cell;
      const major = c % 5 === 0 || c === DATA.w;
      ctx.fillStyle = major ? "#28464d" : "rgba(135,155,157,.45)";
      ctx.fillRect(px - (major ? 0.8 : 0.35), y0, major ? 1.6 : 0.7, bh);
    }
    for (let r = 0; r <= DATA.h; r++) {
      const py = y0 + r * cell;
      const major = r % 5 === 0 || r === DATA.h;
      ctx.fillStyle = major ? "#28464d" : "rgba(135,155,157,.45)";
      ctx.fillRect(x0, py - (major ? 0.8 : 0.35), bw, major ? 1.6 : 0.7);
    }

    const step = cell >= 18 ? 1 : 5;
    ctx.font = "600 10px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let c = 0; c < DATA.w; c++) {
      const n = c + 1;
      if (step > 1 && n !== 1 && n % 5 !== 0 && n !== DATA.w) continue;
      const px = x0 + (c + 0.5) * cell;
      ctx.fillStyle = n % 5 === 0 ? "#bc380d" : "#455e60";
      ctx.fillText(String(n), px, y0 - 10);
      ctx.fillText(String(n), px, y0 + bh + 11);
    }
    for (let r = 0; r < DATA.h; r++) {
      const n = r + 1;
      if (step > 1 && n !== 1 && n % 5 !== 0 && n !== DATA.h) continue;
      const py = y0 + (r + 0.5) * cell;
      ctx.fillStyle = n % 5 === 0 ? "#bc380d" : "#455e60";
      ctx.fillText(String(n), x0 - 13, py);
      ctx.fillText(String(n), x0 + bw + 13, py);
    }
    zoomReadout.textContent = Math.round(zoom * 100) + "%";
  }

  function refreshStatsAndLegend() {
    const donePerColor = new Int32Array(DATA.colors.length);
    let totalDone = 0;
    for (let i = 0; i < N; i++) {
      const u = DATA.grid[i];
      if (u >= 0 && done[i]) {
        donePerColor[u]++;
        totalDone++;
      }
    }
    const pct = DATA.total > 0 ? ((totalDone / DATA.total) * 100).toFixed(1) : "0.0";
    progressBox.dataset.done = String(totalDone);
    progressBox.dataset.spotlight = spotlight >= 0 ? DATA.colors[spotlight].code : "";
    progressBox.dataset.spotlightCount = spotlight >= 0 ? String(DATA.colors[spotlight].count) : "0";
    progressText.textContent = "已拼 " + totalDone + " / " + DATA.total + " 颗（" + pct + "%）";
    progressFill.style.width = pct + "%";

    btnClearSpot.disabled = spotlight < 0;
    btnDoneSpot.disabled = spotlight < 0;
    btnUndoneSpot.disabled = spotlight < 0;

    legendEl.innerHTML = "";
    DATA.colors.forEach(function(c, u) {
      const d = donePerColor[u];
      const rem = c.count - d;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "swatch-row" + (rem === 0 ? " completed" : "");
      btn.dataset.code = c.code;
      btn.dataset.count = String(c.count);
      btn.dataset.doneCount = String(d);
      btn.dataset.spotlight = spotlight === u ? "true" : "false";
      btn.setAttribute("aria-pressed", spotlight === u ? "true" : "false");

      const chip = document.createElement("span");
      chip.className = "chip";
      chip.style.background = c.sample ? "linear-gradient(90deg," + c.sample + " 50%," + c.hex + " 50%)" : c.hex;
      const codeEl = document.createElement("span");
      codeEl.className = "code";
      codeEl.textContent = c.code;
      const nameEl = document.createElement("span");
      nameEl.className = "cname";
      nameEl.textContent = c.name;
      const cntEl = document.createElement("span");
      cntEl.className = "cnt";
      cntEl.textContent = d > 0 ? ("剩 " + rem + " / " + c.count) : (c.count + " 颗");

      btn.append(chip, codeEl, nameEl, cntEl);
      btn.addEventListener("click", function() {
        spotlight = spotlight === u ? -1 : u;
        refreshStatsAndLegend();
        renderBoard();
      });
      legendEl.appendChild(btn);
    });
  }

  function setZoom(nextZoom, anchorX, anchorY) {
    const clamped = Math.max(0.5, Math.min(12, nextZoom));
    if (anchorX !== undefined && anchorY !== undefined) {
      const rect = stage.getBoundingClientRect();
      const cx = anchorX - rect.left - rect.width * 0.5;
      const cy = anchorY - rect.top - rect.height * 0.5;
      const ratio = clamped / zoom;
      panX = cx - (cx - panX) * ratio;
      panY = cy - (cy - panY) * ratio;
    }
    zoom = clamped;
    renderBoard();
  }

  // Expose deterministic coordinate helper for accessibility & automated verification
  window.__dougeGuide = {
    cellScreenPoint: function(col1, row1) {
      const rect = canvas.getBoundingClientRect();
      const o = boardOrigin(rect.width, rect.height);
      return {
        x: rect.left + o.x0 + (col1 - 0.5) * o.cell,
        y: rect.top + o.y0 + (row1 - 0.5) * o.cell
      };
    }
  };

  let dragState = null;
  canvas.addEventListener("pointerdown", function(e) {
    if (e.button !== 0 && e.button !== 1) return;
    canvas.setPointerCapture(e.pointerId);
    dragState = { id: e.pointerId, sx: e.clientX, sy: e.clientY, px: panX, py: panY, moved: false, forcePan: panMode || e.button === 1 || e.shiftKey };
  });
  canvas.addEventListener("pointermove", function(e) {
    const hit = clientToCell(e.clientX, e.clientY);
    if (hit) {
      const u = DATA.grid[hit.idx];
      const desc = u >= 0 ? (DATA.colors[u].code + " " + DATA.colors[u].name + (done[hit.idx] ? "（已拼）" : "")) : "空格";
      hud.textContent = "第 " + (hit.row + 1) + " 行 · 第 " + (hit.col + 1) + " 列 · " + desc;
    }
    if (!dragState || dragState.id !== e.pointerId) return;
    const dx = e.clientX - dragState.sx;
    const dy = e.clientY - dragState.sy;
    if (dragState.forcePan || Math.hypot(dx, dy) > 5) {
      dragState.moved = true;
      panX = dragState.px + dx;
      panY = dragState.py + dy;
      renderBoard();
    }
  });
  canvas.addEventListener("pointerup", function(e) {
    if (!dragState || dragState.id !== e.pointerId) return;
    const wasMoved = dragState.moved;
    const wasPan = dragState.forcePan;
    dragState = null;
    if (wasMoved || wasPan) return;
    const hit = clientToCell(e.clientX, e.clientY);
    if (!hit) return;
    const u = DATA.grid[hit.idx];
    if (u < 0) return;
    if (spotlight >= 0 && u !== spotlight) return;
    done[hit.idx] = done[hit.idx] ? 0 : 1;
    saveProgress();
    refreshStatsAndLegend();
    renderBoard();
  });

  stage.addEventListener("wheel", function(e) {
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.15 : 0.87), e.clientX, e.clientY);
  }, { passive: false });

  document.getElementById("btn-zoom-in").addEventListener("click", function() { setZoom(zoom * 1.25); });
  document.getElementById("btn-zoom-out").addEventListener("click", function() { setZoom(zoom / 1.25); });
  document.getElementById("btn-zoom-reset").addEventListener("click", function() { zoom = 1; panX = 0; panY = 0; renderBoard(); });
  document.getElementById("btn-toggle-codes").addEventListener("click", function(e) {
    showCodes = !showCodes;
    e.currentTarget.setAttribute("aria-pressed", showCodes ? "true" : "false");
    renderBoard();
  });
  document.getElementById("btn-pan-mode").addEventListener("click", function(e) {
    panMode = !panMode;
    e.currentTarget.setAttribute("aria-pressed", panMode ? "true" : "false");
  });
  btnClearSpot.addEventListener("click", function() {
    spotlight = -1;
    refreshStatsAndLegend();
    renderBoard();
  });
  btnDoneSpot.addEventListener("click", function() {
    if (spotlight < 0) return;
    for (let i = 0; i < N; i++) if (DATA.grid[i] === spotlight) done[i] = 1;
    saveProgress();
    refreshStatsAndLegend();
    renderBoard();
  });
  btnUndoneSpot.addEventListener("click", function() {
    if (spotlight < 0) return;
    for (let i = 0; i < N; i++) if (DATA.grid[i] === spotlight) done[i] = 0;
    saveProgress();
    refreshStatsAndLegend();
    renderBoard();
  });
  document.getElementById("btn-reset-all").addEventListener("click", function() {
    done.fill(0);
    saveProgress();
    refreshStatsAndLegend();
    renderBoard();
  });

  document.getElementById("btn-export-csv").addEventListener("click", function() {
    const donePerColor = new Int32Array(DATA.colors.length);
    for (let i = 0; i < N; i++) {
      const u = DATA.grid[i];
      if (u >= 0 && done[i]) donePerColor[u]++;
    }
    const rows = ["色号,中文色名,HEX,总颗数,已拼颗数,剩余颗数"+(DATA.colors.some(c=>c.estimate)?",色号说明,推断位置,标准回退位置":"")];
    DATA.colors.forEach(function(c, u) {
      const d = donePerColor[u];
      const safeName = '"' + String(c.name).replace(/"/g, '""') + '"';
      const row=[c.code, safeName, c.hex, c.count, d, c.count - d];
      if(c.estimate) row.push(c.estimate,(DATA.inferred||[]).flatMap((v,i)=>v&&DATA.grid[i]===u?[Math.floor(i/DATA.w+1)+"行"+(i%DATA.w+1)+"列"]:[]).join(" "));
      if(c.estimate) row.push((DATA.fallback||[]).flatMap((v,i)=>v&&DATA.grid[i]===u?[Math.floor(i/DATA.w+1)+"行"+(i%DATA.w+1)+"列"]:[]).join(" "));
      rows.push(row.join(","));
    });
    const csv = "\\uFEFF" + rows.join("\\r\\n") + "\\r\\n";
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.download = DATA.title + "_拼豆用量表.csv";
    a.href = URL.createObjectURL(blob);
    a.click();
    setTimeout(function() { URL.revokeObjectURL(a.href); }, 5000);
  });

  window.addEventListener("resize", renderBoard);
  loadProgress();
  refreshStatsAndLegend();
  renderBoard();
})();
</script>
</body>
</html>`;
}

export function chartHtml(chart: Chart): Blob {
  return new Blob([chartHtmlString(chart)], {
    type: "text/html;charset=utf-8",
  });
}
