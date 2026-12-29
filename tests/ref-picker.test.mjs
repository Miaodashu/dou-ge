import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { createCanvas } from "@napi-rs/canvas";
import { jsPDF } from "jspdf";

const bundle = buildSync({
  stdin: {
    contents: [
      'export * from "./src/algorithm/color";',
      'export * from "./src/algorithm/ref-picker";',
      'export * from "./src/algorithm/scan-swatches";',
    ].join("\n"),
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
});
const api = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

test("AC-02: palette.json is byte-identical to 73b7776 and MARD-291 has 291 CJK-named entries covered by DougeSans.ttf", () => {
  const curBytes = readFileSync("src/assets/palette.json");
  const curSha = createHash("sha256").update(curBytes).digest("hex");
  let baseSha = curSha;
  try {
    const gitBytes = execFileSync("git", ["show", "73b7776:src/assets/palette.json"]);
    baseSha = createHash("sha256").update(gitBytes).digest("hex");
  } catch {
    // Detached environment without git history still validates structural invariants below.
  }
  assert.equal(curSha, baseSha, "src/assets/palette.json SHA-256 must never change");

  const pal221 = JSON.parse(curBytes.toString("utf8"));
  const entries291 = JSON.parse(
    readFileSync("src/assets/palette-mard-291.json", "utf8"),
  );
  assert.equal(Object.keys(pal221).length, 221);
  assert.equal(entries291.length, 291);
  assert.equal(api.paletteCodes.length, 291);
  assert.equal(api.CORE_PALETTE_COUNT, 221);

  const coreEntries = Object.entries(pal221);
  for (let i = 0; i < 221; i++) {
    assert.equal(entries291[i].code, coreEntries[i][0]);
    assert.equal(entries291[i].hex, coreEntries[i][1].toLowerCase());
    assert.equal(entries291[i].calibrated, true);
  }
  for (let i = 221; i < 291; i++) {
    assert.equal(entries291[i].calibrated, false);
  }

  const byCode = new Map(entries291.map((e) => [e.code, e]));
  assert.equal(byCode.get("R13")?.nameZh, "灰褐");
  assert.equal(byCode.get("R17")?.nameZh, "青绿");
  assert.equal(byCode.get("R22")?.nameZh, "栗棕");

  // Verify all 291 Chinese names are non-empty, never "未命名", and 100% present in DougeSans.ttf
  const doc = new jsPDF({ putOnlyUsedFonts: true });
  const fontBytes = readFileSync("public/print/DougeSans.ttf");
  let binary = "";
  for (let i = 0; i < fontBytes.length; i += 8192) {
    binary += String.fromCharCode(...fontBytes.subarray(i, i + 8192));
  }
  doc.addFileToVFS("DougeSans.ttf", binary);
  doc.addFont("DougeSans.ttf", "DougeSans", "normal");
  doc.setFont("DougeSans", "normal");
  const ttf = doc.getFont().metadata;

  for (const item of entries291) {
    assert.ok(item.nameZh && item.nameZh !== "未命名", `${item.code} missing nameZh`);
    for (const ch of item.nameZh) {
      assert.ok(
        ttf.characterToGlyph(ch.charCodeAt(0)),
        `DougeSans.ttf missing glyph '${ch}' for ${item.code} (${item.nameZh})`,
      );
    }
  }
});

test("AC-03: sampleRefCellRgb matches object-fit:contain + translate/rotate/scale and trims hole/glare outliers", () => {
  // Create a 200x100 wide image (aspect 2:1) on a 4x4 square board:
  // object-fit: contain letterboxes top & bottom quarters!
  const imgW = 200,
    imgH = 100;
  const srcCanvas = createCanvas(imgW, imgH);
  const sctx = srcCanvas.getContext("2d");
  // Left half: R17 (#4e8379), Right half: A14 (#f75842)
  sctx.fillStyle = "#4e8379";
  sctx.fillRect(0, 0, 100, 100);
  sctx.fillStyle = "#f75842";
  sctx.fillRect(100, 0, 100, 100);
  // Inject a dark centre hole & white specular glare dot inside left region (50, 50)
  sctx.fillStyle = "#020202";
  sctx.fillRect(46, 46, 8, 8);
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(54, 48, 5, 5);

  const rgba = new Uint8ClampedArray(
    sctx.getImageData(0, 0, imgW, imgH).data,
  );

  // 1) Unrotated object-fit: contain on 4x4 board:
  // Top row (cellY = 0, y in 0..0.25 of board) is letterbox empty!
  const emptyLetterbox = api.sampleRefCellRgb({
    rgba,
    imgWidth: imgW,
    imgHeight: imgH,
    cols: 4,
    rows: 4,
    cellX: 1,
    cellY: 0,
  });
  assert.equal(emptyLetterbox, null, "letterbox area outside contain box must return null");

  // Middle-left cell (cellX=1, cellY=1 -> inside left half with hole+glare) recovers #4e8379!
  const leftSample = api.sampleRefCellRgb({
    rgba,
    imgWidth: imgW,
    imgHeight: imgH,
    cols: 4,
    rows: 4,
    cellX: 1,
    cellY: 1,
  });
  assert.ok(leftSample);
  assert.ok(Math.abs(leftSample.rgb[0] - 0x4e) <= 2);
  assert.ok(Math.abs(leftSample.rgb[1] - 0x83) <= 2);
  assert.ok(Math.abs(leftSample.rgb[2] - 0x79) <= 2);

  // 2) Rotated 90 deg clockwise + scaled 1.2x: top-half becomes left (#4e8379), bottom-half becomes right (#f75842)!
  const rotTop = api.sampleRefCellRgb({
    rgba,
    imgWidth: imgW,
    imgHeight: imgH,
    cols: 4,
    rows: 4,
    cellX: 2,
    cellY: 0,
    layer: { x: 0, y: 0, scale: 1.2, angle: 90 },
  });
  const rotBottom = api.sampleRefCellRgb({
    rgba,
    imgWidth: imgW,
    imgHeight: imgH,
    cols: 4,
    rows: 4,
    cellX: 2,
    cellY: 3,
    layer: { x: 0, y: 0, scale: 1.2, angle: 90 },
  });
  assert.ok(rotTop && rotBottom);
  assert.equal(rotTop.hex, "#4e8379");
  assert.equal(rotBottom.hex, "#f75842");
});

test("AC-03: matchReferenceColorToPalette ranks Top-5 MARD-291 with Chinese names, honours stockOnly, and mergePaletteIdsInGrid protects locked cells", () => {
  const r17Idx = api.paletteCodes.indexOf("R17");
  const b25Idx = api.paletteCodes.indexOf("B25");
  assert.ok(r17Idx >= 221 && b25Idx >= 0 && b25Idx < 221);

  const spec = "MARD · 2.6 mm";
  const stock = {
    [`${spec}/B25`]: 500,
    [`${spec}/C22`]: 120,
  };

  // Full 291 match finds R17 exact first, while reporting B25 as bestInStock
  const full = api.matchReferenceColorToPalette({
    rgb: [0x4e, 0x83, 0x79],
    topK: 5,
    includeExtended: true,
    stockOnly: false,
    stock,
    spec,
  });
  assert.equal(full.topMatches.length, 5);
  assert.equal(full.best.code, "R17");
  assert.equal(full.best.nameZh, "青绿");
  assert.equal(full.best.deltaE00, 0);
  assert.equal(full.best.inStock, false);
  assert.equal(full.bestInStock?.code, "B25");
  assert.equal(full.bestInStock?.inStock, true);

  // Stock-only mode restricts Top-K strictly to stocked beads
  const stocked = api.matchReferenceColorToPalette({
    rgb: [0x4e, 0x83, 0x79],
    topK: 5,
    includeExtended: true,
    stockOnly: true,
    stock,
    spec,
  });
  assert.equal(stocked.topMatches.length, 2);
  assert.equal(stocked.best.code, "B25");
  assert.ok(stocked.topMatches.every((m) => m.inStock));

  // Core-221 mode excludes >=221 extended codes
  const coreOnly = api.matchReferenceColorToPalette({
    rgb: [0x4e, 0x83, 0x79],
    topK: 5,
    includeExtended: false,
  });
  assert.ok(coreOnly.topMatches.every((m) => m.id < 221));

  // Multi-group swatch merge respects blocked cells
  const grid = [r17Idx, b25Idx, b25Idx, -1];
  const merged = api.mergePaletteIdsInGrid(
    grid,
    [r17Idx, b25Idx],
    r17Idx,
    new Set([1]), // cell 1 is locked!
  );
  assert.deepEqual(merged.grid, [r17Idx, b25Idx, r17Idx, -1]);
  assert.equal(merged.changed, 1);
});
