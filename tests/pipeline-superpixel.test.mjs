import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import {
  decodeImageBytesRgba,
  decodePngRgba,
  encodePngRgba,
  stitchDualPngBuffers,
} from "../server/png-codec.mjs";
import { composeDualImageFallback } from "../server/providers.mjs";
import { loadPipelineAlgorithm } from "../server/algorithm-bridge.mjs";

const algo = await loadPipelineAlgorithm();
const {
  paletteCodes,
  paletteRgb,
  verifyPhotometricCleanseGate,
  buildSuperpixelWorkbench,
  applyClusterDecisions,
  selectMicroTileWindows,
  renderMicroTileCompositeRgba,
  applyMicroTilePatches,
} = algo;

function renderSyntheticPhoto({
  cols,
  rows,
  grid,
  cellPx = 24,
  pegboard = true,
  rightHalfShadowFactor = 1,
  warmCast = false,
  bgRgb = [244, 244, 242],
}) {
  const width = cols * cellPx;
  const height = rows * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const radius = cellPx / 2;
  const whiteId = paletteCodes.indexOf("H1");

  for (let y = 0; y < height; y++) {
    const j = Math.floor(y / cellPx);
    const cy = (j + 0.5) * cellPx;
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const cx = (i + 0.5) * cellPx;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const cell = grid[j * cols + i];
      let r = bgRgb[0];
      let g = bgRgb[1];
      let b = bgRgb[2];
      if (cell < 0) {
        if (pegboard) {
          const peg = d < radius * 0.28 ? 0.99 : 0.96;
          r = g = b = 255 * peg;
        }
      } else if (!pegboard && d >= radius * 0.94) {
        // faint seam
      } else {
        const [pr, pg, pb] = paletteRgb[cell];
        const k =
          d < radius * 0.28
            ? cell === whiteId
              ? 0.82
              : 0.45
            : d > radius * 0.78
              ? 1 - 0.3 * Math.min(1, (d - radius * 0.78) / (radius * 0.22))
              : 1;
        r = pr * k;
        g = pg * k;
        b = pb * k;
      }
      const shade = i >= Math.floor(cols / 2) ? rightHalfShadowFactor : 1;
      const wr = warmCast ? 1.07 : 1;
      const wb = warmCast ? 0.89 : 1;
      const o = (y * width + x) * 4;
      rgba[o] = Math.min(255, Math.round(r * shade * wr));
      rgba[o + 1] = Math.min(255, Math.round(g * shade));
      rgba[o + 2] = Math.min(255, Math.round(b * shade * wb));
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

test("S1 PNG codec: round-trips 8-bit RGBA, decodes all 5 PNG scanline filters, and stitches dual PNGs without @napi-rs/canvas", async () => {
  const w = 12;
  const h = 10;
  const src = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      src[o] = (x * 19 + y * 7) & 0xff;
      src[o + 1] = (x * 11 + y * 23) & 0xff;
      src[o + 2] = (x * 31 + y * 5) & 0xff;
      src[o + 3] = 255;
    }
  }

  const encoded = encodePngRgba(src, w, h);
  const decoded = decodePngRgba(encoded);
  assert.equal(decoded.width, w);
  assert.equal(decoded.height, h);
  assert.deepEqual(decoded.rgba, src);

  // Test PNG with mixed scanline filters (0=None, 1=Sub, 2=Up, 3=Average, 4=Paeth)
  const stride = w * 4;
  const filtered = Buffer.alloc(h * (1 + stride));
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const filterType = y % 5;
    const dstOff = y * (1 + stride);
    filtered[dstOff] = filterType;
    for (let i = 0; i < stride; i++) {
      const raw = src[y * stride + i];
      const a = i >= 4 ? src[y * stride + i - 4] : 0;
      const b = y > 0 ? src[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= 4 ? src[(y - 1) * stride + i - 4] : 0;
      let f = raw;
      if (filterType === 1) f = (raw - a) & 0xff;
      else if (filterType === 2) f = (raw - b) & 0xff;
      else if (filterType === 3) f = (raw - ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) f = (raw - paeth(a, b, c)) & 0xff;
      filtered[dstOff + 1 + i] = f;
    }
  }

  // Replace IDAT inside a valid PNG container
  const basePng = encodePngRgba(src, w, h);
  const ihdrPart = basePng.subarray(0, 8 + 25); // sig(8) + IHDR(25)
  const iendPart = basePng.subarray(basePng.length - 12);
  const idatData = deflateSync(filtered);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const idatChunk = Buffer.alloc(12 + idatData.length);
  idatChunk.writeUInt32BE(idatData.length, 0);
  idatChunk.write("IDAT", 4, "ascii");
  idatData.copy(idatChunk, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + idatData.length; i++) {
    crc = crcTable[(crc ^ idatChunk[i]) & 0xff] ^ (crc >>> 8);
  }
  idatChunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + idatData.length);
  const multiFilterPng = Buffer.concat([ihdrPart, idatChunk, iendPart]);
  const decodedMulti = decodePngRgba(multiFilterPng);
  assert.deepEqual(decodedMulti.rgba, src);

  // Zero-canvas dual PNG fallback stitch check
  const pngBlue = encodePngRgba(
    Uint8ClampedArray.from({ length: 16 * 16 * 4 }, (_, i) =>
      [20, 80, 210, 255][i % 4],
    ),
    16,
    16,
  );
  const pngRed = encodePngRgba(
    Uint8ClampedArray.from({ length: 16 * 16 * 4 }, (_, i) =>
      [220, 40, 30, 255][i % 4],
    ),
    16,
    16,
  );
  const stitched = stitchDualPngBuffers(pngBlue, pngRed);
  const stDec = decodePngRgba(stitched);
  assert.ok(stDec.width >= 16 * 2 + 12);
  const fb = await composeDualImageFallback(
    [
      { bytes: pngBlue, mime: "image/png" },
      { bytes: pngRed, mime: "image/png" },
    ],
    { forceNoCanvas: true },
  );
  assert.equal(fb.merged, true);
  assert.equal(fb.image.mime, "image/png");

  // Non-PNG without canvas returns clean fallback code instead of crashing
  const fakeJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03,
    0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ]);
  const noCanvasJpg = await decodeImageBytesRgba(fakeJpeg, "image/jpeg", {
    forceNoCanvas: true,
  });
  assert.equal(noCanvasJpg.ok, false);
  assert.equal(noCanvasJpg.reason, "UNSUPPORTED_FORMAT_WITHOUT_CANVAS");

  // P1-01 A: Dual-IHDR polyglot pixel bomb (4x4 IHDR followed by 64x64 IHDR) MUST be rejected!
  const smallPng = encodePngRgba(
    new Uint8ClampedArray(4 * 4 * 4).fill(200),
    4,
    4,
  );
  const bigPng = encodePngRgba(
    new Uint8ClampedArray(64 * 64 * 4).fill(100),
    64,
    64,
  );
  const dualIhdrPolyglot = Buffer.concat([
    smallPng.subarray(0, 33),
    bigPng.subarray(8),
  ]);
  assert.throws(
    () => decodePngRgba(dualIhdrPolyglot, { maxDim: 16, maxPixels: 256 }),
    /重复或乱序 IHDR|超出安全上限/,
  );

  // P1-01 B: Illegal (colorType=6 RGBA, bitDepth=1) combination MUST be rejected!
  const badDepthPng = Buffer.from(smallPng);
  badDepthPng[24] = 1; // bitDepth = 1 on colorType = 6 (RGBA)
  assert.throws(
    () => decodePngRgba(badDepthPng),
    /色彩类型与位深组合/,
  );

  // P1-01 C: Corrupt/truncated or interlaced PNG in decodeImageBytesRgba preserves real PNG error
  // (never misreported as UNSUPPORTED_FORMAT_WITHOUT_CANVAS) even with forceNoCanvas: false & no canvas!
  const corruptPng = Buffer.from(smallPng.subarray(0, smallPng.length - 6));
  const corruptRes = await decodeImageBytesRgba(corruptPng, "image/png", {
    forceNoCanvas: false,
    canvasLoader: async () => null,
  });
  assert.equal(corruptRes.ok, false);
  assert.notEqual(corruptRes.reason, "UNSUPPORTED_FORMAT_WITHOUT_CANVAS");
  assert.match(corruptRes.reason, /PNG|截断|IEND/);

  const interlacedPng = Buffer.from(smallPng);
  interlacedPng[28] = 1; // Adam7 interlace = 1
  const interlacedRes = await decodeImageBytesRgba(interlacedPng, "image/png", {
    forceNoCanvas: false,
    canvasLoader: async () => null,
  });
  assert.equal(interlacedRes.ok, false);
  assert.notEqual(interlacedRes.reason, "UNSUPPORTED_FORMAT_WITHOUT_CANVAS");
  assert.match(interlacedRes.reason, /隔行扫描/);

  // P3-01: Out-of-bounds allowedPaletteIds ([9999]) safely falls back to 221-colour MARD pool
  const oobWb = buildSuperpixelWorkbench(
    new Uint8ClampedArray(8 * 24 * 8 * 24 * 4).map((_, i) =>
      i % 4 === 3 ? 255 : 40,
    ),
    8 * 24,
    8 * 24,
    8,
    8,
    { scanKind: "ironed_piece", allowedPaletteIds: [9999] },
  );
  assert.ok(
    oobWb.clusters.every(
      (c) => c.topCandidates.length > 0 && typeof c.topCandidates[0]?.code === "string",
    ),
  );
});

test("AC-02: verifyPhotometricCleanseGate accepts true photometric cleanse and rejects aspect/blank/shifted/redrawn images", () => {
  const cols = 12;
  const rows = 12;
  const gt = new Array(cols * rows).fill(-1);
  const f5 = paletteCodes.indexOf("F5");
  const h7 = paletteCodes.indexOf("H7");
  for (let y = 2; y < 10; y++) {
    for (let x = 2; x < 10; x++) {
      gt[y * cols + x] = x === 2 || x === 9 || y === 2 || y === 9 ? h7 : f5;
    }
  }
  const shadedPhoto = renderSyntheticPhoto({
    cols,
    rows,
    grid: gt,
    rightHalfShadowFactor: 0.72,
    pegboard: true,
  });
  const cleanPhoto = renderSyntheticPhoto({
    cols,
    rows,
    grid: gt,
    rightHalfShadowFactor: 1.0,
    pegboard: true,
  });

  // 1. Positive: exact geometry with shadow removed passes all 4 gates!
  const okGate = verifyPhotometricCleanseGate(
    shadedPhoto.rgba,
    shadedPhoto.width,
    shadedPhoto.height,
    cleanPhoto.rgba,
    cleanPhoto.width,
    cleanPhoto.height,
    cols,
    rows,
  );
  assert.equal(okGate.accepted, true, okGate.reason ?? "");
  assert.ok(okGate.edgeCorr >= 0.72);
  assert.ok(okGate.silhouetteIoU >= 0.85);

  // 2. Negative A: Wrong aspect ratio -> rejected
  const badAspect = verifyPhotometricCleanseGate(
    shadedPhoto.rgba,
    shadedPhoto.width,
    shadedPhoto.height,
    cleanPhoto.rgba,
    cleanPhoto.width,
    Math.round(cleanPhoto.height * 0.8),
    cols,
    rows,
  );
  assert.equal(badAspect.accepted, false);

  // 3. Negative B: Blank white output -> rejected
  const blankRgba = new Uint8ClampedArray(
    shadedPhoto.width * shadedPhoto.height * 4,
  ).fill(255);
  const badBlank = verifyPhotometricCleanseGate(
    shadedPhoto.rgba,
    shadedPhoto.width,
    shadedPhoto.height,
    blankRgba,
    shadedPhoto.width,
    shadedPhoto.height,
    cols,
    rows,
  );
  assert.equal(badBlank.accepted, false);

  // 4. Negative C: Redrawn / shifted motif (shifted by 4 cells) -> rejected
  const shiftedGt = new Array(cols * rows).fill(-1);
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 5; x++) {
      shiftedGt[y * cols + x] = f5;
    }
  }
  const redrawnPhoto = renderSyntheticPhoto({
    cols,
    rows,
    grid: shiftedGt,
    pegboard: true,
  });
  const badRedrawn = verifyPhotometricCleanseGate(
    shadedPhoto.rgba,
    shadedPhoto.width,
    shadedPhoto.height,
    redrawnPhoto.rgba,
    redrawnPhoto.width,
    redrawnPhoto.height,
    cols,
    rows,
  );
  assert.equal(badRedrawn.accepted, false);
});

test("AC-03 & AC-04: buildSuperpixelWorkbench preserves 2-bead accents, renders valid PNG, unifies split shadow, clears border clutter, and blocks wipeout/inversion", () => {
  const cols = 16;
  const rows = 16;
  const gt = new Array(cols * rows).fill(-1);
  const skinId = paletteCodes.indexOf("F15");
  const eyeId = paletteCodes.indexOf("H7");
  const whiteId = paletteCodes.indexOf("H1");
  const fingerClutterId = paletteCodes.indexOf("G8");

  // Main face [3..12, 3..12] in F15 skin, with 2-bead H7 left eye & 2-bead H1 highlight
  for (let y = 3; y <= 12; y++) {
    for (let x = 3; x <= 12; x++) {
      gt[y * cols + x] = skinId;
    }
  }
  gt[6 * cols + 5] = eyeId;
  gt[7 * cols + 5] = eyeId;
  gt[6 * cols + 10] = whiteId;
  gt[7 * cols + 10] = whiteId;

  // Border finger clutter touching bottom-left edge [0..1, 14..15]
  const clutterCells = [
    14 * cols + 0,
    14 * cols + 1,
    15 * cols + 0,
    15 * cols + 1,
  ];
  const gtClean = gt.slice(); // Ground truth has NO border finger!
  const photoGrid = gt.slice();
  for (const idx of clutterCells) photoGrid[idx] = fingerClutterId;

  // Heavy 28% step shadow on right half + warm cast
  const photo = renderSyntheticPhoto({
    cols,
    rows,
    grid: photoGrid,
    rightHalfShadowFactor: 0.72,
    warmCast: true,
    pegboard: false,
    bgRgb: [215, 218, 222],
  });

  const wb = buildSuperpixelWorkbench(
    photo.rgba,
    photo.width,
    photo.height,
    cols,
    rows,
    {
      scanKind: "ironed_piece",
      emptySensitivity: 50,
    },
  );

  assert.ok(wb.clusters.length >= 3 && wb.clusters.length <= 28);
  // 2-bead H7 eye must NOT be swallowed into the 96-bead skin cluster
  const eyeCluster = wb.clusters.find(
    (c) => c.cellIndices.includes(6 * cols + 5) && c.cellIndices.length <= 4,
  );
  assert.ok(eyeCluster, "2-bead high-contrast H7 eye must remain a separate cluster");
  assert.ok(
    eyeCluster.topCandidates.some((cand) => cand.code === "H7"),
    "eye cluster Top-5 candidates must include H7",
  );

  // Workbench rendered RGBA encodes cleanly to PNG and contains exact MARD RGB pixels
  const wbPng = encodePngRgba(
    wb.workbenchRgba,
    wb.workbenchWidth,
    wb.workbenchHeight,
  );
  const wbDecoded = decodePngRgba(wbPng);
  assert.equal(wbDecoded.width, wb.workbenchWidth);
  assert.equal(wbDecoded.height, wb.workbenchHeight);

  // Identify border clutter cluster vs interior face clusters
  const borderClutterClusters = wb.clusters
    .filter((c) => c.cellIndices.some((idx) => clutterCells.includes(idx)))
    .map((c) => c.clusterId);
  assert.ok(borderClutterClusters.length >= 1);

  const skinClusters = wb.clusters
    .filter((c) =>
      c.cellIndices.some((idx) => {
        const x = idx % cols;
        const y = Math.floor(idx / cols);
        return (
          x >= 3 &&
          x <= 12 &&
          y >= 3 &&
          y <= 12 &&
          gtClean[idx] === skinId
        );
      }),
    )
    .map((c) => c.clusterId);
  const highlightClusters = wb.clusters
    .filter((c) => c.cellIndices.includes(6 * cols + 10))
    .map((c) => c.clusterId);

  // Positive Step 4: Merge lit & shadowed skin clusters -> F15, clear border clutter -> EMPTY
  const applied = applyClusterDecisions(wb, {
    emptyClusterIds: borderClutterClusters,
    merges:
      skinClusters.length >= 2
        ? [{ clusterIds: skinClusters, mardCode: "F15", reason: "左右阴影同色皮肤" }]
        : [],
    assignments: [
      ...(skinClusters.length === 1
        ? [{ clusterId: skinClusters[0], mardCode: "F15" }]
        : []),
      { clusterId: eyeCluster.clusterId, mardCode: "H7" },
      ...(highlightClusters.length
        ? [{ clusterId: highlightClusters[0], mardCode: "H1" }]
        : []),
    ],
  });

  for (const idx of clutterCells) {
    assert.equal(applied.grid[idx], -1, "border finger clutter must be cleared");
  }
  let exactHits = 0;
  let totalTrueBeads = 0;
  for (let i = 0; i < cols * rows; i++) {
    if (gtClean[i] >= 0) {
      totalTrueBeads++;
      if (applied.grid[i] === gtClean[i]) exactHits++;
    }
  }
  const exactRate = exactHits / totalTrueBeads;
  assert.ok(
    exactRate >= 0.95,
    `expected >= 95% exact colour accuracy after shadow unification, got ${(exactRate * 100).toFixed(2)}%`,
  );

  // Negative Step 4: Malicious wipeout of interior main body + black-on-white inversion
  const mainInteriorId = skinClusters[0];
  const whiteClusterId = highlightClusters[0];
  const malicious = applyClusterDecisions(wb, {
    emptyClusterIds: [mainInteriorId], // interior non-border >35% body -> MUST BLOCK!
    assignments: whiteClusterId
      ? [{ clusterId: whiteClusterId, mardCode: "H7" }] // pure black on white highlight -> MUST BLOCK!
      : [],
  });
  assert.ok(
    malicious.blockedWipeoutClusterIds.includes(mainInteriorId),
    "anti-wipeout gate must block interior main body deletion",
  );
  assert.ok(
    malicious.grid.filter((v) => v >= 0).length >= 90,
    "interior beads must survive malicious emptyClusterIds",
  );
  if (whiteClusterId) {
    assert.ok(
      malicious.blockedInversionClusterIds.includes(whiteClusterId),
      "ΔLab sanity gate must block assigning H7 black to bright H1 cluster",
    );
    assert.notEqual(malicious.grid[6 * cols + 10], eyeId);
  }

  // Step 5 micro-tile window selector + composite renderer + patch guard
  const brokenGrid = applied.grid.slice();
  brokenGrid[6 * cols + 5] = -1; // missing eye bead pinhole
  const micro = selectMicroTileWindows({
    grid: brokenGrid,
    cols,
    rows,
    focusWindows: [{ colStart: 4, rowStart: 5, cols: 8, rows: 8, reason: "左眼缺口" }],
    manualEmptyCells: [0],
    manualAnchors: [{ cellIndex: 1, paletteId: eyeId }],
  });
  assert.ok(micro.windows.length >= 1 && micro.windows.length <= 2);
  assert.ok(micro.windows[0].cols <= 14 && micro.windows[0].rows <= 14);

  const compImg = renderMicroTileCompositeRgba({
    alignedRgba: wb.alignedRgba,
    alignedWidth: wb.alignedWidth,
    alignedHeight: wb.alignedHeight,
    grid: brokenGrid,
    cols,
    rows,
    window: micro.windows[0],
    suspectMask: micro.suspectMask,
    symmetry: { kind: "bilateral_x", axis: 0.5 },
    confirmedPaletteIds: applied.confirmedPaletteIds,
  });
  const compPng = encodePngRgba(compImg.rgba, compImg.width, compImg.height);
  assert.equal(decodePngRgba(compPng).width, compImg.width);

  const patched = applyMicroTilePatches({
    baseGrid: brokenGrid,
    cols,
    rows,
    window: micro.windows[0],
    patches: [
      { col: 6, row: 7, mardCode: "H7" }, // repairs brokenGrid[6*cols+5]
      { col: 1, row: 1, mardCode: "F15" }, // outside window & manualEmptyCell 0 -> ignored!
    ],
    allowedPaletteIds: applied.confirmedPaletteIds,
    manualEmptyCells: [0],
    manualAnchors: [{ cellIndex: 1, paletteId: eyeId }],
  });
  assert.equal(patched.grid[6 * cols + 5], eyeId);
  assert.equal(patched.grid[0], -1);
  assert.equal(patched.grid[1], eyeId);
});
