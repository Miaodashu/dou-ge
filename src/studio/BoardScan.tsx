import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popup } from "./common";
import {
  computeHomography,
  extractBoardFeatures,
  resolveBoardGrid,
  warpBoardImage,
  isConvexClockwiseQuad,
  type AnchorCalibration,
  type BoardScanKind,
  type BoardScanResult,
  type CellFeature,
  type QuadCorners,
} from "../algorithm/board-scan";
import { paletteCodes, paletteHex } from "../algorithm/color";
import { rotateRgba90Clockwise } from "../algorithm/image-rotate";
import { callAI, currentAIService } from "./AI";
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

// 29×29 and 28×28 are the standard 5 mm pegboards; the denser 52×52/50×50
// presets are 2.6 mm. Presets update the bead spec automatically, and the user
// can still override it explicitly.
function specForSize(w: number, h: number): string {
  return (w === 29 && h === 29) || (w === 28 && h === 28) ? SPEC_5 : SPEC_26;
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

type Loaded = {
  bitmap: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  url: string;
};

// Decode via createImageBitmap when available so EXIF orientation is applied and
// the work happens off the main thread; fall back to an <img> otherwise.
async function loadImageFile(file: File): Promise<Loaded> {
  const url = URL.createObjectURL(file);
  try {
    let source: ImageBitmap | HTMLImageElement;
    if (typeof createImageBitmap === "function") {
      source = await createImageBitmap(file, {
        imageOrientation: "from-image",
      });
    } else {
      source = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("无法读取这张图片"));
        img.src = url;
      });
    }
    const w = source.width;
    const h = source.height;
    if (!w || !h) throw new Error("图片尺寸无效");
    return { bitmap: source, width: w, height: h, url };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

// Fit a decoded image into a 2D canvas, downscaling so the longest edge is at most
// MAX_EDGE. Returns the pixels plus the scale that was applied.
function toPixels(
  src: CanvasImageSource,
  srcW: number,
  srcH: number,
): { rgba: Uint8ClampedArray; width: number; height: number; scale: number } {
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
  // Which bead spec (2.6 mm / 5 mm) the stock counts are keyed by, and the raw
  // stock map. Both default to "nothing known", in which case the "only use
  // stocked colours" switch has no effect rather than silently emptying the
  // palette.
  spec?: string;
  stock?: Record<string, number>;
}) {
  const [step, setStep] = useState<Step>(1);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pixels, setPixels] = useState<{
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
  } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [repaired, setRepaired] = useState<RepairOutcome | null>(null);
  const [repairError, setRepairError] = useState("");
  const [copiedSpell, setCopiedSpell] = useState(false);

  const [cols, setCols] = useState(29);
  const [rows, setRows] = useState(29);
  const [specChoice, setSpecChoice] = useState(
    () => spec ?? specForSize(29, 29),
  );
  const [kind, setKind] = useState<BoardScanKind>("pegboard_wip");

  const [corners, setCorners] = useState<QuadCorners | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [loupe, setLoupe] = useState<{ x: number; y: number } | null>(null);

  const [sensitivity, setSensitivity] = useState(50);
  const [shading, setShading] = useState(true);
  const [stockOnly, setStockOnly] = useState(false);
  const [limitColors, setLimitColors] = useState(false);
  const [emptySeeds, setEmptySeeds] = useState<number[]>([]);
  const [anchors, setAnchors] = useState<AnchorCalibration[]>([]);
  const [pickMode, setPickMode] = useState<"none" | "empty" | "color">("none");
  const [anchorColor, setAnchorColor] = useState("H1");
  const [repairKind, setRepairKind] = useState<"ai" | "local" | null>(null);
  const [cachedScan, setCachedScan] = useState<{
    features: CellFeature[];
    cols: number;
    rows: number;
  } | null>(null);
  const repairTask = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      repairTask.current?.abort();
    },
    [],
  );

  // Colours with at least one bead in stock, for the current spec. `stockedIds`
  // returns undefined when nothing is known so the option degrades to a no-op.
  const stockedIds = useMemo(() => {
    const ids: number[] = [];
    for (let i = 0; i < paletteHex.length && i < 4096; i++) {
      if ((stock[specChoice + "/" + paletteCodes[i]] ?? 0) > 0) ids.push(i);
    }
    return ids.length ? ids : undefined;
  }, [stock, specChoice]);

  const [result, setResult] = useState<BoardScanResult | null>(null);
  const [warpedUrl, setWarpedUrl] = useState("");
  const [overlay, setOverlay] = useState<"compare" | "warped" | "grid">(
    "compare",
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // --- step 1: pick a photo ------------------------------------------------
  const cancelRepair = useCallback(() => {
    if (repairTask.current) {
      repairTask.current.abort();
      repairTask.current = null;
      setBusy(false);
    }
  }, []);

  const pick = useCallback(async (file: File | undefined) => {
    if (!file) return;
    cancelRepair();
    setError("");
    setBusy(true);
    try {
      const next = await loadImageFile(file);
      const px = toPixels(next.bitmap, next.width, next.height);
      setLoaded(next);
      setPixels({ rgba: px.rgba, width: px.width, height: px.height });
      setCorners(defaultCorners(px.width, px.height));
      setResult(null);
      setWarpedUrl("");
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取这张图片");
    } finally {
      setBusy(false);
    }
  }, [cancelRepair]);

  useEffect(() => {
    return () => {
      if (loaded) URL.revokeObjectURL(loaded.url);
    };
  }, [loaded]);

  // --- step 2: draw the photo, the quad and the magnifier ------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !pixels) return;
    const { width, height, rgba } = pixels;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    image.data.set(rgba);
    ctx.putImageData(image, 0, 0);
    if (!corners) return;

    // Perspective grid preview: draw the bead lattice in the distorted plane so
    // the user can see immediately whether the corners match the board's edges.
    if (cols > 1 && rows > 1) {
      const H = computeHomography(cols, rows, corners);
      ctx.save();
      ctx.strokeStyle = "rgba(0, 255, 214, 0.28)";
      ctx.lineWidth = Math.max(1, Math.round(width / 1400));
      const project = (u: number, v: number) => {
        const den = H[6] * u + H[7] * v + H[8];
        return {
          x: (H[0] * u + H[1] * v + H[2]) / den,
          y: (H[3] * u + H[4] * v + H[5]) / den,
        };
      };
      // Every Nth line, so a 52x52 board does not become a solid block of grid.
      const stepX = Math.max(1, Math.round(cols / 26));
      const stepY = Math.max(1, Math.round(rows / 26));
      ctx.beginPath();
      for (let i = 0; i <= cols; i += stepX) {
        const a = project(i, 0);
        const b = project(i, rows);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      for (let j = 0; j <= rows; j += stepY) {
        const a = project(0, j);
        const b = project(cols, j);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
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
  }, [pixels, corners, cols, rows]);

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
    if (dragging === null) return;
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
    cancelRepair();
    const next = rotateRgba90Clockwise(
      pixels.rgba,
      pixels.width,
      pixels.height,
    );
    setPixels(next);
    setCorners(defaultCorners(next.width, next.height));
    setResult(null);
    setWarpedUrl("");
    setCachedScan(null);
    setEmptySeeds([]);
    setAnchors([]);
    setPickMode("none");
    setRepaired(null);
    setRepairKind(null);
    setRepairError("");
  }

  // --- step 3: rectified preview -------------------------------------------
  function runScan() {
    if (!pixels || !corners) return;
    cancelRepair();
    setError("");
    setBusy(true);
    try {
      if (!isConvexClockwiseQuad(corners)) {
        throw new Error(
          "四角顺序不对或四边形自交，请按左上、右上、右下、左下重放。",
        );
      }
      const cellPx = 16;
      const H = computeHomography(cols, rows, corners);
      const warped = warpBoardImage(
        pixels.rgba,
        pixels.width,
        pixels.height,
        cols,
        rows,
        H,
        cellPx,
      );
      const features = extractBoardFeatures(warped.rgba, cols, rows, cellPx);
      setEmptySeeds([]);
      setAnchors([]);
      setPickMode("none");
      setRepaired(null);
      setRepairKind(null);
      setRepairError("");
      setCachedScan({ features, cols, rows });
      const res = resolveBoardGrid(features, cols, rows, {
        scanKind: kind,
        emptySensitivity: sensitivity,
        shadingCompensation: shading,
        allowedPaletteIds: stockOnly ? stockedIds : undefined,
        maxColors: limitColors ? 12 : undefined,
      });
      setResult(res);

      // Render the rectified photo to a PNG for use as the canvas reference layer.
      const canvas = document.createElement("canvas");
      canvas.width = warped.width;
      canvas.height = warped.height;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        const img = ctx.createImageData(warped.width, warped.height);
        img.data.set(warped.rgba);
        ctx.putImageData(img, 0, 0);
        setWarpedUrl(canvas.toDataURL("image/png"));
      }
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "识别失败");
    } finally {
      setBusy(false);
    }
  }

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
      setResult(
        resolveBoardGrid(cachedScan.features, cols, rows, {
          scanKind: kind,
          emptySensitivity: sensitivity,
          emptySeedCells: emptySeeds.length ? emptySeeds : undefined,
          anchors: anchors.length ? anchors : undefined,
          shadingCompensation: shading,
          allowedPaletteIds: stockOnly ? stockedIds : undefined,
          maxColors: limitColors ? 12 : undefined,
        }),
      );
      setRepaired(null);
      setRepairKind(null);
      setRepairError("");
    } catch {
      /* keep previous result */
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
  ]);

  const mark = Math.max(1, Math.ceil(Math.max(cols, rows) / 40));

  // The AI repair replaces the draft wholesale, so it is kept out of the debounced
  // re-scan effect: nudging sensitivity must not silently throw the model's work
  // away. Clearing it is an explicit act.
  const previewGrid = repaired?.grid ?? result?.grid ?? null;
  const previewCells = useMemo(() => {
    if (!previewGrid) return null;
    return Array.from({ length: cols * rows }, (_, i) => previewGrid[i]);
  }, [previewGrid, cols, rows]);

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
  const runRepair = useCallback(async () => {
    if (!warpedUrl || !result || busy) return;
    const svc = currentAIService();
    if (!svc.connected) {
      setRepairError(
        "尚未连接 AI 服务。请先在设置中配置服务，或使用下方咒语在豆包 / 即梦处理。",
      );
      return;
    }
    if (!svc.capabilities.referenceImage) {
      setRepairError("当前连接的模型不支持参考图修图，请切换支持改绘的模型。");
      return;
    }
    if (
      !confirm(
        "将向 " +
          svc.name +
          " 发送拉直后的实拍图进行 AI 修图（2 次采样），可能产生费用。确认调用？",
      )
    )
      return;

    const epoch = svc.epoch;
    const hadLocal = repairKind === "local" && !!repaired;
    const ctrl = new AbortController();
    repairTask.current = ctrl;
    setBusy(true);
    setRepairError("");
    let sendUrl = warpedUrl;
    try {
      sendUrl = await limitImageDataUrl(warpedUrl, 1024);
    } catch {
      /* keep the original data URL if it cannot be decoded */
    }
    if (ctrl.signal.aborted) {
      if (repairTask.current === ctrl) {
        repairTask.current = null;
        setBusy(false);
      }
      return;
    }
    const input = {
      warped: sendUrl,
      cols,
      rows,
      grid: result.grid,
      allowedPaletteIds: stockOnly ? stockedIds : undefined,
    };
    const facts = repairFactsFrom({
      cols,
      rows,
      grid: result.grid,
      lowConfidence: result.lowConfidenceCells.length,
      kind,
      stockOnly,
      colorNames: previewCells
        ? [...new Set(previewCells.filter((v) => v >= 0))].map(
            (id) => paletteCodes[id],
          )
        : undefined,
    });
    const prompt = repairPromptFor(facts);
    const body = repairRequest(prompt, sendUrl, {
      flatten: !svc.capabilities.negativePrompt,
    });

    const images: string[] = [];
    let failure = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await callAI("generate", body, ctrl.signal, epoch);
        if (ctrl.signal.aborted) return;
        const image = (out as { image?: string }).image;
        if (image) images.push(image);
        else failure = "AI 没有返回图片";
      } catch (e) {
        if (ctrl.signal.aborted) return;
        failure = e instanceof Error ? e.message : "AI 修图失败";
        break;
      }
    }

    try {
      const outcome = await gridFromRepairedImages(images, {
        ...input,
        failureReason: failure || undefined,
      });
      if (ctrl.signal.aborted) return;
      if (!outcome.image) {
        if (!hadLocal) {
          setRepaired(null);
          setRepairKind(null);
        }
        setRepairError(outcome.reason ?? "AI 修图未生效，已保留本地识别结果");
      } else {
        setRepaired(outcome);
        setRepairKind("ai");
        if (outcome.fellBack && outcome.reason) setRepairError(outcome.reason);
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (!hadLocal) {
        setRepaired(null);
        setRepairKind(null);
      }
      setRepairError(e instanceof Error ? e.message : "AI 修图失败");
    } finally {
      if (repairTask.current === ctrl) {
        repairTask.current = null;
        setBusy(false);
      }
    }
  }, [
    warpedUrl,
    result,
    busy,
    cols,
    rows,
    kind,
    stockOnly,
    stockedIds,
    previewCells,
    repairKind,
    repaired,
  ]);

  // Pure local structural repair: fill interior holes and fold near-duplicate
  // colours. It needs no API key and no network, so it is a first-class action
  // rather than a hidden fallback behind a failed AI call.
  function runLocalRepair() {
    if (!result) return;
    setRepairError("");
    setRepaired(
      localRepair({
        warped: warpedUrl,
        cols,
        rows,
        grid: result.grid,
        allowedPaletteIds: stockOnly ? stockedIds : undefined,
      }),
    );
    setRepairKind("local");
  }

  // --- render --------------------------------------------------------------
  return (
    <Popup title="实拍还原" close={close} wide>
      <div className="scan5">
        {error && (
          <p className="scan-error" role="alert">
            {error}
          </p>
        )}

        {step === 1 && (
          <section className="scan-step">
            <h3>1　选择照片</h3>
            <p className="scan-hint">
              把拼豆板放平，尽量从正上方拍，四角都要露出来。图片只在当前页面处理，不会上传。
            </p>
            <label className="scan-drop">
              <input
                type="file"
                accept="image/*"
                onChange={(e) => pick(e.target.files?.[0])}
                hidden
              />
              {busy ? "正在读取…" : "选择或拖入一张照片"}
            </label>
            <div className="scan-row">
              <span>板规</span>
              <div className="scan-chips" role="group" aria-label="板规">
                {SIZE_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    aria-pressed={cols === p.w && rows === p.h}
                    onClick={() => {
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
                    onClick={() => setSpecChoice(s)}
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
                value={cols}
                onChange={(e) => {
                  const w = Math.max(4, Math.min(128, Number(e.target.value) || 0));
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
                value={rows}
                onChange={(e) => {
                  const h = Math.max(4, Math.min(128, Number(e.target.value) || 0));
                  setRows(h);
                  setSpecChoice(specForSize(cols, h));
                }}
              />
            </div>
            <div className="scan-row">
              <span>实拍类型</span>
              <div className="scan-chips" role="group" aria-label="实拍类型">
                <button
                  type="button"
                  aria-pressed={kind === "pegboard_wip"}
                  onClick={() => setKind("pegboard_wip")}
                >
                  钉板半成品
                </button>
                <button
                  type="button"
                  aria-pressed={kind === "ironed_piece"}
                  onClick={() => setKind("ironed_piece")}
                >
                  已熨烫成品
                </button>
              </div>
            </div>
          </section>
        )}

        {step === 2 && pixels && (
          <section className="scan-step">
            <h3>2　对齐四个角</h3>
            <p className="scan-hint">
              把四个控制点拖到板子的四个角上（按左上、右上、右下、左下）。网格线贴合板面就说明对准了。
            </p>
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
            <div className="scan-actions">
              <button
                type="button"
                className="line5"
                onClick={() => {
                  cancelRepair();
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
              <button
                type="button"
                className="solid5"
                onClick={runScan}
                disabled={busy || !corners}
              >
                {busy ? "识别中…" : "开始识别"}
              </button>
            </div>
          </section>
        )}

        {step === 3 && result && previewCells && (
          <section className="scan-step">
            <h3>3　核对豆稿</h3>
            <div className="scan-toggle" role="group" aria-label="对照方式">
              {(
                [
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
            <div className={"scan-compare " + overlay}>
              {overlay !== "grid" && warpedUrl && (
                <figure>
                  <img src={warpedUrl} alt="正交拉直后的实拍图" />
                  <figcaption>拉直图</figcaption>
                </figure>
              )}
              {overlay !== "warped" && (
                <figure>
                  <div
                    className="scan-grid"
                    data-picking={pickMode !== "none" ? "true" : "false"}
                    style={{
                      gridTemplateColumns: `repeat(${cols}, 1fr)`,
                      aspectRatio: `${cols} / ${rows}`,
                    }}
                  >
                    {previewCells.map((v, i) => {
                      const low =
                        !repaired && result.lowConfidenceCells.includes(i);
                      const seed = emptySeeds.includes(i);
                      const anchor = anchors.some((a) => a.cellIndex === i);
                      const pale = v >= 0 && isPaleColor(v);
                      const cls = [
                        low ? "low" : "",
                        seed ? "seed" : "",
                        anchor ? "anchor" : "",
                        pale ? "pale" : "",
                      ]
                        .filter(Boolean)
                        .join(" ");
                      return (
                        <span
                          key={i}
                          className={cls || undefined}
                          data-seed={seed ? "true" : undefined}
                          data-anchor={anchor ? "true" : undefined}
                          style={{
                            ...(v >= 0 ? { background: colorOf(v) } : {}),
                            ...(pickMode !== "none"
                              ? { cursor: "crosshair" }
                              : {}),
                          }}
                          onClick={() => {
                            if (pickMode === "none") return;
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
                  <figcaption>豆稿</figcaption>
                </figure>
              )}
            </div>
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
                {(emptySeeds.length > 0 || anchors.length > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setEmptySeeds([]);
                      setAnchors([]);
                      setPickMode("none");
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
                onClick={runLocalRepair}
                disabled={busy || !result}
              >
                本机结构修补
              </button>
              <button
                type="button"
                className="line5"
                onClick={runRepair}
                disabled={busy || !warpedUrl}
              >
                {busy
                  ? "AI 修图中…"
                  : repaired && repairKind === "ai"
                    ? "再修一次"
                    : "AI 修图"}
              </button>
              {busy && repairTask.current && (
                <button
                  type="button"
                  className="line5"
                  onClick={() => {
                    repairTask.current?.abort();
                    repairTask.current = null;
                    setBusy(false);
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
                    setRepaired(null);
                    setRepairKind(null);
                    setRepairError("");
                  }}
                >
                  {repairKind === "local" ? "撤销修补" : "撤销修图"}
                </button>
              )}
              <span className="scan-hint">
                {repaired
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
            </details>
            <div className="scan-row">
              <label htmlFor="scan-sens">空位灵敏度</label>
              <input
                id="scan-sens"
                type="range"
                min={0}
                max={100}
                value={sensitivity}
                onChange={(e) => setSensitivity(Number(e.target.value))}
              />
              <span>{sensitivity}</span>
            </div>
            <div className="scan-row scan-checks">
              <label>
                <input
                  type="checkbox"
                  checked={shading}
                  onChange={(e) => setShading(e.target.checked)}
                />
                抵消明暗渐变
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={stockOnly}
                  onChange={(e) => setStockOnly(e.target.checked)}
                />
                仅用豆仓有货色号
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={limitColors}
                  onChange={(e) => setLimitColors(e.target.checked)}
                />
                限色归并到 12 色
              </label>
            </div>
            <div className="scan-actions">
              <button
                type="button"
                className="line5"
                onClick={() => {
                  cancelRepair();
                  setStep(2);
                }}
              >
                重放四角
              </button>
              <button
                type="button"
                className="solid5"
                onClick={() =>
                  create(
                    previewGrid ?? result!.grid,
                    cols,
                    rows,
                    warpedUrl || undefined,
                    specChoice,
                  )
                }
              >
                进入像素编辑
              </button>
            </div>
          </section>
        )}
      </div>
    </Popup>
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
