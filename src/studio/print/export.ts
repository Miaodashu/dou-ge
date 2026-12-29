import type { Chart } from "./chart";
import { chartHtml } from "./html";
import { drawPage, pngHeight, type Painter } from "./layout";
import { encodePng } from "./png";

async function loadFont(name: string) {
  const response = await fetch("/print/" + name + ".ttf");
  if (!response.ok) throw Error("未能加载本地图纸字体");
  const font = await response.arrayBuffer();
  const face = await new FontFace(name, font).load();
  document.fonts.add(face);
  return { name, font };
}

function loadResources() {
  return Promise.all([
    loadFont("DougeSans"),
    loadFont("DougeCode"),
    import("jspdf"),
  ] as const);
}

let resources: ReturnType<typeof loadResources> | undefined;

// Warm only when the user opens Export. All files are shipped with the app.
// Once ready, no download needs a network request, even for a new draft.
export function preparePrint() {
  return (resources ??= loadResources().catch((error) => {
    resources = undefined;
    throw error;
  }));
}

export async function chartPdf(chart: Chart) {
  const [labels, codes, pdf] = await preparePrint();
  const doc = new pdf.jsPDF({
    format: "a4",
    orientation: "portrait",
    unit: "pt",
    compress: true,
    putOnlyUsedFonts: true,
    precision: 4, // preserve 8-bit swatches, including near-white colours
  });
  for (const { name, font } of [labels, codes]) {
    const bytes = new Uint8Array(font);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    doc.addFileToVFS(name + ".ttf", binary);
    doc.addFont(name + ".ttf", name, "normal");
  }
  doc.setFont(labels.name, "normal");
  // jsPDF stops encoding a string at the first missing glyph. Fail visibly
  // instead of silently truncating a name or losing the rest of a caption.
  const ttf = doc.getFont().metadata;
  if (!ttf.characterToGlyph) throw Error("本地图纸字体无法嵌入");
  const scale = 595.28 / 600;
  const painter: Painter = {
    rect(x, y, w, h, color) {
      doc.setFillColor(color);
      doc.rect(x * scale, y * scale, w * scale, h * scale, "F");
    },
    text(value, x, y, size, color, maxWidth, align = "left", bold = false) {
      const latin = bold && /^[\x20-\x7e]+$/.test(value);
      if (!latin) {
        for (const ch of value)
          if (!ttf.characterToGlyph(ch.charCodeAt(0)))
            throw Error(
              "图纸字体缺少字符「" + ch + "」，请更换该字符后重新导出",
            );
      }
      doc.setFont(latin ? codes.name : labels.name, "normal");
      doc.setFontSize(size * scale);
      const fitted =
        size *
        scale *
        Math.min(1, (maxWidth * scale) / doc.getTextWidth(value));
      doc.setFontSize(fitted);
      doc.setTextColor(color);
      doc.text(value, x * scale, y * scale + fitted * 0.36, { align });
    },
  };
  for (let i = 0; i < chart.pages.length; i++) {
    if (i) doc.addPage();
    drawPage(painter, chart, i);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return doc.output("blob");
}

export async function chartPng(chart: Chart) {
  await preparePrint();
  return encodePng(6000, pngHeight(chart), (ctx, start, end) => {
    ctx.setTransform(10, 0, 0, 10, 0, -start);
    drawPage(
      {
        rect(x, y, w, h, color) {
          if ((y + h) * 10 < start || y * 10 > end) return;
          ctx.fillStyle = color;
          ctx.fillRect(x, y, w, h);
        },
        text(value, x, y, size, color, maxWidth, align = "left", bold = false) {
          if ((y + size) * 10 < start || (y - size) * 10 > end) return;
          ctx.fillStyle = color;
          ctx.textAlign = align;
          ctx.font = bold
            ? size + "px DougeCode, sans-serif"
            : size + "px DougeSans, sans-serif";
          ctx.fillText(value, x, y + size * 0.36, maxWidth);
        },
      },
      chart,
      0,
      true,
    );
  });
}

export { chartHtml };
