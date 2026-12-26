import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Popup } from "./common";
import {
  loadImage,
  pixelsToDataUrl,
  readFileAsDataUrl,
  renderImageCanvas,
  validateImageFile,
} from "./image-io";
import {
  alignLatticePhase,
  buildPreselectedPalette,
  validBoardSize,
  computeHomography,
  reconcileVlmAndLatticeDims,
  warpBoardImage,
  isConvexClockwiseQuad,
  type AnchorCalibration,
  type BoardScanBackgroundType,
  type BoardScanKind,
  type QuadCorners,
} from "../algorithm/board-scan";
import { defaultQuadCorners } from "../algorithm/homography";
import { buildSuspectMask } from "../algorithm/draft-repair";
import {
  ScanUploadStep,
  ScanKindPicker,
  loadImageFile,
  specForSize,
} from "./scan/ScanUploadStep";
import { ScanQuadCanvas } from "./scan/ScanQuadCanvas";
import { ScanOverlay } from "./scan/ScanOverlay";
import { ScanReviewGrid, type PickMode } from "./scan/ScanReviewGrid";
import { ScanCalibrationPanel } from "./scan/ScanCalibrationPanel";
import { ScanRepairPanel } from "./scan/ScanRepairPanel";
import {
  resampleRectRgba,
  scanGeometry,
  solveScan,
  type ScanPixels,
  type ScanSnapshot,
  type Region,
} from "./scan/scan-geometry";
import { paletteCodes, paletteHex } from "../algorithm/color";
import { rotateRgba90Clockwise } from "../algorithm/image-rotate";
import {
  AI,
  callAI,
  canConfigureAI,
  currentAIService,
  onAIServiceChange,
} from "./AI";
import { GridSizeBar } from "./GridSizeBar";
import {
  OrthoGridCalibrator,
  ZERO_CALIBRATION,
  calibrationCropPixels,
  isZeroCalibration,
  latticeToCalibration,
  type OrthoCalibration,
} from "./OrthoGridCalibrator";
import { PreselectedPaletteBar } from "./PreselectedPaletteBar";
import {
  applyGridPatches,
  gridFromRepairedImages,
  localRepair,
  renderPatchReferencePair,
  repairFactsFrom,
  repairRequest,
  type GridPatchItem,
  type RepairOutcome,
  type RepairScope,
} from "./scan-repair-ai";
import { repairPromptFor } from "./prompt-registry";
import { BeamAction, PixelMosaicStageLoader } from "./fx";
import "./board-scan.css";

// Downscale a data URL so the request body stays under the gateway's image
// limit. Returns the original URL when it already fits or Canvas is unavailable.
async function limitImageDataUrl(
  url: string,
  maxEdge = 1024,
): Promise<string> {
  const img = await loadImage(url);
  if (Math.max(img.width, img.height) <= maxEdge) return url;
  const canvas = renderImageCanvas(img, img.width, img.height, { maxEdge });
  return canvas?.toDataURL("image/png") ?? url;
}

type Step = 1 | 2 | 3;
type MobileSection = "all" | "grid" | "palette" | "repair";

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
  watermarkRegions?: Region[];
  confidence?: number;
};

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
  const [pixels, setPixels] = useState<ScanPixels | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [patching, setPatching] = useState(false);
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
  const [step2View, setStep2View] = useState<"quad" | "ortho">("quad");
  const [calibration, setCalibration] =
    useState<OrthoCalibration>(ZERO_CALIBRATION);

  const [sensitivity, setSensitivity] = useState(50);
  const [shading, setShading] = useState(true);
  const [stockOnly, setStockOnly] = useState(false);
  const [limitColors, setLimitColors] = useState(false);
  const [emptySeeds, setEmptySeeds] = useState<number[]>([]);
  const [anchors, setAnchors] = useState<AnchorCalibration[]>([]);
  const [pickMode, setPickMode] = useState<PickMode>("none");
  const [anchorColor, setAnchorColor] = useState("H1");
  const [repairKind, setRepairKind] = useState<
    "ai" | "ai_patch" | "local" | null
  >(null);
  const [repairScope, setRepairScope] =
    useState<RepairScope>("local_guarded");
  const [compareStage, setCompareStage] = useState<"after" | "before">("after");
  const [highlightDiff, setHighlightDiff] = useState(true);
  const [mobileSection, setMobileSection] = useState<MobileSection>("all");
  const [showGridLines, setShowGridLines] = useState(true);
  const [confirmedPaletteIds, setConfirmedPaletteIds] = useState<number[]>([]);
  const [aiDefaultPaletteIds, setAiDefaultPaletteIds] = useState<number[]>([]);
  const [useConfirmedPalette, setUseConfirmedPalette] = useState(false);
  const [spotlightId, setSpotlightId] = useState<number | null>(null);
  const [manualInpaintRegions, setManualInpaintRegions] = useState<Region[]>([]);
  const [draftInpaintBox, setDraftInpaintBox] = useState<Region | null>(null);
  const [watermarkRepair, setWatermarkRepair] = useState(true);
  const [vlmReconcile, setVlmReconcile] = useState<{
    vlmCols: number;
    vlmRows: number;
    fineCols: number;
    fineRows: number;
    factor: number;
    usingFine: boolean;
  } | null>(null);
  const [cachedScan, setCachedScan] = useState<ScanSnapshot | null>(null);
  const result = cachedScan?.result ?? null;
  const warpedUrl = cachedScan?.warpedUrl ?? "";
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
    setPatching(false);
    setExternalBusy(false);
    setRepairError("");
  }, []);

  function beginTask() {
    invalidate();
    const generation = scanGenRef.current;
    const epoch = currentAIService().epoch;
    const ctrl = new AbortController();
    activeTask.current = ctrl;
    const live = () =>
      activeTask.current === ctrl &&
      !ctrl.signal.aborted &&
      scanGenRef.current === generation &&
      currentAIService().epoch === epoch;
    return {
      signal: ctrl.signal,
      live,
      finish() {
        if (!live()) return;
        activeTask.current = null;
        setBusy(false);
        setAnalyzing(false);
        setPatching(false);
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

  const [overlay, setOverlay] = useState<
    "overlay" | "calibrate" | "compare" | "warped" | "grid"
  >("overlay");
  const [overlayOpacity, setOverlayOpacity] = useState(65);
  const [holdOriginal, setHoldOriginal] = useState(false);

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
      setCorners(defaultQuadCorners(px.width, px.height));
      setStep2View("quad");
      setCalibration(ZERO_CALIBRATION);
      setCachedScan(null);
      setVisionAnalysis(null);
      setVlmReconcile(null);
      setConfirmedPaletteIds([]);
      setAiDefaultPaletteIds([]);
      setUseConfirmedPalette(false);
      setSpotlightId(null);
      setManualInpaintRegions([]);
      setDraftInpaintBox(null);
      setOverlay("overlay");
      setMobileSection("all");
      setCompareStage("after");
      if (sizeValid) setStep(2);
    } catch (err) {
      if (task.live()) {
        setError(err instanceof Error ? err.message : "无法读取这张图片");
      }
    } finally {
      task.finish();
    }
  }

  function moveCorner(dragging: number, p: { x: number; y: number }) {
    invalidate();
    setError("");
    setVisionAnalysis(null);
    setVlmReconcile(null);
    setCalibration(ZERO_CALIBRATION);
    setCorners((prev) => {
      if (!prev) return prev;
      const next: QuadCorners = [prev[0], prev[1], prev[2], prev[3]];
      const moved = [...next] as { x: number; y: number }[];
      moved[dragging] = { x: p.x, y: p.y };
      return [moved[0], moved[1], moved[2], moved[3]] as QuadCorners;
    });
  }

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
    setCorners(defaultQuadCorners(next.width, next.height));
    setStep2View("quad");
    setCalibration(ZERO_CALIBRATION);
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
    setCompareStage("after");
    setRepairError("");
  }

  // --- step 3: rectified preview -------------------------------------------
  const mergedWatermarkRegions = useMemo(
    () => [
      ...(visionAnalysis?.watermarkRegions ?? []),
      ...manualInpaintRegions,
    ],
    [visionAnalysis, manualInpaintRegions],
  );

  const retune = useCallback(() => {
    invalidate();
    setRepaired(null);
    setRepairKind(null);
    setCompareStage("after");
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

  const confirmedColorLabels = useMemo(() => {
    if (!effectiveRepairAllowed || effectiveRepairAllowed.length === 0) {
      return undefined;
    }
    return effectiveRepairAllowed
      .map((id) => {
        const code = paletteCodes[id];
        const hex = paletteHex[id];
        return code && hex ? `${code} ${hex.toUpperCase()}` : "";
      })
      .filter(Boolean);
  }, [effectiveRepairAllowed]);

  const stockKey = allowed?.join(",");
  const latestAllowed = useRef(allowed);
  useLayoutEffect(() => {
    if (latestAllowed.current?.join(",") !== stockKey) retune();
    latestAllowed.current = allowed;
  }, [allowed, stockKey, retune]);
  const maxColors = limitColors ? 12 : undefined;

  function scanOptions(
    vision: VisionAnalysis | null,
    regions: readonly Region[],
    preselectedIds?: readonly number[],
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
    return {
      scanKind: kind,
      emptySensitivity: sensitivity,
      shadingCompensation: shading,
      allowedPaletteIds: allowed,
      preselectedPaletteIds: preselectedIds,
      estimatedColorCount: vision?.estimatedColorCount ?? undefined,
      watermarkInpaint: watermarkRepair,
      maxColors,
      backgroundType,
      watermarkRegions: regions.length ? regions : undefined,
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
      const options = scanOptions(vision, activeRegions);
      const geometry = scanGeometry({
        pixels,
        corners,
        targetCols,
        targetRows,
        cal,
        getOrthoBase,
        options,
      });
      let nextPreselected = activePoolIds;
      if (opts.autoPreselectPalette) {
        const autoIds = buildPreselectedPalette(
          geometry.features,
          targetCols,
          targetRows,
          options,
        );
        setAiDefaultPaletteIds(autoIds);
        setConfirmedPaletteIds(autoIds);
        setUseConfirmedPalette(autoIds.length > 0);
        nextPreselected = autoIds.length ? autoIds : undefined;
      }
      const next = solveScan(geometry, {
        ...options,
        preselectedPaletteIds: nextPreselected,
      });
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
      setCompareStage("after");
      setRepairError("");
      setCachedScan(next);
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
      if (task.live()) {
        setRepairError(e instanceof Error ? e.message : "AI 视觉分析失败");
      }
    } finally {
      task.finish();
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
      const next = solveScan(cachedScan, {
        ...scanOptions(visionAnalysis, mergedWatermarkRegions, activePoolIds),
        emptySeedCells: emptySeeds.length ? emptySeeds : undefined,
        anchors: anchors.length ? anchors : undefined,
      });
      if (next !== cachedScan) setCachedScan(next);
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

  const suspectInfo = useMemo(() => {
    if (!result) return null;
    return buildSuspectMask({
      grid: result.grid,
      w: cols,
      h: rows,
      lowConfidenceCells: result.lowConfidenceCells,
      inpaintedWatermarkCells: watermarkRepair
        ? result.inpaintedWatermarkCells
        : undefined,
      watermarkRegions: watermarkRepair ? mergedWatermarkRegions : undefined,
      emptySeeds,
      anchors,
      bufferRadius: 1,
    });
  }, [
    result,
    cols,
    rows,
    watermarkRepair,
    mergedWatermarkRegions,
    emptySeeds,
    anchors,
  ]);

  // Committed draft vs visual stage preview (which allows temporary before/after compare).
  const commitGrid = repaired?.grid ?? result?.grid ?? null;
  const commitCells =
    sizeValid && commitGrid?.length === cols * rows ? commitGrid : null;
  const stageGrid =
    repaired && compareStage === "before"
      ? (result?.grid ?? repaired.grid)
      : commitGrid;
  const stageCells =
    sizeValid && stageGrid?.length === cols * rows ? stageGrid : null;

  const countsByColor = useMemo(() => {
    const m = new Map<number, number>();
    if (!commitCells) return m;
    for (const v of commitCells) {
      if (v >= 0) m.set(v, (m.get(v) ?? 0) + 1);
    }
    return m;
  }, [commitCells]);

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
  const colorsUsed = countsByColor.size;

  function candidateError(grid: readonly number[]) {
    if (!sizeValid || grid.length !== cols * rows) {
      return "格数与尺寸不一致，请重新识别";
    }
    const ids = new Set(grid.filter((id) => id >= 0));
    if (maxColors && ids.size > maxColors) {
      return "颜色超过限色上限，请重新识别";
    }
    const current = latestAllowed.current;
    if (stockOnly && (!current || [...ids].some((id) => !current.includes(id))))
      return "库存色号不足或已变化，请重新识别或取消仅用有货色号";
    return "";
  }

  function acceptCandidate(
    outcome: RepairOutcome,
    nextKind: "ai" | "ai_patch" | "local",
  ) {
    const problem = candidateError(outcome.grid);
    if (problem) return setRepairError(problem);
    setCompareStage("after");
    setHighlightDiff(true);
    setRepaired(outcome);
    setRepairKind(nextKind);
  }

  async function runPatch() {
    if (!warpedUrl || !result || busy || analyzing || patching) return;
    const svc = currentAIService();
    if (!svc.connected || svc.capabilities.visionAnalyze === false) {
      setRepairError("请先连接支持视觉分析的 AI 服务");
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        `将向 ${svc.name}（${svc.visionModel}）发送带行列标尺的实拍图与当前豆稿进行 AI 补丁精修，可能产生费用。确认调用？`,
      )
    ) {
      return;
    }

    const hadPrevious = !!repaired;
    const task = beginTask();
    setPatching(true);
    setRepairError("");
    try {
      const { warpedImage, draftImage } = await renderPatchReferencePair({
        warpedUrl,
        grid: result.grid,
        cols,
        rows,
        suspectMask:
          repairScope === "local_guarded" ? suspectInfo?.mask : undefined,
      });
      if (!task.live()) return;

      const allowedPalette =
        effectiveRepairAllowed && effectiveRepairAllowed.length > 0
          ? effectiveRepairAllowed.map((id) => ({
              code: paletteCodes[id],
              hex: paletteHex[id],
            }))
          : undefined;

      const coreSet = new Set(suspectInfo?.coreCells ?? []);
      const orderedSuspects = suspectInfo
        ? [
            ...suspectInfo.coreCells,
            ...suspectInfo.suspectCells.filter((i) => !coreSet.has(i)),
          ]
        : [];
      const suspectCells = orderedSuspects.slice(0, 240).map((idx) => {
        const gx = idx % cols;
        const gy = (idx - gx) / cols;
        const id = result.grid[idx];
        return {
          col: gx + 1,
          row: gy + 1,
          currentCode: id >= 0 ? (paletteCodes[id] ?? "EMPTY") : "EMPTY",
        };
      });

      const out = await callAI(
        "patch",
        {
          confirm: true,
          scanKind: kind,
          cols,
          rows,
          warpedImage,
          draftImage,
          allowedPalette,
          suspectCells,
        },
        task.signal,
        pinnedEpoch,
      );
      if (!task.live()) return;

      const rawPatches = Array.isArray((out as { patches?: unknown }).patches)
        ? (out as { patches: GridPatchItem[] }).patches
        : [];
      const outcome = applyGridPatches(rawPatches, {
        cols,
        rows,
        grid: result.grid,
        allowedPaletteIds: effectiveRepairAllowed,
        suspectMask: suspectInfo?.mask,
        repairScope,
      });
      if (outcome.fellBack) {
        if (!hadPrevious) {
          setRepaired(null);
          setRepairKind(null);
        }
        setRepairError(
          outcome.reason ?? "AI 未发现需修改的可疑格，已保留当前豆稿",
        );
      } else {
        acceptCandidate(outcome, "ai_patch");
      }
    } catch (e) {
      if (!task.live()) return;
      if (!hadPrevious) {
        setRepaired(null);
        setRepairKind(null);
      }
      setRepairError(e instanceof Error ? e.message : "AI 补丁精修失败");
    } finally {
      task.finish();
    }
  }

  async function runRepair() {
    if (!warpedUrl || !result || busy || analyzing || patching) return;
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

    const hadLocal =
      (repairKind === "local" || repairKind === "ai_patch") && !!repaired;
    const task = beginTask();
    setBusy(true);
    try {
      const sendUrl = await limitImageDataUrl(warpedUrl, 1024).catch(
        () => warpedUrl,
      );
      if (!task.live()) return;
      const facts = repairFactsFrom({
        cols,
        rows,
        grid: result.grid,
        lowConfidence: result.lowConfidenceCells.length,
        kind,
        stockOnly,
        confirmedColors: confirmedColorLabels,
      });
      const prompt = repairPromptFor({
        ...facts,
        dominantColors: confirmedColorLabels
          ? undefined
          : visionAnalysis?.dominantColors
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
        warped: sendUrl,
        cols,
        rows,
        grid: result.grid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
        suspectMask: suspectInfo?.mask,
        repairScope,
        failureReason: failure || undefined,
      });
      if (!task.live()) return;
      if (!outcome.image || outcome.fellBack) {
        if (!hadLocal) {
          setRepaired(null);
          setRepairKind(null);
        }
        setRepairError(outcome.reason ?? "AI 修图未生效，已保留本地识别结果");
      } else {
        acceptCandidate(outcome, "ai");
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

  function runLocalRepair() {
    if (!result) return;
    invalidate();
    acceptCandidate(
      localRepair({
        warped: warpedUrl,
        cols,
        rows,
        grid: result.grid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
      }),
      "local",
    );
  }

  async function importExternalChart(file: File | undefined) {
    if (!file || !result) return;
    try {
      validateImageFile(file, {
        maxBytes: 20 * 1024 * 1024,
        sizeError: "图片体积需在 20 MB 以内",
        typeError: "仅支持 PNG、JPEG 或 WebP 图片，不接受 SVG 或其他格式",
      });
    } catch (error) {
      invalidate();
      setRepairError((error as Error).message);
      return;
    }
    const task = beginTask();
    setExternalBusy(true);
    try {
      const rawUrl = await readFileAsDataUrl(
        file,
        "无法读取这张图片",
        task.signal,
      );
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
        repairScope: "full_redraw",
        alignToReference: false,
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
    svc.connected &&
    svc.capabilities.referenceImage !== true &&
    (svc.capabilities.imageGenerate === false || !svc.model);
  const repairDisabledReason = !svc.connected
    ? "请先连接支持参考图的 AI 服务"
    : svc.capabilities.referenceImage !== true
      ? "当前模型不支持参考图修图，请切换支持改绘的模型"
      : "";
  const patchDisabledReason = !svc.connected
    ? "请先连接 AI 服务"
    : svc.capabilities.visionAnalyze === false
      ? "当前服务不支持视觉分析"
      : "";

  const activeDiffCells =
    repaired && highlightDiff && compareStage === "after"
      ? repaired.changedCells
      : undefined;

  const gridNode = stageCells && (
    <ScanReviewGrid
      previewCells={stageCells}
      cols={cols}
      rows={rows}
      lowConfidenceCells={
        repaired && compareStage === "after"
          ? undefined
          : result?.lowConfidenceCells
      }
      diffCells={activeDiffCells}
      emptySeeds={emptySeeds}
      anchors={anchors}
      spotlightId={spotlightId}
      pickMode={pickMode}
      onPick={(i) => {
        retune();
        if (pickMode === "empty") {
          setEmptySeeds((prev) => (prev.includes(i) ? prev : [...prev, i]));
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

  const stageAspectVars = {
    "--scan-cols": cols,
    "--scan-rows": rows,
  } as CSSProperties;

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

            {!sizeValid && (
              <p className="scan-error" role="alert">
                宽高必须是 4 到 128 的整数
              </p>
            )}
            {initialSize &&
              (initialSize.w !== cols ||
                initialSize.h !== rows ||
                (specLocked && specChoice !== spec)) && (
                <p className="scan-hint">
                  尺寸改变或已扣库后改规格将另存为新作品，保留原稿。
                </p>
              )}

            {step === 1 && (
              <ScanUploadStep
                kind={kind}
                changeKind={changeKind}
                busy={busy}
                hasPhoto={!!pixels}
                sizeValid={sizeValid}
                cols={cols}
                rows={rows}
                specChoice={specChoice}
                pick={pick}
                onContinue={() => setStep(2)}
                onSize={(w, h) => {
                  invalidate();
                  setSizeTouched(true);
                  setCols(w);
                  setRows(h);
                  setSpecChoice(specForSize(w, h));
                }}
                onSpec={(next) => {
                  invalidate();
                  setSpecChoice(next);
                }}
              />
            )}

            {step === 2 && pixels && (
              <section
                className="scan-step scan-step-align"
                style={stageAspectVars}
              >
                <div className="scan-step-head">
                  <h3>2　对齐四个角</h3>
                </div>
                <div className="scan-workbench">
                  <div className="scan-col-stage">
                    <div className="scan-row">
                      <div
                        className="scan-chips"
                        role="group"
                        aria-label="对齐视图"
                      >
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
                    <div className="scan-stage-frame">
                      {step2View === "quad" ? (
                        <ScanQuadCanvas
                          pixels={pixels}
                          corners={corners}
                          cols={cols}
                          rows={rows}
                          calibration={calibration}
                          validQuad={validQuad}
                          sizeValid={sizeValid}
                          setProjectionFailed={setProjectionFailed}
                          onMove={moveCorner}
                        />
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
                      <PixelMosaicStageLoader
                        active={analyzing}
                        label="正在识别主体框、行列格数与本征色盘…"
                        orbState="searching"
                      />
                    </div>
                    {!aligned && (
                      <p className="scan-error" role="alert">
                        请调整四角，按顺时针围成有足够面积的凸四边形，避免重叠或交叉。
                      </p>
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
                  </div>

                  <div className="scan-col-controls">
                    <div className="scan-controls-scroll">
                      <div className="scan-row">
                        <ScanKindPicker kind={kind} changeKind={changeKind} />
                      </div>
                      <p className="scan-hint">
                        {step2View === "quad"
                          ? "把四个控制点拖到板子的四个角上（按左上、右上、右下、左下），再切「正视角调网格」可像平面图纸一样直接拖四边与查看首尾 5×5 放大镜。"
                          : "照片已按四角拉成正视角平面：拖动蓝色四边或框内平移网格，观察左上/右下双联放大镜使首尾圆豆同时居中。"}
                      </p>
                      <GridSizeBar
                        cols={cols}
                        rows={rows}
                        onCommit={commitGridSize}
                        onAutoLock={() => autoLockSize(false)}
                        autoLockDisabled={busy || analyzing || !aligned}
                      />
                      {repairError && (
                        <p className="scan-error" role="alert">
                          {repairError}
                        </p>
                      )}
                      {analyzing && (
                        <div className="scan-repair">
                          <button
                            type="button"
                            className="line5"
                            onClick={invalidate}
                          >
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
                          {visionAnalysis.estimatedCols &&
                          visionAnalysis.estimatedRows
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
                    </div>

                    <div className="scan-actions scan-actions-pinned">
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
                          <BeamAction
                            active={Boolean(!busy && !analyzing && aligned)}
                            strength={0.7}
                          >
                            <button
                              type="button"
                              className="solid5"
                              onClick={runAnalyze}
                              disabled={busy || analyzing || !aligned}
                            >
                              {analyzing ? "视觉分析中…" : "AI 智能识别"}
                            </button>
                          </BeamAction>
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
                  </div>
                </div>
              </section>
            )}

            {step === 3 && result && stageCells && (
              <section
                className="scan-step scan-step-verify"
                data-calibrate={overlay === "calibrate" ? "true" : "false"}
                style={stageAspectVars}
              >
                <div className="scan-step-head">
                  <h3>3　核对豆稿</h3>
                </div>
                <div className="scan-workbench">
                  <div className="scan-col-stage">
                    <p className="scan-stats">
                      {cols} × {rows} 格　{occupied} 颗　{colorsUsed} 色
                      {lowConf > 0 && `　${lowConf} 格把握不大（虚线标出）`}
                      {repaired &&
                        `　${
                          repairKind === "local"
                            ? "本机修补后"
                            : repairKind === "ai_patch"
                              ? "AI 补丁精修后"
                              : "AI 修图后"
                        }　可拼性 ${repaired.scoreBefore} → ${repaired.scoreAfter}`}
                    </p>
                    <div className="scan-stage-toolbar">
                      <div
                        className="scan-toggle"
                        role="group"
                        aria-label="对照方式"
                      >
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
                      {repaired && (
                        <div className="scan-diff-bar">
                          <div
                            className="scan-chips"
                            role="group"
                            aria-label="修图前后对照"
                          >
                            <button
                              type="button"
                              aria-pressed={compareStage === "after"}
                              onClick={() => setCompareStage("after")}
                            >
                              修后结果
                            </button>
                            <button
                              type="button"
                              aria-pressed={compareStage === "before"}
                              onClick={() => setCompareStage("before")}
                            >
                              对比修前
                            </button>
                          </div>
                          <button
                            type="button"
                            className="line5 scan-diff-toggle"
                            aria-pressed={
                              highlightDiff && compareStage === "after"
                            }
                            disabled={compareStage === "before"}
                            onClick={() => setHighlightDiff((v) => !v)}
                          >
                            高亮改动格（{repaired.changedCells.length} 格）
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="scan-stage-frame">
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
                        <ScanOverlay
                          cols={cols}
                          rows={rows}
                          warpedUrl={warpedUrl}
                          overlayOpacity={overlayOpacity}
                          setOverlayOpacity={setOverlayOpacity}
                          holdOriginal={holdOriginal}
                          setHoldOriginal={setHoldOriginal}
                          showGridLines={showGridLines}
                          setShowGridLines={setShowGridLines}
                          pickMode={pickMode}
                          manualInpaintRegions={manualInpaintRegions}
                          draftInpaintBox={draftInpaintBox}
                          setDraftInpaintBox={setDraftInpaintBox}
                          onRegion={(box) => {
                            retune();
                            setWatermarkRepair(true);
                            setManualInpaintRegions((prev) => [...prev, box]);
                          }}
                        >
                          {gridNode}
                        </ScanOverlay>
                      ) : (
                        <div className={"scan-compare " + overlay}>
                          {overlay !== "grid" && warpedUrl && (
                            <figure>
                              <img
                                src={warpedUrl}
                                alt="正交拉直后的实拍图"
                              />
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
                      <PixelMosaicStageLoader
                        active={analyzing || patching || busy || externalBusy}
                        label={
                          analyzing
                            ? "正在视觉精校尺寸与本征色盘…"
                            : patching
                              ? "正在对照实拍生成坐标补丁…"
                              : externalBusy
                                ? "正在对齐外部图纸落格…"
                                : "正在采样重绘豆稿…"
                        }
                        orbState={analyzing ? "searching" : "shaping"}
                      />
                    </div>
                  </div>

                  <div className="scan-col-controls">
                    <div
                      className="scan-mobile-tabs scan-chips"
                      role="group"
                      aria-label="精修工具分组"
                    >
                      {(
                        [
                          ["all", "全部展开"],
                          ["grid", "① 网格尺寸"],
                          ["palette", "② 色盘去污"],
                          ["repair", "③ 智能精修"],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={mobileSection === key}
                          onClick={() => setMobileSection(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="scan-controls-scroll">
                      <div
                        className="scan-control-group"
                        data-group="grid"
                        data-mobile-hidden={
                          mobileSection !== "all" && mobileSection !== "grid"
                            ? "true"
                            : undefined
                        }
                      >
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
                                setVlmReconcile({
                                  ...vlmReconcile,
                                  usingFine: nextFine,
                                });
                                commitGridSize(targetC, targetR);
                              }}
                            >
                              {vlmReconcile.usingFine
                                ? `切回 AI 原始估值 ${vlmReconcile.vlmCols}×${vlmReconcile.vlmRows}`
                                : `细分为高频单豆 ${vlmReconcile.fineCols}×${vlmReconcile.fineRows}`}
                            </button>
                          </div>
                        )}
                      </div>

                      <div
                        className="scan-control-group"
                        data-group="palette"
                        data-mobile-hidden={
                          mobileSection !== "all" && mobileSection !== "palette"
                            ? "true"
                            : undefined
                        }
                      >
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
                              prev.length <= 1
                                ? prev
                                : prev.filter((x) => x !== id),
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
                              scanOptions(
                                visionAnalysis,
                                mergedWatermarkRegions,
                              ),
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
                          hasWatermarkRegions={
                            mergedWatermarkRegions.length > 0
                          }
                          watermarkRepair={watermarkRepair}
                          onToggleWatermarkRepair={(next) => {
                            retune();
                            setWatermarkRepair(next);
                          }}
                          inpaintedCount={
                            repaired
                              ? 0
                              : (result?.inpaintedWatermarkCells.length ?? 0)
                          }
                        />
                        <ScanCalibrationPanel
                          pickMode={pickMode}
                          setPickMode={setPickMode}
                          anchorColor={anchorColor}
                          setAnchorColor={setAnchorColor}
                          overlayOn={overlay === "overlay"}
                          showOverlay={() => setOverlay("overlay")}
                          seedCount={emptySeeds.length}
                          anchorCount={anchors.length}
                          clearCalibration={() => {
                            setEmptySeeds([]);
                            setAnchors([]);
                          }}
                          manualInpaintRegions={manualInpaintRegions}
                          setManualInpaintRegions={setManualInpaintRegions}
                          retune={retune}
                        />
                      </div>

                      <div
                        className="scan-control-group"
                        data-group="repair"
                        data-mobile-hidden={
                          mobileSection !== "all" && mobileSection !== "repair"
                            ? "true"
                            : undefined
                        }
                      >
                        <ScanRepairPanel
                          cols={cols}
                          rows={rows}
                          analyzing={analyzing}
                          patching={patching}
                          busy={busy}
                          canCancel={!!activeTask.current}
                          hasWarp={!!warpedUrl}
                          repaired={repaired}
                          repairKind={repairKind}
                          repairScope={repairScope}
                          setRepairScope={setRepairScope}
                          suspectCount={suspectInfo?.suspectCells.length ?? 0}
                          confirmedColorLabels={confirmedColorLabels}
                          repairDisabledReason={repairDisabledReason}
                          patchDisabledReason={patchDisabledReason}
                          visionOnlySession={visionOnlySession}
                          hasAnalysis={!!visionAnalysis}
                          connected={svc.connected}
                          repairError={repairError}
                          setRepairError={setRepairError}
                          runAnalyze={runAnalyze}
                          runPatch={runPatch}
                          invalidate={invalidate}
                          runLocalRepair={runLocalRepair}
                          runRepair={runRepair}
                          retune={retune}
                          copiedSpell={copiedSpell}
                          setCopiedSpell={setCopiedSpell}
                          externalBusy={externalBusy}
                          importExternalChart={importExternalChart}
                        />
                        <div className="scan-row">
                          <label htmlFor="scan-sens">空位灵敏度</label>
                          <input
                            id="scan-sens"
                            type="range"
                            min={0}
                            max={100}
                            value={sensitivity}
                            onChange={(e) => {
                              retune();
                              setSensitivity(Number(e.target.value));
                            }}
                          />
                          <span>{sensitivity}</span>
                        </div>
                        <div className="scan-row scan-checks">
                          <label>
                            <input
                              type="checkbox"
                              checked={shading}
                              onChange={(e) => {
                                retune();
                                setShading(e.target.checked);
                              }}
                            />
                            抵消明暗渐变
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={stockOnly}
                              disabled={!stockOnly && !stockedIds}
                              onChange={(e) => {
                                retune();
                                setStockOnly(e.target.checked);
                              }}
                            />
                            仅用豆仓有货色号
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              checked={limitColors}
                              onChange={(e) => {
                                retune();
                                setLimitColors(e.target.checked);
                              }}
                            />
                            限色归并到 12 色
                          </label>
                        </div>
                      </div>
                    </div>

                    <div className="scan-actions scan-actions-pinned">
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
                        disabled={
                          !sizeValid || commitGrid?.length !== cols * rows
                        }
                        onClick={() => {
                          const grid = commitGrid ?? result.grid;
                          const problem = candidateError(grid);
                          if (problem) return setRepairError(problem);
                          invalidate();
                          create(
                            grid,
                            cols,
                            rows,
                            warpedUrl || undefined,
                            specChoice,
                          );
                        }}
                      >
                        进入像素编辑
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </div>
        </>
      </Popup>
      {configOpen && canConfigureAI && <AI close={closeConfig} />}
    </>
  );
}
