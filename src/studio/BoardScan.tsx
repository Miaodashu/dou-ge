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
  spec = "MARD · 2.6 mm",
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
  const [pickMode, setPickMode] = useState<
    "none" | "empty" | "white" | "black"
  >("none");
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
      if ((stock[spec + "/" + paletteCodes[i]] ?? 0) > 0) ids.push(i);
    }
    return ids.length ? ids : undefined;
  }, [stock, spec]);

  const [result, setResult] = useState<BoardScanResult | null>(null);
  const [warpedUrl, setWarpedUrl] = useState("");
  const [overlay, setOverlay] = useState<"compare" | "warped" | "grid">(
    "compare",
  );

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // --- step 1: pick a photo ------------------------------------------------
  const pick = useCallback(async (file: File | undefined) => {
    if (!file) return;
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
  }, []);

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

  // --- step 3: rectified preview -------------------------------------------
  function runScan() {
    if (!pixels || !corners) return;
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

    const ctrl = new AbortController();
    repairTask.current = ctrl;
    setBusy(true);
    setRepairError("");
    const input = {
      warped: warpedUrl,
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
    const body = repairRequest(prompt, warpedUrl, {
      flatten: !svc.capabilities.negativePrompt,
    });

    const images: string[] = [];
    let failure = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await callAI("generate", body, ctrl.signal);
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
        setRepaired(null);
        setRepairError(outcome.reason ?? "AI 修图未生效，已保留本地识别结果");
      } else {
        setRepaired(outcome);
        if (outcome.fellBack && outcome.reason) setRepairError(outcome.reason);
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setRepaired(null);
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
  ]);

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
                    }}
                  >
                    {p.label}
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
                onChange={(e) =>
                  setCols(
                    Math.max(4, Math.min(128, Number(e.target.value) || 0)),
                  )
                }
              />
              <label htmlFor="scan-h">高（格）</label>
              <input
                id="scan-h"
                type="number"
                min={4}
                max={128}
                value={rows}
                onChange={(e) =>
                  setRows(
                    Math.max(4, Math.min(128, Number(e.target.value) || 0)),
                  )
                }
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
                onClick={() => setStep(1)}
              >
                上一步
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
                    style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}
                  >
                    {previewCells.map((v, i) => {
                      const low =
                        !repaired && result.lowConfidenceCells.includes(i);
                      return (
                        <span
                          key={i}
                          className={low ? "low" : undefined}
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
                              const code = pickMode === "white" ? "H1" : "H7";
                              const pid = paletteCodes.indexOf(code);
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
                  aria-pressed={pickMode === "white"}
                  onClick={() =>
                    setPickMode(pickMode === "white" ? "none" : "white")
                  }
                >
                  指认白豆 H1
                </button>
                <button
                  type="button"
                  aria-pressed={pickMode === "black"}
                  onClick={() =>
                    setPickMode(pickMode === "black" ? "none" : "black")
                  }
                >
                  指认黑豆 H7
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
                `　AI 修图后　可拼性 ${repaired.scoreBefore} → ${repaired.scoreAfter}`}
            </p>
            <div className="scan-repair">
              <button
                type="button"
                className="line5"
                onClick={runRepair}
                disabled={busy || !warpedUrl}
              >
                {busy ? "AI 修图中…" : repaired ? "再修一次" : "AI 修图"}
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
                    setRepairError("");
                  }}
                >
                  撤销修图
                </button>
              )}
              <span className="scan-hint">
                {repaired
                  ? repaired.fellBack
                    ? "AI 结果不如本地识别，已保留本地豆稿；可再试一次"
                    : `已按 AI 结果重排豆稿${repaired.candidates > 1 ? `（比较了 ${repaired.candidates} 张）` : ""}；调灵敏度会退回本地结果`
                  : "把拉直图交给 AI 修轮廓与断口，再重新落格"}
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
                onClick={() => setStep(2)}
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
                    spec,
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
