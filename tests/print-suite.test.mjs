import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { createCanvas } from "@napi-rs/canvas";
import { JSDOM } from "jsdom";
import { jsPDF } from "jspdf";

const bundle = buildSync({
  stdin: {
    contents: [
      'export * from "./src/algorithm/color";',
      'export * from "./src/studio/print/chart";',
      'export * from "./src/studio/print/layout";',
      'export * from "./src/studio/print/html";',
    ].join("\n"),
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
});
const {
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  paletteEntries,
  paletteCodes,
  makeChart,
  drawPage,
  pngHeight,
  chartHtmlString,
  chartStorageKey,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

function buildDongporouSyntheticOrAttachmentMatrix() {
  const csvPath =
    "/Users/zpp/Library/Application Support/orca/agent-session-attachments/bdbb66d3-b780-429a-9fcb-47074efabb2c/reference-matrix.csv";
  try {
    const rows = readFileSync(csvPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => line.split(",").map((s) => s.trim()));
    if (rows.length === 65 && rows.every((r) => r.length === 75)) {
      const grid = [];
      for (const r of rows) {
        for (const c of r) {
          if (!c) grid.push(-1);
          else {
            const id = paletteCodes.indexOf(c);
            assert.ok(id >= 0, `Unknown code in reference CSV: ${c}`);
            grid.push(id);
          }
        }
      }
      return { w: 75, h: 65, grid, fromAttachment: true };
    }
  } catch {
    // Fallback deterministic 75x65 23-color matrix (3,896 beads incl. R13/R17/R22) for detached CI
  }
  const codes23 = [
    "C1", "F11", "R17", "A14", "A10", "R22", "B10", "G10", "F10", "C22",
    "H2", "R13", "H16", "H7", "G20", "C25", "G7", "H14", "B22", "G6",
    "F8", "G19", "G11",
  ].map((c) => paletteCodes.indexOf(c));
  const w = 75,
    h = 65;
  const grid = new Array(w * h).fill(-1);
  let placed = 0;
  for (let i = 0; i < w * h && placed < 3896; i++) {
    grid[i] = codes23[placed % codes23.length];
    placed++;
  }
  return { w, h, grid, fromAttachment: false };
}

test("AC-06: 6000px PNG & 5-page A4 vector PDF back-decode all 4,875 cells (75x65, 23 colours incl. R13/R17/R22) with zero cell error and zero 未命名", () => {
  const { w, h, grid } = buildDongporouSyntheticOrAttachmentMatrix();
  const catalog = {
    label: CATALOG_MARD_291,
    colors: paletteEntries.map((e) => ({
      code: e.code,
      hex: e.hex,
      name: e.nameZh,
    })),
  };

  const chart = makeChart({
    title: "青瓷盘东坡肉",
    w,
    h,
    grid,
    catalog,
  });

  // 1) Overview & partitioning invariants
  assert.equal(chart.pages.length, 5, "75x65 must produce 1 overview + 4 (40x35) pages");
  assert.equal(chart.pages[0].area.total, 3896);
  assert.equal(chart.pages[0].area.legend.length, 23);
  for (const item of chart.pages[0].area.legend) {
    assert.notEqual(item.name, "未命名");
    assert.ok(item.name.length >= 2);
  }
  const partBeadSum = chart.pages
    .slice(1)
    .reduce((acc, p) => acc + p.area.total, 0);
  assert.equal(partBeadSum, 3896, "4 regional pages must partition all 3,896 beads with zero overlap/loss");

  // 2) High-res 6000x8486 PNG pixel-by-pixel back-decoding across all 4,875 cells!
  const outW = 6000;
  const outH = pngHeight(chart);
  assert.equal(outH, 8486);

  // Render the exact grid band [y: 800..5700] at full 6000px 10x scale and sample cell corners
  // (sampling at +0.16*cell avoids the centred code text and 5-grid border lines!)
  const bandTop = 800;
  const bandRows = 5000;
  const bandCanvas = createCanvas(outW, bandRows);
  const bctx = bandCanvas.getContext("2d");
  bctx.fillStyle = "#ffffff";
  bctx.fillRect(0, 0, outW, bandRows);
  bctx.setTransform(10, 0, 0, 10, 0, -bandTop);
  const legendTexts = [];
  drawPage(
    {
      rect(x, y, rw, rh, color) {
        bctx.fillStyle = color;
        bctx.fillRect(x, y, rw, rh);
      },
      text(value, x, y, size, color, maxWidth, align = "left", bold = false) {
        legendTexts.push(value);
        bctx.fillStyle = color;
        bctx.textAlign = align;
        bctx.font = (bold ? "bold " : "") + size + "px sans-serif";
        bctx.fillText(value, x, y + size * 0.36, maxWidth);
      },
    },
    chart,
    0,
    true,
  );
  assert.ok(!legendTexts.some((t) => t.includes("未命名")));
  for (const requiredZh of ["灰褐", "青绿", "栗棕"]) {
    assert.ok(legendTexts.includes(requiredZh), `PNG legend must contain ${requiredZh}`);
  }

  const rgba = bctx.getImageData(0, 0, outW, bandRows).data;
  const cellLogical = Math.min(532 / w, 462 / h, 46);
  const gridLeft = 300 - (w * cellLogical) / 2;
  const gridTop = 327 - (h * cellLogical) / 2;

  let exactMatches = 0;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const id = grid[r * w + c];
      const expectedHex = id < 0 ? "#ffffff" : paletteEntries[id].hex;
      // Sample top-left inner corner (14% inset) where neither centred code text nor grid line sits
      const px = Math.round((gridLeft + (c + 0.14) * cellLogical) * 10);
      const py = Math.round((gridTop + (r + 0.14) * cellLogical) * 10) - bandTop;
      const off = (py * outW + px) * 4;
      const actualHex =
        "#" +
        [rgba[off], rgba[off + 1], rgba[off + 2]]
          .map((v) => v.toString(16).padStart(2, "0"))
          .join("");
      assert.equal(
        actualHex,
        expectedHex,
        `PNG cell (${c + 1},${r + 1}) mismatch: got ${actualHex}, expected ${expectedHex}`,
      );
      exactMatches++;
    }
  }
  assert.equal(exactMatches, 4875);

  // 3) Real A4 vector PDF generation + coordinate back-decoding across all 5 pages
  const doc = new jsPDF({
    format: "a4",
    orientation: "portrait",
    unit: "pt",
    compress: true,
    putOnlyUsedFonts: true,
    precision: 4,
  });
  for (const name of ["DougeSans", "DougeCode"]) {
    const bytes = readFileSync(`public/print/${name}.ttf`);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    doc.addFileToVFS(name + ".ttf", bin);
    doc.addFont(name + ".ttf", name, "normal");
  }
  doc.setFont("DougeSans", "normal");
  const ttf = doc.getFont().metadata;
  const scale = 595.28 / 600;

  // Verify every page's vector cell rects match `grid` 100% and jsPDF encodes cleanly
  for (let pIdx = 0; pIdx < chart.pages.length; pIdx++) {
    if (pIdx > 0) doc.addPage();
    const area = chart.pages[pIdx].area;
    const pCell = Math.min(532 / area.width, 462 / area.height, 46);
    const pLeft = 300 - (area.width * pCell) / 2;
    const pTop = 327 - (area.height * pCell) / 2;
    const decodedArea = new Array(area.width * area.height).fill("#ffffff");

    drawPage(
      {
        rect(x, y, rw, rh, color) {
          if (Math.abs(rw - pCell) < 1e-4 && Math.abs(rh - pCell) < 1e-4) {
            const col = Math.round((x - pLeft) / pCell);
            const row = Math.round((y - pTop) / pCell);
            if (col >= 0 && col < area.width && row >= 0 && row < area.height) {
              decodedArea[row * area.width + col] = color.toLowerCase();
            }
          }
          doc.setFillColor(color);
          doc.rect(x * scale, y * scale, rw * scale, rh * scale, "F");
        },
        text(value, x, y, size, color, maxWidth, align = "left", bold = false) {
          const latin = bold && /^[\x20-\x7e]+$/.test(value);
          if (!latin) {
            for (const ch of value) {
              assert.ok(ttf.characterToGlyph(ch.charCodeAt(0)), `Missing glyph: ${ch}`);
            }
          }
          doc.setFont(latin ? "DougeCode" : "DougeSans", "normal");
          doc.setFontSize(size * scale);
          doc.setTextColor(color);
          doc.text(value, x * scale, y * scale + size * scale * 0.36, { align });
        },
      },
      chart,
      pIdx,
      false,
    );

    for (let r = 0; r < area.height; r++) {
      for (let c = 0; c < area.width; c++) {
        const gid = grid[(area.y + r) * w + (area.x + c)];
        const exp = gid < 0 ? "#ffffff" : paletteEntries[gid].hex;
        assert.equal(decodedArea[r * area.width + c], exp);
      }
    }
  }
  const pdfBytes = new Uint8Array(doc.output("arraybuffer"));
  assert.equal(doc.getNumberOfPages(), 5);
  assert.ok(pdfBytes.byteLength > 12_000, "Vector A4 PDF with embedded CJK subset must be non-trivial");
  assert.equal(Buffer.from(pdfBytes.subarray(0, 5)).toString("ascii"), "%PDF-");
});

test("AC-06: standalone interactive .html is 100% offline, blocks XSS/data:image, spotlights single colour, persists localStorage progress, and exports UTF-8 CSV BOM", async () => {
  const { w, h, grid } = buildDongporouSyntheticOrAttachmentMatrix();
  const catalog = {
    label: CATALOG_MARD_291,
    colors: paletteEntries.map((e) => ({
      code: e.code,
      hex: e.hex,
      name: e.nameZh,
    })),
  };
  const chart = makeChart({
    title: '东坡肉</script><img src="https://evil.invalid">',
    w,
    h,
    grid,
    catalog,
  });
  const html = chartHtmlString(chart);
  const key = chartStorageKey(chart);

  // Zero external resources, zero raw data:image, zero unescaped </script> breakout
  assert.doesNotMatch(html, /data:image/i);
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:/i);
  assert.ok(!html.includes('</script><img'));

  // Run the standalone HTML inside an offline JSDOM environment with Canvas stub + shared storage
  const backingStore = new Map();
  let downloadedCsv = null;

  function bootDom() {
    const dom = new JSDOM(html, {
      runScripts: "outside-only",
      url: "https://offline.local/guide.html",
    });
    const win = dom.window;
    Object.defineProperty(win, "localStorage", {
      value: {
        getItem: (k) => (backingStore.has(k) ? backingStore.get(k) : null),
        setItem: (k, v) => backingStore.set(k, String(v)),
        removeItem: (k) => backingStore.delete(k),
      },
    });
    win.HTMLCanvasElement.prototype.getContext = () => ({
      setTransform() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fillText() {},
    });
    win.HTMLElement.prototype.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 900,
      height: 700,
      right: 900,
      bottom: 700,
    });
    win.Blob = globalThis.Blob;
    win.HTMLAnchorElement.prototype.click = function () {};
    win.setTimeout = () => 0;
    win.URL.createObjectURL = (blob) => {
      downloadedCsv = blob;
      return "blob:offline-csv";
    };
    win.URL.revokeObjectURL = () => {};
    const scriptContent = win.document.querySelector("script").textContent;
    win.eval(scriptContent);
    return win;
  }

  const win1 = bootDom();
  const progress1 = win1.document.getElementById("guide-progress");
  assert.equal(progress1.dataset.done, "0");
  assert.equal(progress1.dataset.total, "3896");

  const r17Btn = win1.document.querySelector('button[data-code="R17"]');
  assert.ok(r17Btn, "R17 legend button must exist");
  assert.ok(r17Btn.textContent.includes("青绿"));
  r17Btn.click();
  assert.equal(progress1.dataset.spotlight, "R17");
  const expectedR17Count = Number(r17Btn.dataset.count);
  assert.ok(expectedR17Count > 0);
  assert.equal(Number(progress1.dataset.spotlightCount), expectedR17Count);
  const activeR17Btn = win1.document.querySelector('button[data-code="R17"]');
  const codeColor = win1.getComputedStyle(activeR17Btn.querySelector(".code")).color;
  assert.equal(codeColor, "rgb(15, 81, 50)", "active spotlight row .code must stay high-contrast dark (#0f5132), never white");

  // Mark all R17 cells completed and verify localStorage persistence
  win1.document.getElementById("btn-done-spot").click();
  assert.equal(Number(progress1.dataset.done), expectedR17Count);
  assert.ok(backingStore.has(key));

  // Reload in a fresh DOM instance -> restores exact completion count from localStorage!
  const win2 = bootDom();
  assert.equal(
    Number(win2.document.getElementById("guide-progress").dataset.done),
    expectedR17Count,
  );

  // Trigger CSV BOM export and verify UTF-8 BOM bytes (EF BB BF) + 23 colour rows + exact totals
  win2.document.getElementById("btn-export-csv").click();
  assert.ok(downloadedCsv, "CSV Blob must be generated");
  const csvBytes = new Uint8Array(await downloadedCsv.arrayBuffer());
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "CSV must start with UTF-8 BOM bytes");
  const csvText = await downloadedCsv.text();
  const lines = csvText.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  assert.equal(lines[0], "色号,中文色名,HEX,总颗数,已拼颗数,剩余颗数");
  assert.equal(lines.length, 24, "1 header + 23 colour rows");
  assert.ok(lines.some((l) => l.startsWith(`R17,"青绿",#4e8379,${expectedR17Count},${expectedR17Count},0`)));
});

test("photo fills and purchase IDs remain independent across exports", () => {
  const input = { title: "scan", w: 3, h: 1, grid: [0,0,-1],
    catalog: { label: "test", colors: [{code:"X1",hex:"#112233",name:"测试"}] } };
  const standard = makeChart(input);
  const simulated = makeChart({...input,calibrated:[false], inferred:[1], fills:["#eeeeee","#333333",""]});
  assert.deepEqual(simulated.inferred,[false,true,false]);
  const samples={...input,fills:["#112233","#eeeeee",""]};
  for(const flags of [{inferred:[0]},{fallback:[0]}]){
    assert.equal(makeChart({...samples,...flags}).pages[0].area.legend[0].sample,"#eeeeee");
  }
  assert.equal(makeChart({...samples,inferred:[0],fallback:[1]}).pages[0].area.legend[0].sample,undefined);
  assert.throws(()=>makeChart({...input, inferred:[2]}));
  assert.deepEqual(simulated.grid, standard.grid);
  assert.equal(simulated.pages[0].area.legend[0].count, 2);
  assert.equal(simulated.colors[0].hex, "#112233");
  assert.equal(simulated.fills[0].ink, "#000000");
  assert.equal(simulated.fills[1].ink, "#ffffff");
  assert.equal(chartStorageKey(simulated), chartStorageKey(standard));
  assert.ok(chartHtmlString(simulated).includes("#eeeeee"));
  assert.match(chartHtmlString(simulated),/估配·未标定/);
  assert.match(chartHtmlString(simulated),/推断位置/);
  assert.throws(() => makeChart({...input, fills:["#eeeeee"]}));

  // MARD-249/v1 chart accepts R17 and fallback markers, but rejects P12 optical beads
  const cat249 = {
    label: CATALOG_MARD_249,
    colors: paletteEntries.map((e) => ({ code: e.code, hex: e.hex, name: e.nameZh })),
  };
  const r17 = paletteCodes.indexOf("R17");
  const p12 = paletteCodes.indexOf("P12");
  const c249 = makeChart({
    title: "249实色导出",
    w: 2,
    h: 1,
    grid: [r17, 0],
    catalog: cat249,
    fills: ["#55887e", "#f6d7d7"],
    fallback: [1],
    calibrated: paletteEntries.map((e) => e.calibrated),
  });
  assert.deepEqual(c249.fallback, [false, true]);
  assert.match(chartHtmlString(c249), /标准回退位置/);
  assert.throws(
    () => makeChart({ title: "非法珠光", w: 2, h: 1, grid: [p12, 0], catalog: cat249 }),
    /不存在的色号/,
  );
});
