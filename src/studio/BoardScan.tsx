import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Popup } from "./common";
import {
  alignLatticePhase,
  assertBoardSize,
  buildPreselectedPalette,
  validBoardSize,
  computeHomography,
  extractBoardFeatures,
  reconcileVlmAndLatticeDims,
  resolveBoardGrid,
  warpBoardImage,
  isConvexClockwiseQuad,
  type AnchorCalibration,
  type BoardScanBackgroundType,
  type BoardScanKind,
  type BoardScanResult,
  type CellFeature,
  type QuadCorners,
} from "../algorithm/board-scan";
import { paletteCodes, paletteHex } from "../algorithm/color";
import { rotateRgba90Clockwise } from "../algorithm/image-rotate";
import { AI, callAI, canConfigureAI, currentAIService, onAIServiceChange } from "./AI";
import { GridSizeBar } from "./GridSizeBar";
import {
  OrthoGridCalibrator,
  ZERO_CALIBRATION,
  buildDualHierarchyGridPaths,
  calibrationCropPixels,
  isZeroCalibration,
  latticeToCalibration,
  type OrthoCalibration,
} from "./OrthoGridCalibrator";
import { PreselectedPaletteBar } from "./PreselectedPaletteBar";
import {
  gridFromRepairedImages,
  localRepair,
  repairFactsFrom,
  repairRequest,
  type RepairOutcome,
} from "./scan-repair-ai";
import { repairPromptFor, externalSpell } from "./prompt-registry";
import "./board-scan.css";

// Guided reverse-engineering of a photographed bead board.
//
// The scanner itself (src/algorithm/board-scan.ts) is pure maths and deliberately
// knows nothing about where the board is. Automatic corner detection exists but is
// only trustworthy on a clean top-down shot, and the bead pitch has a real 1x/2x
// ambiguity because a bead's hole and the gap between beads both read as dark
// minima. Rather than pretend either can be solved blind, this screen makes the
// user part of the loop: they place the four corners and pick the board size, and
// the algorithm then does the parts it is genuinely good at -- rectification,
// per-cell sampling, occupancy, shading flattening and palette mapping.

// Off-screen decode limit. A 12 MP phone photo is plenty; anything larger only
// costs memory and the warp never needs more.
const MAX_EDGE = 2400;

const SIZE_PRESETS: { label: string; w: number; h: number }[] = [
  { label: "29×29", w: 29, h: 29 },
  { label: "52×52", w: 52, h: 52 },
  { label: "50×50", w: 50, h: 50 },
  { label: "28×28", w: 28, h: 28 },
];

const SPEC_26 = "MARD · 2.6 mm";
const SPEC_5 = "MARD · 5 mm";

// 29×29, 28×28 and 58×58 (2×2 5mm spliced boards) are 5 mm pegboards;
// denser 52×52/50×50/78×78/104×104 presets are 2.6 mm.
function specForSize(w: number, h: number): string {
  return (w === 29 && h === 29) ||
    (w === 28 && h === 28) ||
    (w === 58 && h === 58)
    ? SPEC_5
    : SPEC_26;
}

// Downscale a data URL so the request body stays under the gateway's image
// limit. Returns the original URL when it already fits or cannot be decoded.
async function limitImageDataUrl(
  url: string,
  maxEdge = 1024,
): Promise<string> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("图片解码失败"));
    el.src = url;
  });
  if (Math.max(img.width, img.height) <= maxEdge) return url;
  const scale = maxEdge / Math.max(img.width, img.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return url;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

type Step = 1 | 2 | 3;

type VisionColor = {
  name?: string;
  hex?: string;
  mardCode?: string | null;
  weight?: number;
};

type VisionAnalysis = {
  subjectBox?: number[] | null;
  estimatedCols?: number | null;
  estimatedRows?: number | null;
  estimatedColorCount?: number | null;
  backgroundType?: string;
  lightingCast?: {
    kind?: string;
    aOffset?: number;
    bOffset?: number;
    note?: string;
  } | null;
  dominantColors?: VisionColor[];
  watermarkRegions?: (readonly [number, number, number, number])[];
  confidence?: number;
};

const CELL_PX = 24;

// Bilinear resample of a sub-rectangle [x0, x0+rw] x [y0, y0+rh] from a
// rectified buffer into an outW x outH RGBA buffer. Used to turn the locked
// lattice sub-rect into the canonical (cols * CELL_PX) x (rows * CELL_PX)
// image, so the Step 3 overlay and the canvas reference layer align 1:1 with
// the recovered grid even when the lattice had a sub-cell phase offset.
function resampleRectRgba(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  outW: number,
  outH: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = y0 + ((y + 0.5) / outH) * rh - 0.5;
    const cy = Math.max(0, Math.min(sh - 1, sy));
    const y1 = Math.floor(cy);
    const y2 = Math.min(sh - 1, y1 + 1);
    const ty = cy - y1;
    for (let x = 0; x < outW; x++) {
      const sx = x0 + ((x + 0.5) / outW) * rw - 0.5;
      const cx = Math.max(0, Math.min(sw - 1, sx));
      const x1 = Math.floor(cx);
      const x2 = Math.min(sw - 1, x1 + 1);
      const tx = cx - x1;
      const i00 = (y1 * sw + x1) * 4;
      const i10 = (y1 * sw + x2) * 4;
      const i01 = (y2 * sw + x1) * 4;
      const i11 = (y2 * sw + x2) * 4;
      const o = (y * outW + x) * 4;
      for (let c = 0; c < 4; c++) {
        out[o + c] =
          src[i00 + c] * (1 - tx) * (1 - ty) +
          src[i10 + c] * tx * (1 - ty) +
          src[i01 + c] * (1 - tx) * ty +
          src[i11 + c] * tx * ty;
      }
    }
  }
  return out;
}

function pixelsToDataUrl(px: {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}): string {
  const canvas = document.createElement("canvas");
  canvas.width = px.width;
  canvas.height = px.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(px.width, px.height);
  img.data.set(px.rgba);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}

function readFileAsDataUrl(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => signal.removeEventListener("abort", abort);
    reader.onabort = () => reject(signal.reason);
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("无法读取这张图片"));
    reader.readAsDataURL(file);
  });
}

async function loadImageFile(file: File, signal: AbortSignal) {
  if (!file.size || file.size > 32 * 1024 * 1024)
    throw Error("请使用不超过 32 MB 的照片");
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      signal.throwIfAborted();
      return toPixels(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close?.();
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    signal.throwIfAborted();
    return toPixels(img, img.naturalWidth, img.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Fit a decoded image into a 2D canvas, downscaling so the longest edge is at most
// MAX_EDGE. Returns the pixels plus the scale that was applied.
function toPixels(
  src: CanvasImageSource,
  srcW: number,
  srcH: number,
): { rgba: Uint8ClampedArray; width: number; height: number; scale: number } {
  if (!srcW || !srcH) throw Error("图片尺寸无效");
  const scale = Math.min(1, MAX_EDGE / Math.max(srcW, srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  ctx.drawImage(src, 0, 0, width, height);
  return {
    rgba: new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data),
    width,
    height,
    scale,
  };
}

// Default corner placement: inset 4% from the frame, which is a better starting
// guess than the exact border for a hand-held phone photo.
function defaultCorners(w: number, h: number): QuadCorners {
  const ix = w * 0.04;
  const iy = h * 0.04;
  return [
    { x: ix, y: iy },
    { x: w - ix, y: iy },
    { x: w - ix, y: h - iy },
    { x: ix, y: h - iy },
  ];
}

const CORNER_LABELS = ["左上", "右上", "右下", "左下"];

export function BoardScan({
  close,
  create,
  spec,
  initialSize,
  specLocked,
  stock = {},
}: {
  close: () => void;
  create: (
    grid: number[],
    w: number,
    h: number,
    ref: string | undefined,
    spec: string,
  ) => void;
  // Rescans inherit the original dimensions and stock specification.
  spec?: string;
  initialSize?: { w: number; h: number };
  specLocked?: boolean;
  stock?: Record<string, number>;
}) {
  const [step, setStep] = useState<Step>(1);
  const [pixels, setPixels] = useState<{
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
  } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [, setSvcTick] = useState(0);
  const [visionAnalysis, setVisionAnalysis] = useState<VisionAnalysis | null>(
    null,
  );
  const [repaired, setRepaired] = useState<RepairOutcome | null>(null);
  const [repairError, setRepairError] = useState("");
  const [copiedSpell, setCopiedSpell] = useState(false);
  const [externalBusy, setExternalBusy] = useState(false);

  const [cols, setCols] = useState(initialSize?.w ?? 29);
  const [rows, setRows] = useState(initialSize?.h ?? 29);
  const [sizeTouched, setSizeTouched] = useState(() => Boolean(initialSize));
  const sizeValid = validBoardSize(cols, rows);
  const [projectionFailed, setProjectionFailed] = useState(false);
  const [specChoice, setSpecChoice] = useState(
    () => spec ?? specForSize(cols, rows),
  );
  const [kind, setKind] = useState<BoardScanKind>("pegboard_wip");

  const [corners, setCorners] = useState<QuadCorners | null>(null);
  const validQuad = !!corners && isConvexClockwiseQuad(corners);
  const aligned = validQuad && !projectionFailed && sizeValid;
  const [dragging, setDragging] = useState<number | null>(null);
  const [loupe, setLoupe] = useState<{ x: number; y: number } | null>(null);
  const [step2View, setStep2View] = useState<"quad" | "ortho">("quad");
  const [calibration, setCalibration] =
    useState<OrthoCalibration>(ZERO_CALIBRATION);

  const [sensitivity, setSensitivity] = useState(50);
  const [shading, setShading] = useState(true);
  const [stockOnly, setStockOnly] = useState(false);
  const [limitColors, setLimitColors] = useState(false);
  const [emptySeeds, setEmptySeeds] = useState<number[]>([]);
  const [anchors, setAnchors] = useState<AnchorCalibration[]>([]);
  const [pickMode, setPickMode] = useState<
    "none" | "empty" | "color" | "inpaint"
  >("none");
  const [anchorColor, setAnchorColor] = useState("H1");
  const [repairKind, setRepairKind] = useState<"ai" | "local" | null>(null);
  const [showGridLines, setShowGridLines] = useState(true);
  const [confirmedPaletteIds, setConfirmedPaletteIds] = useState<number[]>([]);
  const [aiDefaultPaletteIds, setAiDefaultPaletteIds] = useState<number[]>([]);
  const [useConfirmedPalette, setUseConfirmedPalette] = useState(false);
  const [spotlightId, setSpotlightId] = useState<number | null>(null);
  const [manualInpaintRegions, setManualInpaintRegions] = useState<
    (readonly [number, number, number, number])[]
  >([]);
  const [draftInpaintBox, setDraftInpaintBox] = useState<
    readonly [number, number, number, number] | null
  >(null);
  const inpaintDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const [watermarkRepair, setWatermarkRepair] = useState(true);
  const [vlmReconcile, setVlmReconcile] = useState<{
    vlmCols: number;
    vlmRows: number;
    fineCols: number;
    fineRows: number;
    factor: number;
    usingFine: boolean;
  } | null>(null);
  const [cachedScan, setCachedScan] = useState<{
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
    features: CellFeature[];
    cols: number;
    rows: number;
  } | null>(null);
  const orthoCacheRef = useRef<{
    pixels: typeof pixels;
    corners: QuadCorners;
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
    url: string;
  } | null>(null);
  const activeTask = useRef<AbortController | null>(null);
  const scanGenRef = useRef(0);

  const invalidate = useCallback(() => {
    scanGenRef.current++;
    activeTask.current?.abort();
    activeTask.current = null;
    setBusy(false);
    setAnalyzing(false);
    setExternalBusy(false);
    setRepairError("");
  }, []);

  function beginTask() {
    invalidate();
    const generation = scanGenRef.current;
    const epoch = currentAIService().epoch;
    const ctrl = new AbortController();
    activeTask.current = ctrl;
    const live = () => activeTask.current === ctrl && !ctrl.signal.aborted &&
      scanGenRef.current === generation && currentAIService().epoch === epoch;
    return {
      signal: ctrl.signal,
      live,
      finish() {
        if (!live()) return;
        activeTask.current = null;
        setBusy(false);
        setAnalyzing(false);
        setExternalBusy(false);
      },
    };
  }

  useLayoutEffect(() => {
    const unsubscribe = onAIServiceChange((expired) => {
      invalidate();
      if (expired) setRepairError("AI 会话已失效，请重新连接");
      setSvcTick((t) => t + 1);
    });
    return () => {
      unsubscribe();
      scanGenRef.current++;
      activeTask.current?.abort();
    };
  }, [invalidate]);

  // The stock filter is available only when this specification has stock.
  const stockedIds = useMemo(() => {
    const ids: number[] = [];
    for (let i = 0; i < paletteHex.length && i < 4096; i++) {
      if ((stock[specChoice + "/" + paletteCodes[i]] ?? 0) > 0) ids.push(i);
    }
    return ids.length ? ids : undefined;
  }, [stock, specChoice]);

  const [result, setResult] = useState<BoardScanResult | null>(null);
  const [warpedUrl, setWarpedUrl] = useState("");
  const [overlay, setOverlay] = useState<
    "overlay" | "calibrate" | "compare" | "warped" | "grid"
  >("overlay");
  const [overlayOpacity, setOverlayOpacity] = useState(65);
  const [holdOriginal, setHoldOriginal] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const getOrthoBase = useCallback(() => {
    if (!pixels || !corners || !isConvexClockwiseQuad(corners)) return null;
    const cached = orthoCacheRef.current;
    if (cached && cached.pixels === pixels && cached.corners === corners) {
      return cached;
    }
    const spanX = Math.max(
      Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y),
      Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y),
    );
    const spanY = Math.max(
      Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y),
      Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y),
    );
    const scale = Math.min(1, 1280 / Math.max(1, spanX, spanY));
    const workW = Math.max(64, Math.round(spanX * scale));
    const workH = Math.max(64, Math.round(spanY * scale));
    const H = computeHomography(workW, workH, corners);
    const warped = warpBoardImage(
      pixels.rgba,
      pixels.width,
      pixels.height,
      workW,
      workH,
      H,
      1,
    );
    const url = pixelsToDataUrl(warped);
    const entry = {
      pixels,
      corners,
      rgba: warped.rgba,
      width: warped.width,
      height: warped.height,
      url,
    };
    orthoCacheRef.current = entry;
    return entry;
  }, [pixels, corners]);

  // --- step 1: pick a photo ------------------------------------------------
  async function pick(file: File | undefined) {
    if (!file) return;
    const task = beginTask();
    setError("");
    setBusy(true);
    try {
      const px = await loadImageFile(file, task.signal);
      if (!task.live()) return;
      orthoCacheRef.current = null;
      setPixels({ rgba: px.rgba, width: px.width, height: px.height });
      setCorners(defaultCorners(px.width, px.height));
      setStep2View("quad");
      setCalibration(ZERO_CALIBRATION);
      setResult(null);
      setCachedScan(null);
      setWarpedUrl("");
      setVisionAnalysis(null);
      setVlmReconcile(null);
      setConfirmedPaletteIds([]);
      setAiDefaultPaletteIds([]);
      setUseConfirmedPalette(false);
      setSpotlightId(null);
      setManualInpaintRegions([]);
      setDraftInpaintBox(null);
      setOverlay("overlay");
      if (sizeValid) setStep(2);
    } catch (err) {
      if (task.live()) setError(err instanceof Error ? err.message : "无法读取这张图片");
    } finally {
      task.finish();
    }
  }

  // --- step 2: draw the photo, the quad and the magnifier ------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (step !== 2 || step2View !== "quad" || !canvas || !pixels) return;
    const { width, height, rgba } = pixels;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    image.data.set(rgba);
    ctx.putImageData(image, 0, 0);
    setProjectionFailed(false);
    if (!corners) return;
    const drawHandles = () => {
      ctx.save();
      ctx.fillStyle = "#00ffd6";
      ctx.strokeStyle = "#12453b";
      ctx.lineWidth = Math.max(1, width / 400);
      for (const { x, y } of corners) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(4, width / 64), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    };
    if (!validQuad || !sizeValid) return drawHandles();

    // Perspective grid preview: draw every cell line + 5-cell major lines +
    // batched sampling centres up to 128×128 so 78×78 spliced boards align
    // per-bead in real time without vanishing above 4000 cells.
    ctx.save();
    try {
      const H = computeHomography(cols, rows, corners);
      const project = (u: number, v: number) => {
        const den = H[6] * u + H[7] * v + H[8];
        const x = (H[0] * u + H[1] * v + H[2]) / den;
        const y = (H[3] * u + H[4] * v + H[5]) / den;
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error("投影无效");
        return { x, y };
      };
      const u0 = (calibration.left / 100) * cols;
      const u1 = ((100 - calibration.right) / 100) * cols;
      const v0 = (calibration.top / 100) * rows;
      const v1 = ((100 - calibration.bottom) / 100) * rows;
      const spanU = Math.max(0.01, u1 - u0);
      const spanV = Math.max(0.01, v1 - v0);

      const quadSpanX = Math.max(
        Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y),
        Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y),
      );
      const quadSpanY = Math.max(
        Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y),
        Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y),
      );
      const cellPxX = quadSpanX / Math.max(1, cols);
      const cellPxY = quadSpanY / Math.max(1, rows);
      const stepX = cellPxX >= 4 ? 1 : Math.max(1, Math.ceil(cols / 64));
      const stepY = cellPxY >= 4 ? 1 : Math.max(1, Math.ceil(rows / 64));

      ctx.strokeStyle = "rgba(0, 255, 214, 0.24)";
      ctx.lineWidth = Math.max(1, Math.round(width / 1500));
      ctx.beginPath();
      for (let i = 0; i <= cols; i += stepX) {
        if (i % 5 === 0) continue;
        const u = u0 + (spanU * i) / cols;
        const a = project(u, v0);
        const b = project(u, v1);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      for (let j = 0; j <= rows; j += stepY) {
        if (j % 5 === 0) continue;
        const v = v0 + (spanV * j) / rows;
        const a = project(u0, v);
        const b = project(u1, v);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();

      ctx.strokeStyle = "rgba(0, 255, 214, 0.56)";
      ctx.lineWidth = Math.max(1.2, Math.round(width / 1000));
      ctx.beginPath();
      for (let i = 0; i <= cols; i += 5) {
        const u = u0 + (spanU * i) / cols;
        const a = project(u, v0);
        const b = project(u, v1);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      for (let j = 0; j <= rows; j += 5) {
        const v = v0 + (spanV * j) / rows;
        const a = project(u0, v);
        const b = project(u1, v);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();

      if (cols * rows <= 16384 && Math.min(cellPxX, cellPxY) >= 4.2) {
        ctx.fillStyle = "rgba(0, 255, 214, 0.78)";
        const dotR = Math.max(1, Math.round(width / 960));
        const dotD = dotR * 2;
        ctx.beginPath();
        for (let j = 0; j < rows; j++) {
          const v = v0 + (spanV * (j + 0.5)) / rows;
          for (let i = 0; i < cols; i++) {
            const u = u0 + (spanU * (i + 0.5)) / cols;
            const c = project(u, v);
            ctx.rect(c.x - dotR, c.y - dotR, dotD, dotD);
          }
        }
        ctx.fill();
      }
    } catch {
      ctx.putImageData(image, 0, 0);
      setProjectionFailed(true);
      return drawHandles();
    } finally {
      ctx.restore();
    }

    // Quad outline and corner handles.
    ctx.save();
    ctx.strokeStyle = "#00ffd6";
    ctx.lineWidth = Math.max(2, Math.round(width / 400));
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
    drawHandles();
  }, [
    step,
    step2View,
    pixels,
    corners,
    cols,
    rows,
    calibration,
    validQuad,
    sizeValid,
  ]);

  // Hero art: bead centred on the hole ring, so the magnifier shows the same
  // structure the classifier keys on.
  function paintLoupe(ctx: CanvasRenderingContext2D, size: number) {
    if (!pixels || !loupe) return;
    const zoom = 6;
    const half = size / (2 * zoom);
    ctx.save();
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = false;
    const src = pixels;
    const sx = loupe.x - half;
    const sy = loupe.y - half;
    // Blit from an offscreen buffer built from the raw pixels.
    const buf = document.createElement("canvas");
    buf.width = src.width;
    buf.height = src.height;
    const bctx = buf.getContext("2d");
    if (bctx) {
      const img = bctx.createImageData(src.width, src.height);
      img.data.set(src.rgba);
      bctx.putImageData(img, 0, 0);
      ctx.drawImage(
        buf,
        Math.max(0, sx),
        Math.max(0, sy),
        half * 2,
        half * 2,
        0,
        0,
        size,
        size,
      );
    }
    // Crosshair
    ctx.strokeStyle = "rgba(0,255,214,0.9)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();
    ctx.restore();
  }

  const loupeRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = loupeRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (ctx) paintLoupe(ctx, c.width);
    // paintLoupe reads the latest pixels/loupe from closure on each render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loupe, pixels]);

  // Pointer -> image coordinates.
  const toImage = useCallback(
    (e: React.PointerEvent) => {
      const canvas = canvasRef.current;
      if (!canvas || !pixels) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / rect.width) * pixels.width,
        y: ((e.clientY - rect.top) / rect.height) * pixels.height,
      };
    },
    [pixels],
  );

  function onPointerDown(e: React.PointerEvent) {
    if (!corners) return;
    const p = toImage(e);
    // Pick the nearest corner within a generous radius: touch targets have to stay
    // usable at phone size, where the canvas is far smaller than the source image.
    const reach = Math.max(pixels?.width ?? 0, pixels?.height ?? 0) * 0.09;
    let best = -1;
    let bestD = reach;
    corners.forEach((c, i) => {
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best >= 0) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(best);
      setLoupe(p);
    }
  }

  function onPointerMove(e: React.PointerEvent) {
    const p = toImage(e);
    if (dragging === null || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    invalidate();
    setError("");
    setVisionAnalysis(null);
    setVlmReconcile(null);
    setCalibration(ZERO_CALIBRATION);
    setLoupe(p);
    setCorners((prev) => {
      if (!prev) return prev;
      const next: QuadCorners = [prev[0], prev[1], prev[2], prev[3]];
      const moved = [...next] as { x: number; y: number }[];
      moved[dragging] = { x: p.x, y: p.y };
      return [moved[0], moved[1], moved[2], moved[3]] as QuadCorners;
    });
  }

  function onPointerUp() {
    setDragging(null);
    setLoupe(null);
  }

  // Rotate the decoded pixels clockwise and re-centre the corner handles for the
  // new dimensions. A phone shot held sideways lands 90° off often enough that
  // dragging four corners by hand is otherwise the main reason people give up.
  function rotatePhoto() {
    if (!pixels) return;
    invalidate();
    orthoCacheRef.current = null;
    const next = rotateRgba90Clockwise(
      pixels.rgba,
      pixels.width,
      pixels.height,
    );
    setPixels(next);
    setCorners(defaultCorners(next.width, next.height));
    setStep2View("quad");
    setCalibration(ZERO_CALIBRATION);
    setResult(null);
    setWarpedUrl("");
    setCachedScan(null);
    setVisionAnalysis(null);
    setVlmReconcile(null);
    setConfirmedPaletteIds([]);
    setAiDefaultPaletteIds([]);
    setUseConfirmedPalette(false);
    setSpotlightId(null);
    setManualInpaintRegions([]);
    setDraftInpaintBox(null);
    setEmptySeeds([]);
    setAnchors([]);
    setPickMode("none");
    setRepaired(null);
    setRepairKind(null);
    setRepairError("");
  }

  // --- step 3: rectified preview -------------------------------------------
  const featureExtractKeyRef = useRef("");
  const mergedWatermarkRegions = useMemo(
    () => [
      ...(visionAnalysis?.watermarkRegions ?? []),
      ...manualInpaintRegions,
    ],
    [visionAnalysis, manualInpaintRegions],
  );

  function watermarkFeatureKey(
    regions: readonly (readonly [number, number, number, number])[],
    repairOn: boolean,
  ): string {
    if (!repairOn || !regions.length) return "none";
    return regions.map((r) => r.map((v) => v.toFixed(4)).join(",")).join("|");
  }

  function scanOptions(
    vision: VisionAnalysis | null,
    extra: {
      preselectedIds?: readonly number[];
      regions?: readonly (readonly [number, number, number, number])[];
      inpaint?: boolean;
    } = {},
  ) {
    const bg = vision?.backgroundType;
    const backgroundType: BoardScanBackgroundType | undefined =
      bg === "pegboard" || bg === "grid_mat" || bg === "plain"
        ? bg
        : undefined;
    const box = vision?.subjectBox;
    const subjectBox =
      box && box.length === 4
        ? ([box[0], box[1], box[2], box[3]] as [
            number,
            number,
            number,
            number,
          ])
        : undefined;
    const cast = vision?.lightingCast;
    const regions =
      extra.regions ??
      (vision?.watermarkRegions?.length ? vision.watermarkRegions : undefined);
    return {
      scanKind: kind,
      emptySensitivity: sensitivity,
      shadingCompensation: shading,
      allowedPaletteIds: allowed,
      preselectedPaletteIds: extra.preselectedIds,
      estimatedColorCount: vision?.estimatedColorCount ?? undefined,
      watermarkInpaint: extra.inpaint ?? watermarkRepair,
      maxColors,
      backgroundType,
      watermarkRegions: regions?.length ? regions : undefined,
      dominantColors: vision?.dominantColors?.length
        ? vision.dominantColors.map((c) => ({
            hex: c.hex,
            mardCode: c.mardCode ?? undefined,
            weight: c.weight,
          }))
        : undefined,
      subjectBox,
      lightingCast: cast
        ? {
            kind: cast.kind,
            aOffset: cast.aOffset,
            bOffset: cast.bOffset,
            note: cast.note,
          }
        : undefined,
      autoWhiteBalance: Boolean(vision) || kind === "ironed_piece",
    };
  }

  function computeScan(
    targetCols: number,
    targetRows: number,
    vision: VisionAnalysis | null,
    cal: OrthoCalibration = calibration,
    regionsOverride?: readonly (readonly [number, number, number, number])[],
    preselectedOverride?: readonly number[],
  ) {
    assertBoardSize(targetCols, targetRows);
    if (!pixels || !corners) throw new Error("请先上传照片");
    if (!isConvexClockwiseQuad(corners)) {
      throw new Error(
        "四角顺序不对或四边形自交，请按左上、右上、右下、左下重放。",
      );
    }
    const activeRegions =
      regionsOverride ??
      [...(vision?.watermarkRegions ?? []), ...manualInpaintRegions];
    const extractOpts =
      watermarkRepair && activeRegions.length
        ? { watermarkRegions: activeRegions }
        : undefined;

    let render: { rgba: Uint8ClampedArray; width: number; height: number };
    let features: CellFeature[];

    if (!isZeroCalibration(cal)) {
      const ortho = getOrthoBase();
      if (!ortho) throw new Error("无法生成正视角底图");
      const crop = calibrationCropPixels(cal, ortho.width, ortho.height);
      const outW = targetCols * CELL_PX;
      const outH = targetRows * CELL_PX;
      const rgba = resampleRectRgba(
        ortho.rgba,
        ortho.width,
        ortho.height,
        crop.x0,
        crop.y0,
        crop.rw,
        crop.rh,
        outW,
        outH,
      );
      render = { rgba, width: outW, height: outH };
      features = extractBoardFeatures(
        render.rgba,
        targetCols,
        targetRows,
        CELL_PX,
        undefined,
        undefined,
        undefined,
        extractOpts,
      );
    } else {
      const H = computeHomography(targetCols, targetRows, corners);
      const warped = warpBoardImage(
        pixels.rgba,
        pixels.width,
        pixels.height,
        targetCols,
        targetRows,
        H,
        CELL_PX,
      );
      const box = vision?.subjectBox;
      const subjectBox =
        box && box.length === 4
          ? ([box[0], box[1], box[2], box[3]] as [
              number,
              number,
              number,
              number,
            ])
          : undefined;
      render = {
        rgba: warped.rgba,
        width: warped.width,
        height: warped.height,
      };
      if (kind === "ironed_piece") {
        const locked = alignLatticePhase(
          warped.rgba,
          warped.width,
          warped.height,
          {
            expectedCols: targetCols,
            expectedRows: targetRows,
            scanKind: kind,
            subjectBox,
            ignoreRegions: activeRegions.length ? activeRegions : undefined,
          },
        );
        if (
          locked.cols === targetCols &&
          locked.rows === targetRows &&
          locked.confidence > 0.15
        ) {
          const sx = locked.phaseX;
          const sy = locked.phaseY;
          const rw = targetCols * locked.pitchX;
          const rh = targetRows * locked.pitchY;
          const needsResample =
            Math.abs(sx) > 0.5 ||
            Math.abs(sy) > 0.5 ||
            Math.abs(rw - warped.width) > 0.5 ||
            Math.abs(rh - warped.height) > 0.5 ||
            Math.abs(locked.pitchX - CELL_PX) > 0.5 ||
            Math.abs(locked.pitchY - CELL_PX) > 0.5;
          if (needsResample) {
            const outW = targetCols * CELL_PX;
            const outH = targetRows * CELL_PX;
            const rgba = resampleRectRgba(
              warped.rgba,
              warped.width,
              warped.height,
              sx,
              sy,
              rw,
              rh,
              outW,
              outH,
            );
            render = { rgba, width: outW, height: outH };
            features = extractBoardFeatures(
              render.rgba,
              targetCols,
              targetRows,
              CELL_PX,
              undefined,
              undefined,
              undefined,
              extractOpts,
            );
          } else {
            features = extractBoardFeatures(
              warped.rgba,
              targetCols,
              targetRows,
              CELL_PX,
              locked,
              warped.width,
              warped.height,
              extractOpts,
            );
          }
        } else {
          features = extractBoardFeatures(
            warped.rgba,
            targetCols,
            targetRows,
            CELL_PX,
            undefined,
            undefined,
            undefined,
            extractOpts,
          );
        }
      } else {
        features = extractBoardFeatures(
          warped.rgba,
          targetCols,
          targetRows,
          CELL_PX,
          undefined,
          undefined,
          undefined,
          extractOpts,
        );
      }
    }

    const baseOpts = scanOptions(vision, {
      regions: activeRegions,
      preselectedIds: preselectedOverride,
    });
    const res = resolveBoardGrid(features, targetCols, targetRows, baseOpts);
    const canvas = document.createElement("canvas");
    canvas.width = render.width;
    canvas.height = render.height;
    const ctx = canvas.getContext("2d");
    let url = "";
    if (ctx) {
      const img = ctx.createImageData(render.width, render.height);
      img.data.set(render.rgba);
      ctx.putImageData(img, 0, 0);
      url = canvas.toDataURL("image/png");
    }
    return { render, features, result: res, warpedUrl: url };
  }

  function applyScan(
    targetCols: number,
    targetRows: number,
    vision: VisionAnalysis | null,
    goStep3: boolean,
    opts: {
      cal?: OrthoCalibration;
      autoPreselectPalette?: boolean;
      keepManualRegions?: boolean;
    } = {},
  ) {
    try {
      const cal = opts.cal ?? calibration;
      const keptRegions = opts.keepManualRegions ? manualInpaintRegions : [];
      const activeRegions = [
        ...(vision?.watermarkRegions ?? []),
        ...keptRegions,
      ];
      let nextPreselected =
        useConfirmedPalette && confirmedPaletteIds.length
          ? confirmedPaletteIds
          : undefined;
      const next = computeScan(
        targetCols,
        targetRows,
        vision,
        cal,
        activeRegions,
        opts.autoPreselectPalette ? undefined : nextPreselected,
      );
      let finalResult = next.result;
      if (opts.autoPreselectPalette) {
        const autoIds = buildPreselectedPalette(
          next.features,
          targetCols,
          targetRows,
          scanOptions(vision, { regions: activeRegions }),
        );
        setAiDefaultPaletteIds(autoIds);
        setConfirmedPaletteIds(autoIds);
        const enableAuto = autoIds.length > 0;
        setUseConfirmedPalette(enableAuto);
        if (enableAuto) {
          nextPreselected = autoIds;
          finalResult = resolveBoardGrid(
            next.features,
            targetCols,
            targetRows,
            scanOptions(vision, {
              regions: activeRegions,
              preselectedIds: autoIds,
            }),
          );
        }
      }
      setCols(targetCols);
      setRows(targetRows);
      setEmptySeeds([]);
      setAnchors([]);
      setSpotlightId(null);
      if (!opts.keepManualRegions) {
        setManualInpaintRegions([]);
        setDraftInpaintBox(null);
      }
      setPickMode("none");
      setRepaired(null);
      setRepairKind(null);
      setRepairError("");
      featureExtractKeyRef.current = watermarkFeatureKey(
        activeRegions,
        watermarkRepair,
      );
      setCachedScan({
        rgba: next.render.rgba,
        width: next.render.width,
        height: next.render.height,
        features: next.features,
        cols: targetCols,
        rows: targetRows,
      });
      setResult(finalResult);
      setWarpedUrl(next.warpedUrl);
      if (goStep3) setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "识别失败");
    }
  }

  function runScan() {
    if (!pixels || !corners || !aligned) return;
    invalidate();
    setError("");
    setBusy(true);
    try {
      applyScan(cols, rows, visionAnalysis, true);
    } finally {
      setBusy(false);
    }
  }

  function commitGridSize(
    nextCols: number,
    nextRows: number,
    options?: { fromPreset?: boolean },
  ) {
    const clampedCols = Math.max(4, Math.min(128, Math.round(nextCols)));
    const clampedRows = Math.max(4, Math.min(128, Math.round(nextRows)));
    setSizeTouched(true);
    if (options?.fromPreset && !specLocked) {
      setSpecChoice(specForSize(clampedCols, clampedRows));
    }
    if (clampedCols === cols && clampedRows === rows) return;
    invalidate();
    if (step !== 3) {
      setCols(clampedCols);
      setRows(clampedRows);
      return;
    }
    setError("");
    setBusy(true);
    try {
      applyScan(clampedCols, clampedRows, visionAnalysis, true, {
        keepManualRegions: true,
      });
    } finally {
      setBusy(false);
    }
  }

  function commitOrthoCalibration(nextCal: OrthoCalibration) {
    setCalibration(nextCal);
    if (step !== 3) return;
    invalidate();
    setError("");
    setBusy(true);
    try {
      applyScan(cols, rows, visionAnalysis, true, {
        cal: nextCal,
        keepManualRegions: true,
      });
    } finally {
      setBusy(false);
    }
  }

  // Estimate the true lattice count from the current rectified quad using the
  // phase-locking solver, so a wrong initial guess can be corrected offline.
  function autoLockSize(snapCalibration = false) {
    if (!pixels || !corners) return;
    invalidate();
    setError("");
    setBusy(true);
    try {
      const ortho = getOrthoBase();
      if (!ortho) {
        throw new Error(
          "四角顺序不对或四边形自交，请按左上、右上、右下、左下重放。",
        );
      }
      const crop = isZeroCalibration(calibration)
        ? { x0: 0, y0: 0, rw: ortho.width, rh: ortho.height }
        : calibrationCropPixels(calibration, ortho.width, ortho.height);
      const probeW = Math.max(32, Math.round(crop.rw));
      const probeH = Math.max(32, Math.round(crop.rh));
      const probeRgba = isZeroCalibration(calibration)
        ? ortho.rgba
        : resampleRectRgba(
            ortho.rgba,
            ortho.width,
            ortho.height,
            crop.x0,
            crop.y0,
            crop.rw,
            crop.rh,
            probeW,
            probeH,
          );
      const box = visionAnalysis?.subjectBox;
      const lattice = alignLatticePhase(probeRgba, probeW, probeH, {
        minCols: 4,
        maxCols: 128,
        scanKind: kind,
        subjectBox:
          box && box.length === 4
            ? ([box[0], box[1], box[2], box[3]] as [
                number,
                number,
                number,
                number,
              ])
            : undefined,
        ignoreRegions: mergedWatermarkRegions.length
          ? mergedWatermarkRegions
          : undefined,
      });
      if (
        lattice.confidence > 0.05 &&
        validBoardSize(lattice.cols, lattice.rows)
      ) {
        setSizeTouched(true);
        const nextCal =
          snapCalibration && isZeroCalibration(calibration)
            ? latticeToCalibration(lattice, probeW, probeH)
            : calibration;
        if (nextCal !== calibration) setCalibration(nextCal);
        if (step === 3) {
          applyScan(lattice.cols, lattice.rows, visionAnalysis, true, {
            cal: nextCal,
            keepManualRegions: true,
          });
        } else {
          setCols(lattice.cols);
          setRows(lattice.rows);
        }
      } else {
        setError(
          "自动锁相未找到清晰周期，请直接输入或拖动网格微调，或连接 AI 后点击「AI 智能识别」。",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "自动锁相失败");
    } finally {
      setBusy(false);
    }
  }

  async function runAnalyze() {
    if (!pixels || !aligned || analyzing) return;
    const svc = currentAIService();
    if (!svc.connected) {
      setRepairError(
        "尚未连接 AI 服务。请点击上方「配置 AI 服务」，或直接使用本机自动锁相识别。",
      );
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        "将向 " +
          svc.name +
          " 发送当前实拍照片进行视觉分析（识别行列格数、水印区域与本征色盘），可能产生费用。确认调用？",
      )
    )
      return;
    const task = beginTask();
    setAnalyzing(true);
    setError("");
    try {
      let image = "";
      let probeRgba: Uint8ClampedArray | null = null;
      let probeW = 0;
      let probeH = 0;
      if (corners && isConvexClockwiseQuad(corners)) {
        try {
          const ortho = getOrthoBase();
          if (ortho) {
            if (!isZeroCalibration(calibration)) {
              const crop = calibrationCropPixels(
                calibration,
                ortho.width,
                ortho.height,
              );
              probeW = Math.max(64, Math.round(crop.rw));
              probeH = Math.max(64, Math.round(crop.rh));
              probeRgba = resampleRectRgba(
                ortho.rgba,
                ortho.width,
                ortho.height,
                crop.x0,
                crop.y0,
                crop.rw,
                crop.rh,
                probeW,
                probeH,
              );
              image = pixelsToDataUrl({
                rgba: probeRgba,
                width: probeW,
                height: probeH,
              });
            } else {
              probeRgba = ortho.rgba;
              probeW = ortho.width;
              probeH = ortho.height;
              image = ortho.url;
            }
          }
        } catch {
          image = "";
        }
      }
      if (!image) {
        try {
          image = await limitImageDataUrl(pixelsToDataUrl(pixels), 1280);
        } catch {
          image = pixelsToDataUrl(pixels);
        }
      }
      if (!task.live()) return;
      const out = await callAI(
        "analyze",
        {
          image,
          scanKind: kind,
          ...(sizeTouched ? { hintCols: cols, hintRows: rows } : {}),
          confirm: true,
        },
        task.signal,
        pinnedEpoch,
      );
      if (!task.live()) return;
      const analysis = (out as { analysis?: VisionAnalysis }).analysis ?? null;
      if (!analysis) throw Error("AI 未返回有效的分析结果");
      setVisionAnalysis(analysis);
      const rawVlmCols =
        analysis.estimatedCols &&
        Number.isInteger(analysis.estimatedCols) &&
        analysis.estimatedCols >= 4 &&
        analysis.estimatedCols <= 128
          ? analysis.estimatedCols
          : cols;
      const rawVlmRows =
        analysis.estimatedRows &&
        Number.isInteger(analysis.estimatedRows) &&
        analysis.estimatedRows >= 4 &&
        analysis.estimatedRows <= 128
          ? analysis.estimatedRows
          : rows;

      let nextCols = rawVlmCols;
      let nextRows = rawVlmRows;
      if (probeRgba && probeW >= 32 && probeH >= 32) {
        const box = analysis.subjectBox;
        const reconciled = reconcileVlmAndLatticeDims({
          vlmCols: rawVlmCols,
          vlmRows: rawVlmRows,
          rgba: probeRgba,
          width: probeW,
          height: probeH,
          scanKind: kind,
          subjectBox:
            box && box.length === 4
              ? ([box[0], box[1], box[2], box[3]] as [
                  number,
                  number,
                  number,
                  number,
                ])
              : undefined,
          ignoreRegions: analysis.watermarkRegions,
        });
        if (reconciled.subdivFactor !== null) {
          nextCols = reconciled.cols;
          nextRows = reconciled.rows;
          setVlmReconcile({
            vlmCols: rawVlmCols,
            vlmRows: rawVlmRows,
            fineCols: reconciled.cols,
            fineRows: reconciled.rows,
            factor: reconciled.subdivFactor,
            usingFine: true,
          });
        } else {
          setVlmReconcile(null);
        }
      } else {
        setVlmReconcile(null);
      }

      const shouldAutoPreselect = Boolean(
        analysis.dominantColors?.length || analysis.estimatedColorCount,
      );
      applyScan(nextCols, nextRows, analysis, true, {
        autoPreselectPalette: shouldAutoPreselect,
        keepManualRegions: step === 3,
      });
    } catch (e) {
      if (task.live()) setRepairError(e instanceof Error ? e.message : "AI 视觉分析失败");
    } finally {
      task.finish();
    }
  }

  const retune = useCallback(() => {
    invalidate();
    setRepaired(null);
    setRepairKind(null);
  }, [invalidate]);
  const allowed = stockOnly ? stockedIds : undefined;
  const activePoolIds =
    useConfirmedPalette && confirmedPaletteIds.length
      ? confirmedPaletteIds
      : undefined;
  const effectiveRepairAllowed = useMemo(() => {
    if (allowed && activePoolIds) {
      const inter = activePoolIds.filter((id) => allowed.includes(id));
      return inter.length ? inter : allowed;
    }
    return allowed ?? (activePoolIds ? [...activePoolIds] : undefined);
  }, [allowed, activePoolIds]);
  const stockKey = allowed?.join(",");
  const latestAllowed = useRef(allowed);
  useLayoutEffect(() => {
    if (latestAllowed.current?.join(",") !== stockKey) retune();
    latestAllowed.current = allowed;
  }, [allowed, stockKey, retune]);
  const maxColors = limitColors ? 12 : undefined;

  // Re-resolve instantly from cached CellFeature[] when Step 3 tuning controls change.
  useEffect(() => {
    if (
      step !== 3 ||
      !cachedScan ||
      cachedScan.cols !== cols ||
      cachedScan.rows !== rows
    )
      return;
    try {
      let features = cachedScan.features;
      const wmKey = watermarkFeatureKey(
        mergedWatermarkRegions,
        watermarkRepair,
      );
      if (wmKey !== featureExtractKeyRef.current) {
        featureExtractKeyRef.current = wmKey;
        features = extractBoardFeatures(
          cachedScan.rgba,
          cols,
          rows,
          CELL_PX,
          undefined,
          cachedScan.width,
          cachedScan.height,
          watermarkRepair && mergedWatermarkRegions.length
            ? { watermarkRegions: mergedWatermarkRegions }
            : undefined,
        );
        cachedScan.features = features;
      }
      setResult(
        resolveBoardGrid(features, cols, rows, {
          ...scanOptions(visionAnalysis, {
            preselectedIds: activePoolIds,
            regions: mergedWatermarkRegions,
            inpaint: watermarkRepair,
          }),
          emptySeedCells: emptySeeds.length ? emptySeeds : undefined,
          anchors: anchors.length ? anchors : undefined,
        }),
      );
    } catch (err) {
      setRepairError(err instanceof Error ? err.message : "重新识别失败");
    }
  }, [
    step,
    cachedScan,
    cols,
    rows,
    kind,
    sensitivity,
    emptySeeds,
    anchors,
    shading,
    stockOnly,
    stockedIds,
    limitColors,
    visionAnalysis,
    useConfirmedPalette,
    confirmedPaletteIds,
    mergedWatermarkRegions,
    watermarkRepair,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  // Only explicit tuning changes discard a repaired candidate.
  const previewGrid = repaired?.grid ?? result?.grid ?? null;
  const previewCells = sizeValid && previewGrid?.length === cols * rows ? previewGrid : null;

  const countsByColor = useMemo(() => {
    const m = new Map<number, number>();
    if (!previewCells) return m;
    for (const v of previewCells) {
      if (v >= 0) m.set(v, (m.get(v) ?? 0) + 1);
    }
    return m;
  }, [previewCells]);

  const overlayGridPaths = useMemo(
    () => buildDualHierarchyGridPaths(cols, rows),
    [cols, rows],
  );

  const occupied = useMemo(() => {
    if (repaired) {
      let n = 0;
      for (const v of repaired.grid) if (v >= 0) n++;
      return n;
    }
    if (!result) return 0;
    let n = 0;
    for (let i = 0; i < result.occupied.length; i++) n += result.occupied[i];
    return n;
  }, [result, repaired]);

  const lowConf = repaired ? 0 : (result?.lowConfidenceCells.length ?? 0);
  const colorsUsed = useMemo(
    () => (previewCells ? new Set(previewCells.filter((v) => v >= 0)).size : 0),
    [previewCells],
  );

  // --- AI repair -----------------------------------------------------------
  //
  // Only offered once the user has a draft to compare against, and only when the
  // local AI bridge is reachable. The model gets the rectified photo plus the
  // prompt built from the *current* reading, so it repairs this chart rather
  // than redrawing the subject.
  //
  // Three deliberate choices here:
  //
  //   1. The prompt comes from `prompt-registry`, not from a literal, so it is
  //      unit-tested and adapts to board size, fill ratio and board kind.
  //   2. Two samples are requested and the better `craftScore` wins. A single
  //      draw fails unpredictably (same prompt, different result), and asking the
  //      user to retry by hand is worse than sampling twice.
  //   3. A failed call still yields a draft: `localRepair` runs instead. The
  //      photo-to-chart feature must not depend on the network to produce
  //      something the user can build.
  function candidateError(grid: readonly number[]) {
    if (!sizeValid || grid.length !== cols * rows) return "格数与尺寸不一致，请重新识别";
    const ids = new Set(grid.filter((id) => id >= 0));
    if (maxColors && ids.size > maxColors) return "颜色超过限色上限，请重新识别";
    const current = latestAllowed.current;
    if (stockOnly && (!current || [...ids].some((id) => !current.includes(id))))
      return "库存色号不足或已变化，请重新识别或取消仅用有货色号";
    return "";
  }

  function acceptCandidate(outcome: RepairOutcome, kind: "ai" | "local") {
    const problem = candidateError(outcome.grid);
    if (problem) return setRepairError(problem);
    setRepaired(outcome);
    setRepairKind(kind);
  }

  async function runRepair() {
    if (!warpedUrl || !result || busy) return;
    const svc = currentAIService();
    if (!svc.connected || svc.capabilities.referenceImage !== true) {
      setRepairError("请连接支持参考图修图的模型");
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        "将向 " +
          svc.name +
          " 发送拉直后的实拍图进行 AI 修图（2 次采样），可能产生费用。确认调用？",
      )
    )
      return;

    const hadLocal = repairKind === "local" && !!repaired;
    const task = beginTask();
    setBusy(true);
    try {
      const sendUrl = await limitImageDataUrl(warpedUrl, 1024).catch(() => warpedUrl);
      if (!task.live()) return;
      const facts = repairFactsFrom({
        cols,
        rows,
        grid: result.grid,
        lowConfidence: result.lowConfidenceCells.length,
        kind,
        stockOnly,
      });
      const prompt = repairPromptFor({
        ...facts,
        dominantColors: visionAnalysis?.dominantColors
          ?.map((c) => [c.name, c.mardCode, c.hex].filter(Boolean).join(" "))
          .filter(Boolean),
      });
      const body = repairRequest(prompt, sendUrl, {
        flatten: !svc.capabilities.negativePrompt,
      });

      const images: string[] = [];
      let failure = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const out = await callAI("generate", body, task.signal, pinnedEpoch);
          if (!task.live()) return;
          const image = (out as { image?: string }).image;
          if (image) images.push(image);
          else failure = "AI 没有返回图片";
        } catch (e) {
          if (!task.live()) return;
          failure = e instanceof Error ? e.message : "AI 修图失败";
          break;
        }
      }
      const outcome = await gridFromRepairedImages(images, {
        warped: sendUrl, cols, rows, grid: result.grid,
        allowedPaletteIds: effectiveRepairAllowed, maxColors,
        failureReason: failure || undefined,
      });
      if (!task.live()) return;
      if (!outcome.image) {
        if (!hadLocal) {
          setRepaired(null);
          setRepairKind(null);
        }
        setRepairError(outcome.reason ?? "AI 修图未生效，已保留本地识别结果");
      } else {
        acceptCandidate(outcome, "ai");
        if (outcome.fellBack && outcome.reason) setRepairError(outcome.reason);
      }
    } catch (e) {
      if (!task.live()) return;
      if (!hadLocal) {
        setRepaired(null);
        setRepairKind(null);
      }
      setRepairError(e instanceof Error ? e.message : "AI 修图失败");
    } finally {
      task.finish();
    }
  }

  // Pure local structural repair: fill interior holes and fold near-duplicate
  // colours. It needs no API key and no network, so it is a first-class action
  // rather than a hidden fallback behind a failed AI call.
  function runLocalRepair() {
    if (!result) return;
    invalidate();
    acceptCandidate(localRepair({
      warped: warpedUrl, cols, rows, grid: result.grid,
      allowedPaletteIds: effectiveRepairAllowed, maxColors,
    }), "local");
  }

  // External no-key loop: the user pastes the spell into a chat app, saves the
  // flat chart, and imports it here. White margins are trimmed by the sampler
  // and the baseline gate is bypassed (baseline 0) because the user explicitly
  // chose this chart.
  async function importExternalChart(file: File | undefined) {
    if (!file || !result) return;
    if (file.size <= 0 || file.size > 20 * 1024 * 1024) {
      invalidate();
      setRepairError("图片体积需在 20 MB 以内");
      return;
    }
    const okTypes = ["image/png", "image/jpeg", "image/webp"];
    if (!okTypes.includes(file.type)) {
      invalidate();
      setRepairError(
        "仅支持 PNG、JPEG 或 WebP 图片，不接受 SVG 或其他格式",
      );
      return;
    }
    const task = beginTask();
    setExternalBusy(true);
    try {
      const rawUrl = await readFileAsDataUrl(file, task.signal);
      if (!task.live()) return;
      const url = await limitImageDataUrl(rawUrl, 2048);
      if (!task.live()) return;
      const outcome = await gridFromRepairedImages([url], {
        warped: warpedUrl,
        cols,
        rows,
        grid: result.grid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
        baselineScore: 0,
      });
      if (!task.live()) return;
      if (!outcome.image || outcome.fellBack) {
        setRepairError(outcome.reason ?? "导入的图片无法识别为有效豆稿");
      } else {
        acceptCandidate(outcome, "ai");
      }
    } catch (e) {
      if (!task.live()) return;
      setRepairError(e instanceof Error ? e.message : "导入失败");
    } finally {
      task.finish();
    }
  }

  function changeKind(next: BoardScanKind) {
    if (next === kind) return;
    invalidate();
    setKind(next);
    setVisionAnalysis(null);
  }

  function openConfig() {
    setConfigOpen(true);
  }

  function closeConfig() {
    setConfigOpen(false);
  }

  function beginInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    if (pickMode !== "inpaint") return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    inpaintDragRef.current = { pointerId: e.pointerId, startX: nx, startY: ny };
    setDraftInpaintBox([nx, ny, nx, ny]);
  }

  function moveInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    const dragState = inpaintDragRef.current;
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDraftInpaintBox([
      Math.min(dragState.startX, nx),
      Math.min(dragState.startY, ny),
      Math.max(dragState.startX, nx),
      Math.max(dragState.startY, ny),
    ]);
  }

  function endInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    const dragState = inpaintDragRef.current;
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = rect.width
      ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      : dragState.startX;
    const ny = rect.height
      ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
      : dragState.startY;
    const box: readonly [number, number, number, number] = [
      Math.min(dragState.startX, nx),
      Math.min(dragState.startY, ny),
      Math.max(dragState.startX, nx),
      Math.max(dragState.startY, ny),
    ];
    inpaintDragRef.current = null;
    setDraftInpaintBox(null);
    if (box[2] - box[0] >= 0.01 && box[3] - box[1] >= 0.01) {
      retune();
      setWatermarkRepair(true);
      setManualInpaintRegions((prev) => [...prev, box]);
    }
  }

  // --- render --------------------------------------------------------------
  const svc = currentAIService();
  const orthoStageData =
    validQuad &&
    pixels &&
    ((step === 2 && step2View === "ortho") ||
      (step === 3 && overlay === "calibrate"))
      ? getOrthoBase()
      : null;
  const visionOnlySession =
    svc.connected && svc.capabilities.referenceImage !== true &&
    (svc.capabilities.imageGenerate === false || !svc.model);
  const repairDisabledReason = !svc.connected
    ? "请先连接支持参考图的 AI 服务"
    : svc.capabilities.referenceImage !== true
      ? "当前模型不支持参考图修图，请切换支持改绘的模型"
      : "";
  const cellPickActive = pickMode === "empty" || pickMode === "color";
  const gridNode = (
    <div
      className="scan-grid"
      data-picking={cellPickActive ? "true" : "false"}
      data-spotlight={spotlightId !== null ? "true" : undefined}
      style={{
        gridTemplateColumns: `repeat(${cols}, 1fr)`,
        aspectRatio: `${cols} / ${rows}`,
      }}
    >
      {previewCells?.map((v, i) => {
        const low = !repaired && result?.lowConfidenceCells.includes(i);
        const seed = emptySeeds.includes(i);
        const anchor = anchors.some((a) => a.cellIndex === i);
        const pale = v >= 0 && isPaleColor(v);
        const spotHit = spotlightId !== null && v === spotlightId;
        const spotDim = spotlightId !== null && v >= 0 && v !== spotlightId;
        const cls = [
          low ? "low" : "",
          seed ? "seed" : "",
          anchor ? "anchor" : "",
          pale ? "pale" : "",
          spotHit ? "spot-hit" : "",
          spotDim ? "spot-dim" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <span
            key={i}
            className={cls || undefined}
            data-seed={seed ? "true" : undefined}
            data-anchor={anchor ? "true" : undefined}
            data-spot={spotHit ? "hit" : spotDim ? "dim" : undefined}
            style={{
              ...(v >= 0 ? { background: colorOf(v) } : {}),
              ...(cellPickActive ? { cursor: "crosshair" } : {}),
            }}
            onClick={() => {
              if (!cellPickActive) return;
              retune();
              if (pickMode === "empty") {
                setEmptySeeds((prev) =>
                  prev.includes(i) ? prev : [...prev, i],
                );
              } else {
                const pid = paletteCodes.indexOf(anchorColor);
                if (pid >= 0) {
                  setAnchors((prev) => [
                    ...prev.filter((a) => a.cellIndex !== i),
                    { cellIndex: i, paletteId: pid },
                  ]);
                }
              }
            }}
          />
        );
      })}
    </div>
  );
  return (
    <>
    <Popup title="实拍还原" close={close} wide>
      <>
      <div className="scan5">
        <div className="scan-ai-bar">
          <span className="scan-hint" role="status">
            {svc.connected
              ? `已连接：${svc.name} · 视觉 ${svc.visionModel}${
                  visionOnlySession ? "（纯视觉分析）" : ""
                }`
              : "未连接 AI · 离线仍可用本机自动锁相"}
          </span>
          {canConfigureAI && (
            <button
              type="button"
              className="line5"
              onClick={openConfig}
            >
              配置 AI 服务
            </button>
          )}
        </div>
        {error && (
          <p className="scan-error" role="alert">
            {error}
          </p>
        )}

        {!sizeValid && <p className="scan-error" role="alert">宽高必须是 4 到 128 的整数</p>}
        {initialSize && (initialSize.w !== cols || initialSize.h !== rows ||
          (specLocked && specChoice !== spec)) && (
          <p className="scan-hint">尺寸改变或已扣库后改规格将另存为新作品，保留原稿。</p>
        )}
        {step === 1 && (
          <section className="scan-step">
            <h3>1　选择照片</h3>
            <p className="scan-hint">
              本机自动锁相识别完全离线、不上传图片；点击「AI 智能识别」或「AI
              修图」时会先确认再通过本机回环网关发往你配置的厂商，原图与密钥不会落盘。
            </p>
            <div className="scan-row">
              <span>实拍类型</span>
              <div className="scan-chips" role="group" aria-label="实拍类型">
                <button
                  type="button"
                  aria-pressed={kind === "pegboard_wip"}
                  onClick={() => changeKind("pegboard_wip")}
                >
                  钉板垫板图（半成品）
                </button>
                <button
                  type="button"
                  aria-pressed={kind === "ironed_piece"}
                  onClick={() => changeKind("ironed_piece")}
                >
                  已熨烫成品图
                </button>
              </div>
            </div>
            <label className="scan-drop">
              <input
                type="file"
                accept="image/*"
                onChange={(e) => {
                  void pick(e.target.files?.[0]);
                  e.currentTarget.value = "";
                }}
                hidden
              />
              {busy ? "正在读取…" : "选择或拖入一张照片"}
            </label>
            {pixels && (
              <div className="scan-actions">
                <button
                  type="button"
                  className="line5"
                  disabled={!sizeValid || busy}
                  onClick={() => sizeValid && setStep(2)}
                >
                  继续对齐已上传照片
                </button>
              </div>
            )}
            <div className="scan-row">
              <span>板规</span>
              <div className="scan-chips" role="group" aria-label="板规">
                {SIZE_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    aria-pressed={cols === p.w && rows === p.h}
                    onClick={() => {
                      invalidate();
                      setSizeTouched(true);
                      setCols(p.w);
                      setRows(p.h);
                      setSpecChoice(specForSize(p.w, p.h));
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="scan-row">
              <span>豆径规格</span>
              <div className="scan-chips" role="group" aria-label="豆径规格">
                {[SPEC_26, SPEC_5].map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={specChoice === s}
                    onClick={() => { invalidate(); setSpecChoice(s); }}
                  >
                    {s === SPEC_5 ? "5 mm" : "2.6 mm"}
                  </button>
                ))}
              </div>
            </div>
            <div className="scan-row">
              <label htmlFor="scan-w">宽（格）</label>
              <input
                id="scan-w"
                type="number"
                min={4}
                max={128}
                value={Number.isNaN(cols) ? "" : cols}
                onChange={(e) => {
                  invalidate();
                  setSizeTouched(true);
                  const w = e.target.valueAsNumber;
                  setCols(w);
                  setSpecChoice(specForSize(w, rows));
                }}
              />
              <label htmlFor="scan-h">高（格）</label>
              <input
                id="scan-h"
                type="number"
                min={4}
                max={128}
                value={Number.isNaN(rows) ? "" : rows}
                onChange={(e) => {
                  invalidate();
                  setSizeTouched(true);
                  const h = e.target.valueAsNumber;
                  setRows(h);
                  setSpecChoice(specForSize(cols, h));
                }}
              />
            </div>
          </section>
        )}

        {step === 2 && pixels && (
          <section className="scan-step">
            <h3>2　对齐四个角</h3>
            <div className="scan-row">
              <span>实拍类型</span>
              <div className="scan-chips" role="group" aria-label="实拍类型">
                <button
                  type="button"
                  aria-pressed={kind === "pegboard_wip"}
                  onClick={() => changeKind("pegboard_wip")}
                >
                  钉板垫板图（半成品）
                </button>
                <button
                  type="button"
                  aria-pressed={kind === "ironed_piece"}
                  onClick={() => changeKind("ironed_piece")}
                >
                  已熨烫成品图
                </button>
              </div>
              <div className="scan-chips" role="group" aria-label="对齐视图">
                <button
                  type="button"
                  aria-pressed={step2View === "quad"}
                  onClick={() => setStep2View("quad")}
                >
                  四角透视框选
                </button>
                <button
                  type="button"
                  aria-pressed={step2View === "ortho"}
                  disabled={!validQuad}
                  onClick={() => validQuad && setStep2View("ortho")}
                >
                  正视角调网格
                </button>
              </div>
            </div>
            <p className="scan-hint">
              {step2View === "quad"
                ? "把四个控制点拖到板子的四个角上（按左上、右上、右下、左下），再切「正视角调网格」可像平面图纸一样直接拖四边与查看首尾 5×5 放大镜。"
                : "照片已按四角拉成正视角平面：拖动蓝色四边或框内平移网格，观察左上/右下双联放大镜使首尾圆豆同时居中。"}
            </p>
            {step2View === "quad" ? (
              <div className="scan-stage" ref={stageRef}>
                <canvas
                  ref={canvasRef}
                  className="scan-photo"
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                />
                {loupe && dragging !== null && (
                  <canvas
                    ref={loupeRef}
                    className="scan-loupe"
                    width={112}
                    height={112}
                    aria-hidden="true"
                  />
                )}
              </div>
            ) : (
              orthoStageData && (
                <OrthoGridCalibrator
                  orthoUrl={orthoStageData.url}
                  orthoPixels={orthoStageData}
                  cols={cols}
                  rows={rows}
                  calibration={calibration}
                  onChange={setCalibration}
                  onCommit={commitOrthoCalibration}
                  onSnapLattice={() => autoLockSize(true)}
                />
              )
            )}
            {!aligned && (
              <p className="scan-error" role="alert">请调整四角，按顺时针围成有足够面积的凸四边形，避免重叠或交叉。</p>
            )}
            <p className="scan-hint">
              {corners
                ? corners
                    .map(
                      (c, i) =>
                        `${CORNER_LABELS[i]} (${Math.round(c.x)}, ${Math.round(c.y)})`,
                    )
                    .join("　")
                : ""}
            </p>
            <GridSizeBar
              cols={cols}
              rows={rows}
              onCommit={commitGridSize}
              onAutoLock={() => autoLockSize(false)}
              autoLockDisabled={busy || analyzing || !aligned}
            />
            {repairError && <p className="scan-error" role="alert">{repairError}</p>}
            {analyzing && (
              <div className="scan-repair">
                <button type="button" className="line5" onClick={invalidate}>
                  取消分析
                </button>
                <span className="scan-hint">
                  正在识别主体框、行列格数、水印与本征色盘，可取消等待。
                </span>
              </div>
            )}
            {visionAnalysis && (
              <p className="scan-hint">
                AI 先验：
                {visionAnalysis.estimatedCols && visionAnalysis.estimatedRows
                  ? `约 ${visionAnalysis.estimatedCols} × ${visionAnalysis.estimatedRows} 格`
                  : "完成"}
                {visionAnalysis.backgroundType
                  ? ` · 背景 ${visionAnalysis.backgroundType}`
                  : ""}
                {visionAnalysis.dominantColors?.length
                  ? ` · 主色 ${visionAnalysis.dominantColors
                      .map((c) => c.mardCode || c.hex || c.name)
                      .filter(Boolean)
                      .join("、")}`
                  : ""}
              </p>
            )}
            <div className="scan-actions">
              <button
                type="button"
                className="line5"
                onClick={() => {
                  invalidate();
                  setStep(1);
                }}
              >
                上一步
              </button>
              <button
                type="button"
                className="line5"
                onClick={rotatePhoto}
                disabled={busy}
              >
                顺时针旋转 90°
              </button>
              {svc.connected ? (
                <>
                  <button
                    type="button"
                    className="line5"
                    onClick={runScan}
                    disabled={busy || !aligned}
                  >
                    {busy ? "识别中…" : "开始识别"}
                  </button>
                  <button
                    type="button"
                    className="solid5"
                    onClick={runAnalyze}
                    disabled={busy || analyzing || !aligned}
                  >
                    {analyzing ? "视觉分析中…" : "AI 智能识别"}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="line5"
                    onClick={runAnalyze}
                    disabled={busy || analyzing || !aligned}
                  >
                    {analyzing ? "视觉分析中…" : "AI 智能识别"}
                  </button>
                  <button
                    type="button"
                    className="solid5"
                    onClick={runScan}
                    disabled={busy || !aligned}
                  >
                    {busy ? "识别中…" : "开始识别"}
                  </button>
                </>
              )}
            </div>
          </section>
        )}

        {step === 3 && result && previewCells && (
          <section className="scan-step">
            <h3>3　核对豆稿</h3>
            <div className="scan-toggle" role="group" aria-label="对照方式">
              {(
                [
                  ["overlay", "叠图透视"],
                  ["calibrate", "正视角调网格"],
                  ["compare", "并排对照"],
                  ["warped", "只看拉直图"],
                  ["grid", "只看豆稿"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={overlay === key}
                  onClick={() => setOverlay(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <GridSizeBar
              cols={cols}
              rows={rows}
              onCommit={commitGridSize}
              onAutoLock={() => autoLockSize(false)}
              autoLockDisabled={busy || analyzing || !aligned}
              hint="改格数或拖网格边界均立即本机重采样，不会重新调用 AI"
            />
            {vlmReconcile && (
              <div className="scan-reconcile-bar" role="status">
                <span>
                  {vlmReconcile.usingFine
                    ? `检测到约 ${vlmReconcile.factor}×${vlmReconcile.factor} 底纸粗格，已自动细分为 ${vlmReconcile.fineCols}×${vlmReconcile.fineRows} 单豆格`
                    : `当前使用 AI 原始估值 ${vlmReconcile.vlmCols}×${vlmReconcile.vlmRows} 格`}
                </span>
                <button
                  type="button"
                  className="line5"
                  onClick={() => {
                    const nextFine = !vlmReconcile.usingFine;
                    const targetC = nextFine
                      ? vlmReconcile.fineCols
                      : vlmReconcile.vlmCols;
                    const targetR = nextFine
                      ? vlmReconcile.fineRows
                      : vlmReconcile.vlmRows;
                    setVlmReconcile({ ...vlmReconcile, usingFine: nextFine });
                    commitGridSize(targetC, targetR);
                  }}
                >
                  {vlmReconcile.usingFine
                    ? `切回 AI 原始估值 ${vlmReconcile.vlmCols}×${vlmReconcile.vlmRows}`
                    : `细分为高频单豆 ${vlmReconcile.fineCols}×${vlmReconcile.fineRows}`}
                </button>
              </div>
            )}
            {overlay === "calibrate" && orthoStageData ? (
              <OrthoGridCalibrator
                orthoUrl={orthoStageData.url}
                orthoPixels={orthoStageData}
                cols={cols}
                rows={rows}
                calibration={calibration}
                onChange={setCalibration}
                onCommit={commitOrthoCalibration}
                onSnapLattice={() => autoLockSize(true)}
              />
            ) : overlay === "overlay" && warpedUrl ? (
              <div className="scan-overlay">
                <div
                  className="scan-overlay-stack"
                  style={{ aspectRatio: `${cols} / ${rows}` }}
                >
                  <img src={warpedUrl} alt="正交拉直后的实拍图" />
                  <div
                    className="scan-overlay-layer"
                    style={{ opacity: holdOriginal ? 0 : overlayOpacity / 100 }}
                  >
                    {gridNode}
                  </div>
                  {showGridLines && !holdOriginal && (
                    <svg
                      className="scan-overlay-gridlines"
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      {overlayGridPaths.minorPath && (
                        <>
                          <path
                            d={overlayGridPaths.minorPath}
                            className="grid-line-halo"
                          />
                          <path
                            d={overlayGridPaths.minorPath}
                            className="grid-line-minor"
                          />
                        </>
                      )}
                      {overlayGridPaths.major5Path && (
                        <>
                          <path
                            d={overlayGridPaths.major5Path}
                            className="grid-line-halo"
                          />
                          <path
                            d={overlayGridPaths.major5Path}
                            className="grid-line-major5"
                          />
                        </>
                      )}
                      {overlayGridPaths.major10Path && (
                        <>
                          <path
                            d={overlayGridPaths.major10Path}
                            className="grid-line-halo-strong"
                          />
                          <path
                            d={overlayGridPaths.major10Path}
                            className="grid-line-major10"
                          />
                        </>
                      )}
                    </svg>
                  )}
                  {(pickMode === "inpaint" ||
                    manualInpaintRegions.length > 0 ||
                    draftInpaintBox) && (
                    <svg
                      className="scan-inpaint-layer"
                      data-active={pickMode === "inpaint" ? "true" : "false"}
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      aria-label="手动去水印反光选区层"
                      onPointerDown={beginInpaintDrag}
                      onPointerMove={moveInpaintDrag}
                      onPointerUp={endInpaintDrag}
                      onPointerCancel={endInpaintDrag}
                    >
                      {manualInpaintRegions.map((r, idx) => (
                        <rect
                          key={idx}
                          x={r[0] * 100}
                          y={r[1] * 100}
                          width={Math.max(0.5, (r[2] - r[0]) * 100)}
                          height={Math.max(0.5, (r[3] - r[1]) * 100)}
                          className="scan-inpaint-box"
                        />
                      ))}
                      {draftInpaintBox && (
                        <rect
                          x={draftInpaintBox[0] * 100}
                          y={draftInpaintBox[1] * 100}
                          width={Math.max(
                            0.2,
                            (draftInpaintBox[2] - draftInpaintBox[0]) * 100,
                          )}
                          height={Math.max(
                            0.2,
                            (draftInpaintBox[3] - draftInpaintBox[1]) * 100,
                          )}
                          className="scan-inpaint-draft"
                        />
                      )}
                    </svg>
                  )}
                </div>
                <div className="scan-row scan-overlay-controls">
                  <span>叠图透明度</span>
                  <input
                    aria-label="叠图透明度"
                    type="range"
                    min={0}
                    max={100}
                    value={overlayOpacity}
                    onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                  />
                  <span>{overlayOpacity}%</span>
                  <button
                    type="button"
                    className="line5"
                    aria-pressed={showGridLines}
                    onClick={() => setShowGridLines((v) => !v)}
                  >
                    网格线
                  </button>
                  <button
                    type="button"
                    className="line5"
                    onPointerDown={() => setHoldOriginal(true)}
                    onPointerUp={() => setHoldOriginal(false)}
                    onPointerLeave={() => setHoldOriginal(false)}
                    onPointerCancel={() => setHoldOriginal(false)}
                    onBlur={() => setHoldOriginal(false)}
                  >
                    按住看原图
                  </button>
                </div>
              </div>
            ) : (
              <div className={"scan-compare " + overlay}>
                {overlay !== "grid" && warpedUrl && (
                  <figure>
                    <img src={warpedUrl} alt="正交拉直后的实拍图" />
                    <figcaption>拉直图</figcaption>
                  </figure>
                )}
                {overlay !== "warped" && (
                  <figure>
                    {gridNode}
                    <figcaption>豆稿</figcaption>
                  </figure>
                )}
              </div>
            )}
            <PreselectedPaletteBar
              enabled={useConfirmedPalette}
              onToggleEnabled={(next) => {
                retune();
                setUseConfirmedPalette(next);
              }}
              poolIds={confirmedPaletteIds}
              countsByColor={countsByColor}
              spotlightId={spotlightId}
              onSpotlightChange={setSpotlightId}
              onRemoveColor={(id) => {
                retune();
                setConfirmedPaletteIds((prev) =>
                  prev.length <= 1 ? prev : prev.filter((x) => x !== id),
                );
                setUseConfirmedPalette(true);
              }}
              onAddColor={(id) => {
                retune();
                setConfirmedPaletteIds((prev) =>
                  prev.includes(id) ? prev : [...prev, id],
                );
              }}
              onReplacePool={(ids) => {
                retune();
                setConfirmedPaletteIds(ids);
              }}
              onAutoExtractFromDraft={() => {
                if (!cachedScan) return;
                retune();
                const extracted = buildPreselectedPalette(
                  cachedScan.features,
                  cols,
                  rows,
                  scanOptions(visionAnalysis, {
                    regions: mergedWatermarkRegions,
                  }),
                );
                setConfirmedPaletteIds(extracted);
                setUseConfirmedPalette(extracted.length > 0);
              }}
              onResetAiPool={
                aiDefaultPaletteIds.length > 0
                  ? () => {
                      retune();
                      setConfirmedPaletteIds(aiDefaultPaletteIds);
                      setUseConfirmedPalette(true);
                    }
                  : undefined
              }
              hasAiPool={aiDefaultPaletteIds.length > 0}
              hasWatermarkRegions={mergedWatermarkRegions.length > 0}
              watermarkRepair={watermarkRepair}
              onToggleWatermarkRepair={(next) => {
                retune();
                setWatermarkRepair(next);
              }}
              inpaintedCount={
                repaired ? 0 : (result?.inpaintedWatermarkCells.length ?? 0)
              }
            />
            <div className="scan-row">
              <span>点格标定</span>
              <div className="scan-chips" role="group" aria-label="点格标定">
                <button
                  type="button"
                  aria-pressed={pickMode === "empty"}
                  onClick={() =>
                    setPickMode(pickMode === "empty" ? "none" : "empty")
                  }
                >
                  吸取空钉位
                  {emptySeeds.length ? `（${emptySeeds.length}）` : ""}
                </button>
                <button
                  type="button"
                  aria-pressed={pickMode === "color" && anchorColor === "H1"}
                  onClick={() => {
                    setAnchorColor("H1");
                    setPickMode(
                      pickMode === "color" && anchorColor === "H1"
                        ? "none"
                        : "color",
                    );
                  }}
                >
                  指认白豆 H1
                </button>
                <button
                  type="button"
                  aria-pressed={pickMode === "color" && anchorColor === "H7"}
                  onClick={() => {
                    setAnchorColor("H7");
                    setPickMode(
                      pickMode === "color" && anchorColor === "H7"
                        ? "none"
                        : "color",
                    );
                  }}
                >
                  指认黑豆 H7
                </button>
                <label className="scan-anchor-pick">
                  <span>校色色号</span>
                  <select
                    aria-label="校色锚点色号"
                    value={anchorColor}
                    onChange={(e) => {
                      setAnchorColor(e.target.value);
                      setPickMode("color");
                    }}
                  >
                    {paletteCodes.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  aria-pressed={pickMode === "color"}
                  onClick={() =>
                    setPickMode(pickMode === "color" ? "none" : "color")
                  }
                >
                  指认所选色 {anchorColor}
                </button>
                <button
                  type="button"
                  aria-pressed={pickMode === "inpaint"}
                  onClick={() => {
                    if (pickMode !== "inpaint" && overlay !== "overlay") {
                      setOverlay("overlay");
                    }
                    setPickMode(pickMode === "inpaint" ? "none" : "inpaint");
                  }}
                >
                  框选去水印/反光
                  {manualInpaintRegions.length
                    ? `（${manualInpaintRegions.length}）`
                    : ""}
                </button>
                {manualInpaintRegions.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        retune();
                        setManualInpaintRegions((prev) => prev.slice(0, -1));
                      }}
                    >
                      撤销选框
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        retune();
                        setManualInpaintRegions([]);
                        if (pickMode === "inpaint") setPickMode("none");
                      }}
                    >
                      清空去污框
                    </button>
                  </>
                )}
                {(emptySeeds.length > 0 || anchors.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      retune();
                      setEmptySeeds([]);
                      setAnchors([]);
                      if (pickMode === "empty" || pickMode === "color") {
                        setPickMode("none");
                      }
                    }}
                  >
                    清除标定
                  </button>
                )}
              </div>
            </div>
            <p className="scan-stats">
              {cols} × {rows} 格　{occupied} 颗　{colorsUsed} 色
              {lowConf > 0 && `　${lowConf} 格把握不大（虚线标出）`}
              {repaired &&
                `　${repairKind === "local" ? "本机修补后" : "AI 修图后"}　可拼性 ${repaired.scoreBefore} → ${repaired.scoreAfter}`}
            </p>
            <div className="scan-repair">
              <button
                type="button"
                className="line5"
                onClick={runAnalyze}
                disabled={analyzing}
              >
                {analyzing ? "视觉分析中…" : "AI 视觉精校"}
              </button>
              {analyzing && (
                <button
                  type="button"
                  className="line5"
                  onClick={invalidate}
                >
                  取消分析
                </button>
              )}
              <button
                type="button"
                className="line5"
                onClick={runLocalRepair}
                disabled={!result}
              >
                本机结构修补
              </button>
              <button
                type="button"
                className="line5"
                onClick={runRepair}
                disabled={busy || !warpedUrl || !!repairDisabledReason}
                title={repairDisabledReason || undefined}
              >
                {busy
                  ? "AI 修图中…"
                  : repaired && repairKind === "ai"
                    ? "再修一次"
                    : "AI 修图"}
              </button>
              {busy && activeTask.current && (
                <button
                  type="button"
                  className="line5"
                  onClick={() => {
                    invalidate();
                    setRepairError(
                      "已取消等待。若请求已发出，服务商仍可能计费。",
                    );
                  }}
                >
                  取消请求
                </button>
              )}
              {repaired && (
                <button
                  type="button"
                  className="line5"
                  onClick={() => {
                    retune();
                  }}
                >
                  {repairKind === "local" ? "撤销修补" : "撤销修图"}
                </button>
              )}
              <span className="scan-hint">
                {visionOnlySession
                  ? visionAnalysis
                    ? "当前连接为纯视觉模型，已完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
                    : "当前连接为纯视觉模型，可点击「AI 视觉精校」完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
                  : repairDisabledReason && svc.connected
                    ? repairDisabledReason
                  : repaired
                    ? repairKind === "local"
                      ? "已在本机补洞、折叠近色；不联网，可随时撤销"
                      : repaired.fellBack
                        ? "AI 结果不如本地识别，已保留本地豆稿；可再试一次"
                        : `已按 AI 结果重排豆稿${repaired.candidates > 1 ? `（比较了 ${repaired.candidates} 张）` : ""}；调灵敏度会退回本地结果`
                    : "本机结构修补免费离线；AI 修图需连接服务并可能计费"}
              </span>
            </div>
            {repairError && (
              <p className="scan-error" role="alert">
                {repairError}
              </p>
            )}
            {/* No API key? The same instructions still work pasted into a chat
                app, so this hands the user the exact prompt for their board
                size instead of leaving them to write one. */}
            <details className="scan-spell">
              <summary>没有 API Key？复制咒语到豆包 / 即梦手动跑</summary>
              <p className="scan-hint">
                下方文本已按当前 {cols} × {rows}{" "}
                格生成，含格数与「不要美化」约束。
                把实拍图连同这段文字一起粘贴到支持改图的应用即可。
              </p>
              <textarea
                readOnly
                rows={5}
                value={externalSpell("repair", cols, rows)}
                onFocus={(e) => e.currentTarget.select()}
                aria-label="外部生图咒语"
              />
              <button
                type="button"
                className="line5"
                onClick={() => {
                  const text = externalSpell("repair", cols, rows);
                  navigator.clipboard?.writeText(text).then(
                    () => setCopiedSpell(true),
                    () => setCopiedSpell(false),
                  );
                }}
              >
                {copiedSpell ? "已复制" : "复制咒语"}
              </button>
              <label className="line5 scan-import5">
                <input
                  type="file"
                  accept="image/*"
                  aria-label="导入外部白底平涂图"
                  hidden
                  onChange={(e) => {
                    void importExternalChart(e.target.files?.[0]);
                    e.currentTarget.value = "";
                  }}
                />
                {externalBusy ? "正在落格…" : "导入白底平涂图落格"}
              </label>
            </details>
            <div className="scan-row">
              <label htmlFor="scan-sens">空位灵敏度</label>
              <input
                id="scan-sens"
                type="range"
                min={0}
                max={100}
                value={sensitivity}
                onChange={(e) => { retune(); setSensitivity(Number(e.target.value)); }}
              />
              <span>{sensitivity}</span>
            </div>
            <div className="scan-row scan-checks">
              <label>
                <input
                  type="checkbox"
                  checked={shading}
                  onChange={(e) => { retune(); setShading(e.target.checked); }}
                />
                抵消明暗渐变
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={stockOnly}
                  disabled={!stockOnly && !stockedIds}
                  onChange={(e) => { retune(); setStockOnly(e.target.checked); }}
                />
                仅用豆仓有货色号
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={limitColors}
                  onChange={(e) => { retune(); setLimitColors(e.target.checked); }}
                />
                限色归并到 12 色
              </label>
            </div>
            <div className="scan-actions">
              <button
                type="button"
                className="line5"
                onClick={() => {
                  invalidate();
                  setStep(2);
                }}
              >
                重放四角
              </button>
              <button
                type="button"
                className="solid5"
                disabled={!sizeValid || previewGrid?.length !== cols * rows}
                onClick={() => {
                  const grid = previewGrid ?? result.grid;
                  const problem = candidateError(grid);
                  if (problem) return setRepairError(problem);
                  invalidate();
                  create(grid, cols, rows, warpedUrl || undefined, specChoice);
                }}
              >
                进入像素编辑
              </button>
            </div>
          </section>
        )}
      </div>
      </>
    </Popup>
    {configOpen && canConfigureAI && (
      <AI
        settings
        settingsOnly
        close={closeConfig}
      />
    )}
    </>
  );
}

// Palette hex per palette id, for painting the preview grid.
function colorOf(id: number): string {
  return paletteHex[id] ?? "#888";
}

// High-luminance beads need an inner frame to stay visible against white paper.
function isPaleColor(id: number): boolean {
  const hex = paletteHex[id];
  if (!hex || hex.length < 7) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 235;
}
