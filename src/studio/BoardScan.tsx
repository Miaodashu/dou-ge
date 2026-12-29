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
  detectBeadHoles,
  alignLatticePhase,
  buildPreselectedPalette,
  validBoardSize,
  computeHomography,
  reconcileVlmAndLatticeDims,
  shouldAcceptLatticeCalibration,
  warpBoardImage,
  isConvexClockwiseQuad,
  type AnchorCalibration,
  type BoardScanBackgroundType,
  type BoardScanKind,
  type HoleScan,
  type QuadCorners,
} from "../algorithm/board-scan";
import { defaultQuadCorners } from "../algorithm/homography";
import {
  buildSuspectMask,
  craftScore,
  diffGridCells,
  enforceProtectedCells,
  sampleSuspectCellsStratified,
} from "../algorithm/draft-repair";
import {
  ScanUploadStep,
  ScanKindPicker,
  loadImageFile,
  specForSize,
} from "./scan/ScanUploadStep";
import { ScanQuadCanvas } from "./scan/ScanQuadCanvas";
import { ScanOverlay } from "./scan/ScanOverlay";
import { ScanPhotoReview } from "./scan/ScanPhotoReview";
import { ScanReviewGrid, type PickMode } from "./scan/ScanReviewGrid";
import {
  ScanCalibrationPanel,
  type PendingBgCalibration,
} from "./scan/ScanCalibrationPanel";
import {
  ScanRepairPanel,
  type ExternalImportMode,
} from "./scan/ScanRepairPanel";
import {
  resampleRectRgba,
  holeGeometry,
  scanGeometry,
  solveScan,
  type ScanPixels,
  type ScanSnapshot,
  type Region,
} from "./scan/scan-geometry";
import {
  allPaletteIds,
  CATALOG_MARD_221,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  corePaletteIds,
  paletteCodes,
  paletteHex,
} from "../algorithm/color";
import { cellTouchesNormalizedRegions } from "../algorithm/board-scan-shared";
import {
  matchReferenceColorToPalette,
  sampleRefCellRgb,
} from "../algorithm/ref-picker";
import { rotateRgba90Clockwise } from "../algorithm/image-rotate";
import {
  AI,
  callAI,
  callPipelineAI,
  canConfigureAI,
  currentAIService,
  onAIServiceChange,
  type ReviewIssue,
  type PipelineClusterItem,
  type PipelineStepState,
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
import { ScanSwatches, type ColorPreview } from "./scan/ScanSwatches";
import { PreselectedPaletteBar } from "./PreselectedPaletteBar";
import {
  applyGridPatches,
  computeSubjectGridBox,
  detectLockedPaletteConflicts,
  gridFromRepairedImages,
  localRepair,
  projectGridToPaletteBudget,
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
async function limitImageDataUrl(url: string, maxEdge = 1024): Promise<string> {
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

type RepairKind = "ai_pipeline" | "ai" | "ai_patch" | "local";

type PipelineMeta = {
  reviewIssues?: ReviewIssue[];
  lowConfidenceCells?: number[];
  clusters?: PipelineClusterItem[];
  summary?: string;
  warning?: string;
  steps?: PipelineStepState[];
};

type RepairHistoryEntry = {
  outcome: RepairOutcome;
  kind: RepairKind;
  scope: RepairScope;
  pipeline?: PipelineMeta;
};

export function BoardScan({
  close,
  create,
  spec,
  initialSize,
  specLocked,
  retakeWorkName,
  stock = {},
}: {
  close: () => void;
  create: (
    grid: number[],
    w: number,
    h: number,
    ref: string | undefined,
    spec: string,
    options?: {
      saveAsNew?: boolean;
      occluded?: boolean;
      catalogVersion?: string;
      scanFlags?: import("./model").Work["scanFlags"];
    },
  ) => void;
  // Rescans inherit the original dimensions and stock specification.
  spec?: string;
  initialSize?: { w: number; h: number };
  specLocked?: boolean;
  retakeWorkName?: string;
  stock?: Record<string, number>;
}) {
  const [step, setStep] = useState<Step>(1);
  const [pixels, setPixels] = useState<ScanPixels | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [assist, setAssist] = useState(false);
  const [scanNotice, setScanNotice] = useState("");
  const [colorPreview, setColorPreview] = useState<ColorPreview | null>(null);
  const [gridWarning, setGridWarning] = useState("");
  const pendingLocal = useRef<(() => void) | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [patching, setPatching] = useState(false);
  const [pipelining, setPipelining] = useState(false);
  const [livePipelineSteps, setLivePipelineSteps] = useState<
    PipelineStepState[]
  >([]);
  const [configOpen, setConfigOpen] = useState(false);
  const [, setSvcTick] = useState(0);
  const [visionAnalysis, setVisionAnalysis] = useState<VisionAnalysis | null>(
    null,
  );
  const [repairHistory, setRepairHistory] = useState<RepairHistoryEntry[]>([]);
  const latestRepair =
    repairHistory.length > 0 ? repairHistory[repairHistory.length - 1] : null;
  const repaired = latestRepair?.outcome ?? null;
  const repairKind = latestRepair?.kind ?? null;
  const [repairError, setRepairError] = useState("");
  const [copiedSpell, setCopiedSpell] = useState(false);
  const [externalBusy, setExternalBusy] = useState(false);
  const [externalImportMode, setExternalImportMode] =
    useState<ExternalImportMode>("align_subject");

  const [cols, setCols] = useState(initialSize?.w ?? 29);
  const [rows, setRows] = useState(initialSize?.h ?? 29);
  const [sizeTouched, setSizeTouched] = useState(() => Boolean(initialSize));
  const [prevPhotoSize, setPrevPhotoSize] = useState<{
    w: number;
    h: number;
    spec: string;
  } | null>(null);
  const sizeValid = validBoardSize(cols, rows);
  const [projectionFailed, setProjectionFailed] = useState(false);
  const [specChoice, setSpecChoice] = useState(
    () => spec ?? specForSize(cols, rows),
  );
  const specChosen = useRef(false);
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
  const [catalogMode, setCatalogMode] = useState<"291" | "221">("291");
  const [maxColorsCap, setMaxColorsCap] = useState<number | null>(null);
  const [refSampleState, setRefSampleState] = useState<{
    cellIndex: number;
    rgb: [number, number, number];
    hex: string;
  } | null>(null);
  const [refPickerStockOnly, setRefPickerStockOnly] = useState(false);
  const [emptySeeds, setEmptySeeds] = useState<number[]>([]);
  const [bgCalibrationHistory, setBgCalibrationHistory] = useState<number[][]>(
    [],
  );
  const [pendingBgCalibration, setPendingBgCalibration] =
    useState<PendingBgCalibration | null>(null);
  const [anchors, setAnchors] = useState<AnchorCalibration[]>([]);
  const [manualCellOverrides, setManualCellOverrides] = useState<
    Map<number, number>
  >(() => new Map());
  const [pickMode, setPickMode] = useState<PickMode>("none");
  const [anchorColor, setAnchorColor] = useState("H1");
  const [reviewFinal, setReviewFinal] = useState(false);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [repairScope, setRepairScope] = useState<RepairScope>("local_guarded");
  const [compareStage, setCompareStage] = useState<"after" | "before">("after");
  const [highlightDiff, setHighlightDiff] = useState(true);
  const [mobileSection, setMobileSection] = useState<MobileSection>("all");
  const [showGridLines, setShowGridLines] = useState(true);
  const [confirmedPaletteIds, setConfirmedPaletteIds] = useState<number[]>([]);
  const [aiDefaultPaletteIds, setAiDefaultPaletteIds] = useState<number[]>([]);
  const [useConfirmedPalette, setUseConfirmedPalette] = useState(false);
  const [spotlightId, setSpotlightId] = useState<number | null>(null);
  const [manualInpaintRegions, setManualInpaintRegions] = useState<Region[]>(
    [],
  );
  const [draftInpaintBox, setDraftInpaintBox] = useState<Region | null>(null);
  const [watermarkRepair, setWatermarkRepair] = useState(true);
  const [inspectWatermarkRegions, setInspectWatermarkRegions] = useState(true);
  const [pendingLimitCandidate, setPendingLimitCandidate] = useState<{
    outcome: RepairOutcome;
    kind: RepairKind;
    scope: RepairScope;
    colorCount: number;
    pipeline?: PipelineMeta;
  } | null>(null);
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const prevStepRef = useRef<Step>(1);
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
    setGridWarning("");
    setColorPreview(null);
    setPendingLimitCandidate(null);
    pendingLocal.current = null;
    activeTask.current?.abort();
    activeTask.current = null;
    setBusy(false);
    setAnalyzing(false);
    setPatching(false);
    setPipelining(false);
    setLivePipelineSteps([]);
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
        setPipelining(false);
        setExternalBusy(false);
      },
    };
  }

  useLayoutEffect(() => {
    const unsubscribe = onAIServiceChange((expired) => {
      const fallback = pendingLocal.current;
      invalidate();
      setAssist(false);
      if (expired && fallback) {
        fallback();
        setScanNotice("AI 会话已失效，已保留本机结果。");
      } else if (expired) setRepairError("AI 会话已失效，请重新连接");
      setSvcTick((t) => t + 1);
    });
    return () => {
      unsubscribe();
      scanGenRef.current++;
      activeTask.current?.abort();
    };
  }, [invalidate]);

  useLayoutEffect(() => {
    if (prevStepRef.current === step) return;
    prevStepRef.current = step;
    setConfirmCloseOpen(false);
    setConfirmOverwriteOpen(false);
    const root = rootRef.current;
    const dialog = root?.closest("dialog");
    if (dialog) {
      dialog.scrollTop = 0;
      dialog.scrollLeft = 0;
    }
    root
      ?.querySelectorAll<HTMLElement>(
        ".scan-controls-scroll, .scan-col-controls",
      )
      .forEach((el) => {
        el.scrollTop = 0;
      });
    stepHeadingRef.current?.focus({ preventScroll: true });
  }, [step]);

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
    const hadPreviousPhoto = pixels !== null;
    const oldSizeSnapshot = hadPreviousPhoto
      ? { w: cols, h: rows, spec: specChoice }
      : null;
    const task = beginTask();
    setError("");
    setBusy(true);
    try {
      const px = await loadImageFile(file, task.signal);
      if (!task.live()) return;
      orthoCacheRef.current = null;
      holeCache.current = null;
      let nextValid = sizeValid;
      if (hadPreviousPhoto) {
        specChosen.current = false;
        setPrevPhotoSize(oldSizeSnapshot);
        if (!initialSize) {
          setCols(29);
          setRows(29);
          setSizeTouched(false);
          if (!specLocked) setSpecChoice(specForSize(29, 29));
          nextValid = true;
        } else {
          setCols(initialSize.w);
          setRows(initialSize.h);
          setSizeTouched(true);
          if (!specLocked) {
            setSpecChoice(spec ?? specForSize(initialSize.w, initialSize.h));
          }
          nextValid = validBoardSize(initialSize.w, initialSize.h);
        }
      }
      setPixels({ rgba: px.rgba, width: px.width, height: px.height });
      setProjectionFailed(false);
      setCorners(defaultQuadCorners(px.width, px.height));
      setStep2View("quad");
      setCalibration(ZERO_CALIBRATION);
      setCachedScan(null);
      setScanNotice("");
      setVisionAnalysis(null);
      setVlmReconcile(null);
      setConfirmedPaletteIds([]);
      setAiDefaultPaletteIds([]);
      setUseConfirmedPalette(false);
      setSpotlightId(null);
      setManualInpaintRegions([]);
      setDraftInpaintBox(null);
      setEmptySeeds([]);
      setBgCalibrationHistory([]);
      setPendingBgCalibration(null);
      setAnchors([]);
      setManualCellOverrides(new Map());
      setRefSampleState(null);
      setPickMode("none");
      setRepairHistory([]);
      setPendingLimitCandidate(null);
      setInspectWatermarkRegions(true);
      setConfirmOverwriteOpen(false);
      setConfirmCloseOpen(false);
      setRepairError("");
      setOverlay("overlay");
      setMobileSection("all");
      setCompareStage("after");
      if (nextValid) setStep(2);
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
    holeCache.current = null;
    const next = rotateRgba90Clockwise(
      pixels.rgba,
      pixels.width,
      pixels.height,
    );
    setPixels(next);
    setProjectionFailed(false);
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
    setBgCalibrationHistory([]);
    setPendingBgCalibration(null);
    setAnchors([]);
    setManualCellOverrides(new Map());
    setRefSampleState(null);
    setPickMode("none");
    setRepairHistory([]);
    setPendingLimitCandidate(null);
    setConfirmOverwriteOpen(false);
    setConfirmCloseOpen(false);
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
    setRepairHistory([]);
    setPendingLimitCandidate(null);
    setPendingBgCalibration(null);
    setConfirmOverwriteOpen(false);
    setCompareStage("after");
  }, [invalidate]);

  const undoLastRepair = useCallback(() => {
    invalidate();
    setPendingLimitCandidate(null);
    setConfirmOverwriteOpen(false);
    setCompareStage("after");
    setRepairHistory((prev) => prev.slice(0, -1));
  }, [invalidate]);

  const catalogAllowed = useMemo(
    () => (catalogMode === "221" ? corePaletteIds : allPaletteIds),
    [catalogMode],
  );
  const allowed = useMemo(() => {
    if (stockOnly) {
      if (!stockedIds) return undefined;
      return catalogMode === "221"
        ? stockedIds.filter((id) => id < CORE_PALETTE_COUNT)
        : stockedIds;
    }
    return catalogAllowed;
  }, [stockOnly, stockedIds, catalogMode, catalogAllowed]);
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
    if (
      (!stockOnly && !activePoolIds) ||
      !effectiveRepairAllowed ||
      effectiveRepairAllowed.length === 0
    ) {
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
  const maxColors = maxColorsCap ?? (limitColors ? 12 : undefined);

  function scanOptions(
    vision: VisionAnalysis | null,
    regions: readonly Region[],
    preselectedIds?: readonly number[],
  ) {
    const bg = vision?.backgroundType;
    const backgroundType: BoardScanBackgroundType | undefined =
      bg === "pegboard" || bg === "grid_mat" || bg === "plain" ? bg : undefined;
    const box = vision?.subjectBox;
    const subjectBox =
      box && box.length === 4
        ? ([box[0], box[1], box[2], box[3]] as [number, number, number, number])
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

  function confirmGeometryChange() {
    return (
      !hasUnsavedStep3Edits ||
      confirm("重新定位会清除当前手修、锁格和校准。继续重新取样？")
    );
  }

  function commitLocal(next: ScanSnapshot, keepManualRegions = false) {
    if (!next.result.grid.some((id) => id >= 0))
      throw Error("未检测到豆子，已保留原稿。请检查四角、行列数和可用色池。");
    setCols(next.cols);
    setRows(next.rows);
    setEmptySeeds([]);
    setBgCalibrationHistory([]);
    setPendingBgCalibration(null);
    setAnchors([]);
    setManualCellOverrides(new Map());
    setRefSampleState(null);
    setSpotlightId(null);
    if (!keepManualRegions) {
      setManualInpaintRegions([]);
      setDraftInpaintBox(null);
    }
    setPickMode("none");
    setRepairHistory([]);
    setPendingLimitCandidate(null);
    setConfirmOverwriteOpen(false);
    setCompareStage("after");
    setRepairError("");
    setCachedScan(next);
    setStep(3);
  }

  function applyScan(
    targetCols: number,
    targetRows: number,
    vision: VisionAnalysis | null,
    opts: {
      cal?: OrthoCalibration;
      keepManualRegions?: boolean;
      stockPalette?: number[];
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
      const measured = isZeroCalibration(cal) ? photoHoles(true) : null;
      const geometry =
        measured &&
        measured.corners === corners &&
        targetCols === measured.cols &&
        targetRows === measured.rows
          ? holeGeometry(measured)
          : scanGeometry({
              pixels,
              corners,
              targetCols,
              targetRows,
              cal,
              getOrthoBase,
              options,
            });
      const next = solveScan(geometry, {
        ...options,
        allowedPaletteIds: opts.stockPalette ?? options.allowedPaletteIds,
        preselectedPaletteIds: activePoolIds,
      });
      commitLocal(next, opts.keepManualRegions);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "识别失败");
      return false;
    }
  }

  // A crop measures the artwork, not the physical board or bead diameter.
  // Keep the per-cell rectification when the user counts before scanning.
  const holeCache = useRef<{
    pixels: ScanPixels;
    scan: HoleScan | null;
  } | null>(null);
  function photoHoles(cacheOnly = false) {
    if (
      !pixels ||
      !corners ||
      kind !== "pegboard_wip" ||
      (!cacheOnly && !isZeroCalibration(calibration))
    )
      return null;
    const previous = holeCache.current;
    if (previous?.pixels === pixels && previous.scan?.corners === corners)
      return previous.scan;
    if (cacheOnly) return null;
    if (
      !defaultQuadCorners(pixels.width, pixels.height).every(
        (p, i) => p.x === corners[i].x && p.y === corners[i].y,
      )
    )
      return null;
    if (previous?.pixels === pixels) return previous.scan;
    const scan = detectBeadHoles(pixels);
    holeCache.current = { pixels, scan };
    return scan;
  }

  // One entry point. Finish a usable offline draft before optional remote work.
  function runScan(acceptEstimate = false) {
    if (!pixels || !corners || !aligned || busy || analyzing) return;
    invalidate();
    setError("");
    setScanNotice("");
    setBusy(true);
    try {
      const detected = photoHoles();
      const holes =
        detected &&
        (!sizeTouched || (cols === detected.cols && rows === detected.rows))
          ? detected
          : null;
      if (
        !acceptEstimate &&
        kind === "pegboard_wip" &&
        isZeroCalibration(calibration) &&
        holes?.expanded
      ) {
        setCorners(holes.corners);
        setCols(holes.cols);
        setRows(holes.rows);
        setStep2View("quad");
        setGridWarning(
          "局部孔阵列不连续。请核对叠点、主体外沿与留白，必要时调整四角或行列。",
        );
        return;
      }
      const options = scanOptions(null, [], activePoolIds);
      const geometry = holes
        ? cachedScan?.holeCorners === holes.corners
          ? cachedScan
          : holeGeometry(holes)
        : scanGeometry({
            pixels,
            corners,
            targetCols: cols,
            targetRows: rows,
            cal: calibration,
            getOrthoBase,
            options,
          });
      const local = solveScan(geometry, options);
      if (!local.result.grid.some((id) => id >= 0))
        throw Error("未检测到豆子。请检查取景、行列数和可用色池。");
      const commit = (draft: ScanSnapshot, analysis: VisionAnalysis | null) => {
        if (
          kind === "pegboard_wip" &&
          !draft.evidence &&
          !sizeTouched &&
          !analysis
        ) {
          setScanNotice(
            "未可靠定位豆孔，已按当前网格取色。请核对行列数，必要时使用自动数行列或调整四角。",
          );
        }
        if (holes?.expanded) {
          setScanNotice(
            "已从局部孔阵列推算外沿，留白和边缘仍需核对。请对照原图检查头尾、四角与行列。",
          );
        }
        if (holes) {
          setCorners(holes.corners);
        }
        setVisionAnalysis(analysis);
        setVlmReconcile(null);
        commitLocal(draft);
      };
      const service = currentAIService();
      if (
        assist &&
        service.connected &&
        service.capabilities.visionAnalyze !== false
      ) {
        void analyzeDraft(local, commit);
      } else {
        commit(local, null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "识别失败");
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
    const nextSpec =
      options?.fromPreset && !specLocked && !specChosen.current
        ? specForSize(clampedCols, clampedRows)
        : specChoice;
    const sizeChanged = clampedCols !== cols || clampedRows !== rows;
    if (!sizeChanged && nextSpec === specChoice) {
      setSizeTouched(true);
      return true;
    }
    if (!confirmGeometryChange()) return false;
    invalidate();
    if (step === 3 && sizeChanged) {
      setError("");
      const pool = stockOnly
        ? paletteCodes.flatMap((code, i) =>
            stock[nextSpec + "/" + code] > 0 ? [i] : [],
          )
        : undefined;
      if (pool && !pool.length) {
        setError("该豆径没有可用库存，已保留原规格和豆稿。");
        return false;
      }
      if (
        !applyScan(clampedCols, clampedRows, visionAnalysis, {
          keepManualRegions: true,
          stockPalette: pool,
        })
      )
        return false;
    } else if (step !== 3) {
      setCols(clampedCols);
      setRows(clampedRows);
    }
    setSizeTouched(true);
    setSpecChoice(nextSpec);
    return true;
  }

  const beforeCalibration = useRef<OrthoCalibration | null>(null);
  function previewCalibration(next: OrthoCalibration) {
    beforeCalibration.current ??= calibration;
    invalidate();
    setCalibration(next);
  }
  function commitOrthoCalibration(nextCal: OrthoCalibration) {
    const prior = beforeCalibration.current ?? calibration;
    beforeCalibration.current = null;
    invalidate();
    setCalibration(nextCal);
    if (
      step !== 3 ||
      (Object.keys(prior) as (keyof OrthoCalibration)[]).every(
        (key) => prior[key] === nextCal[key],
      )
    )
      return;
    if (!confirmGeometryChange()) {
      setCalibration(prior);
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (
        !applyScan(cols, rows, visionAnalysis, {
          cal: nextCal,
          keepManualRegions: true,
        })
      )
        setCalibration(prior);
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
      const holes = !snapCalibration ? photoHoles() : null;
      if (holes) {
        if (step === 3 && cachedScan?.holeCorners === holes.corners) return;
        if (
          step === 3 &&
          holes.expanded &&
          !confirm(
            `局部孔阵列不连续。采用 ${holes.cols}×${holes.rows} 格生成待核对稿？`,
          )
        )
          return;
        if (
          hasUnsavedStep3Edits &&
          !confirm("重新定位豆孔会清除当前手修和校准，是否继续？")
        )
          return;
        if (step === 3)
          commitLocal(
            solveScan(
              holeGeometry(holes),
              scanOptions(null, [], activePoolIds),
            ),
          );
        setSizeTouched(true);
        setCorners(holes.corners);
        setCols(holes.cols);
        setRows(holes.rows);
        setVisionAnalysis(null);
        setVlmReconcile(null);
        setScanNotice("");
        return;
      }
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
      const subjectBox =
        box && box.length === 4
          ? ([box[0], box[1], box[2], box[3]] as [
              number,
              number,
              number,
              number,
            ])
          : undefined;
      const ignoreRegions = mergedWatermarkRegions.length
        ? mergedWatermarkRegions
        : undefined;
      const lattice = alignLatticePhase(probeRgba, probeW, probeH, {
        minCols: 4,
        maxCols: 128,
        expectedCols: snapCalibration && sizeTouched ? cols : undefined,
        expectedRows: snapCalibration && sizeTouched ? rows : undefined,
        scanKind: kind,
        subjectBox,
        ignoreRegions,
      });
      if (
        lattice.confidence > 0.05 &&
        validBoardSize(lattice.cols, lattice.rows)
      ) {
        const acceptResidual = shouldAcceptLatticeCalibration(
          probeRgba,
          probeW,
          probeH,
          cols,
          rows,
          lattice,
          { subjectBox, ignoreRegions },
        );
        // Residual Improvement Gate: when dimensions match (or the user already
        // set dimensions and clicked snap), reject calibrations that do not
        // improve cell-ring residual over the current grid.
        const useLocked =
          lattice.cols === cols && lattice.rows === rows
            ? acceptResidual
            : !sizeTouched || acceptResidual;
        const sizeCompatible =
          !snapCalibration ||
          !sizeTouched ||
          (lattice.cols === cols && lattice.rows === rows);
        const targetCols = useLocked && sizeCompatible ? lattice.cols : cols;
        const targetRows = useLocked && sizeCompatible ? lattice.rows : rows;
        const nextCal =
          useLocked &&
          sizeCompatible &&
          snapCalibration &&
          isZeroCalibration(calibration) &&
          acceptResidual
            ? latticeToCalibration(lattice, probeW, probeH)
            : calibration;

        if (step === 3) {
          if (
            targetCols !== cols ||
            targetRows !== rows ||
            nextCal !== calibration
          ) {
            if (
              !confirmGeometryChange() ||
              !applyScan(targetCols, targetRows, visionAnalysis, {
                cal: nextCal,
                keepManualRegions: true,
              })
            )
              return;
          }
        } else {
          setCols(targetCols);
          setRows(targetRows);
        }
        setSizeTouched(true);
        if (nextCal !== calibration) setCalibration(nextCal);
      } else {
        setError(
          "自动数行列未找到清晰周期，请直接输入或拖动网格微调，也可以启用 AI 辅助。",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "自动数行列失败");
    } finally {
      setBusy(false);
    }
  }

  async function analyzeDraft(
    local: ScanSnapshot,
    commit?: (draft: ScanSnapshot, analysis: VisionAnalysis | null) => void,
  ) {
    const service = currentAIService();
    if (!service.connected || service.capabilities.visionAnalyze === false) {
      commit?.(local, null);
      return;
    }
    if (
      !confirm(
        "将向 " +
          service.name +
          " 发送校正后的实拍图，分析水印、光照和色盘，可能产生费用。确认调用？",
      )
    )
      return;
    const task = beginTask();
    pendingLocal.current = commit ? () => commit(local, null) : null;
    setAnalyzing(true);
    setScanNotice("");
    try {
      const image = await limitImageDataUrl(local.warpedUrl, 1280);
      if (!task.live()) return;
      const explicitSize = sizeTouched || !commit;
      const out = await callAI(
        "analyze",
        {
          image,
          scanKind: kind,
          confirm: true,
          ...(explicitSize
            ? { hintCols: local.cols, hintRows: local.rows }
            : {}),
        },
        task.signal,
        service.epoch,
      );
      if (!task.live()) return;
      const analysis = (out as { analysis?: VisionAnalysis }).analysis;
      if (
        !analysis ||
        typeof analysis !== "object" ||
        Array.isArray(analysis) ||
        ![
          analysis.dominantColors?.length,
          analysis.estimatedColorCount,
          validBoardSize(
            analysis.estimatedCols ?? 0,
            analysis.estimatedRows ?? 0,
          ),
          analysis.watermarkRegions?.length,
          analysis.lightingCast &&
            !Array.isArray(analysis.lightingCast) &&
            (Number.isFinite(analysis.lightingCast.aOffset) ||
              Number.isFinite(analysis.lightingCast.bOffset) ||
              analysis.lightingCast.kind?.trim() ||
              analysis.lightingCast.note?.trim()),
          analysis.subjectBox,
          analysis.backgroundType && analysis.backgroundType !== "unknown",
        ].some(Boolean)
      ) {
        throw Error("AI 未返回有效的分析结果");
      }
      const options = scanOptions(
        analysis,
        [
          ...(analysis.watermarkRegions ?? []),
          ...(!commit ? manualInpaintRegions : []),
        ],
        activePoolIds,
      );
      let geometry: Parameters<typeof solveScan>[0] = local;
      let reconcile = null;
      const vc = analysis.estimatedCols ?? 0,
        vr = analysis.estimatedRows ?? 0;
      if (!explicitSize && validBoardSize(vc, vr) && local.evidence) {
        // Only expose a reversible coarse-grid alternative. A model estimate
        // cannot move a grid that is already registered to measured holes.
        const factor = local.cols / vc;
        if ([2, 3, 4, 5].includes(factor) && factor * vr === local.rows) {
          reconcile = {
            vlmCols: vc,
            vlmRows: vr,
            fineCols: local.cols,
            fineRows: local.rows,
            factor,
            usingFine: true,
          };
        }
      } else if (!explicitSize && validBoardSize(vc, vr)) {
        const alignedSize = reconcileVlmAndLatticeDims({
          vlmCols: vc,
          vlmRows: vr,
          rgba: local.rgba,
          width: local.width,
          height: local.height,
          scanKind: kind,
          subjectBox: options.subjectBox,
          ignoreRegions: analysis.watermarkRegions,
        });
        const { cols: fineCols, rows: fineRows, subdivFactor } = alignedSize;
        if (subdivFactor !== null) {
          reconcile = {
            vlmCols: vc,
            vlmRows: vr,
            fineCols,
            fineRows,
            factor: subdivFactor,
            usingFine: true,
          };
        }
        geometry = scanGeometry({
          pixels,
          corners,
          targetCols: fineCols,
          targetRows: fineRows,
          cal: calibration,
          getOrthoBase,
          options,
        });
      }
      const suggested =
        !activePoolIds &&
        !confirmedPaletteIds.length &&
        (analysis.dominantColors?.length || analysis.estimatedColorCount)
          ? buildPreselectedPalette(
              geometry.features,
              geometry.cols,
              geometry.rows,
              options,
            )
          : [];
      let draft = solveScan(geometry, {
        ...options,
        preselectedPaletteIds: suggested.length ? suggested : activePoolIds,
        ...(!commit ? { emptySeedCells: emptySeeds, anchors } : {}),
      });
      // A compact AI palette is a suggestion. Reject a reduction that makes
      // many more cells ambiguous than on the already aligned local draft.
      // Neither AI-supplied masks nor phase alignment can be the control.
      const control = {
        ...scanOptions(null, commit ? [] : manualInpaintRegions, activePoolIds),
        ...(!commit ? { emptySeedCells: emptySeeds, anchors } : {}),
      };
      const baseline = solveScan(
        local.evidence
          ? local
          : scanGeometry({
              pixels,
              corners,
              targetCols: geometry.cols,
              targetRows: geometry.rows,
              cal: calibration,
              getOrthoBase,
              options: control,
            }),
        control,
      );
      const restrict =
        suggested.length > 0 &&
        draft.result.lowConfidenceCells.length <=
          baseline.result.lowConfidenceCells.length +
            baseline.cols * baseline.rows * 0.04;
      if (!restrict && suggested.length) {
        draft = solveScan(geometry, {
          ...options,
          ...(!commit ? { emptySeedCells: emptySeeds, anchors } : {}),
        });
      }
      let nonWmBase = 0,
        nonWmKept = 0;
      const sameDims =
        baseline.cols === geometry.cols && baseline.rows === geometry.rows;
      if (sameDims) {
        for (let i = 0; i < baseline.result.occupied.length; i++) {
          if (!baseline.result.occupied[i]) continue;
          if (
            cellTouchesNormalizedRegions(
              i % geometry.cols,
              Math.floor(i / geometry.cols),
              geometry.cols,
              geometry.rows,
              analysis.watermarkRegions,
            )
          )
            continue;
          nonWmBase++;
          if (draft.result.occupied[i]) nonWmKept++;
        }
      }
      if (sameDims && nonWmBase > 4 && nonWmKept < nonWmBase * 0.78) {
        throw Error("AI 标记会移除过多已定位的豆子");
      }
      if (!draft.result.grid.some((id) => id >= 0))
        throw Error("AI 没有识别到豆子");
      if (
        draft.result.lowConfidenceCells.length >
        baseline.result.lowConfidenceCells.length +
          baseline.cols * baseline.rows * 0.04
      )
        throw Error("AI 分析增加了过多疑点");
      if (
        (geometry.cols !== local.cols || geometry.rows !== local.rows) &&
        !confirm(
          `AI 建议 ${geometry.cols}×${geometry.rows}，本机为 ${local.cols}×${local.rows}。采用建议格数核对？`,
        )
      ) {
        commit?.(local, null);
        return;
      }
      if (commit) {
        commit(draft, analysis);
        setVlmReconcile(reconcile);
      } else {
        // Re-analysis of an existing draft must not reset manual edits or anchors.
        setVisionAnalysis(analysis);
        setCachedScan(draft);
      }
      if (suggested.length) {
        setAiDefaultPaletteIds(suggested);
        setConfirmedPaletteIds(suggested);
        setUseConfirmedPalette(restrict);
        if (!restrict)
          setScanNotice("AI 限色增加了过多疑点，已保留候选色盘供手选。");
      }
    } catch (e) {
      if (task.live()) {
        commit?.(local, null);
        setScanNotice(
          (e instanceof Error ? e.message : "AI 分析失败") +
            "，已保留本机结果。",
        );
      }
    } finally {
      if (task.live()) pendingLocal.current = null;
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
    catalogMode,
    allowed,
    limitColors,
    maxColorsCap,
    maxColors,
    visionAnalysis,
    useConfirmedPalette,
    confirmedPaletteIds,
    mergedWatermarkRegions,
    watermarkRepair,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  const {
    manualEraseCells,
    manualPaintAnchors,
    allProtectedEmptyCells,
    allProtectedAnchors,
  } = useMemo(() => {
    const erase: number[] = [];
    const paint: AnchorCalibration[] = [];
    for (const [cellIndex, val] of manualCellOverrides) {
      if (val < 0) erase.push(cellIndex);
      else paint.push({ cellIndex, paletteId: val });
    }
    const paintIdxSet = new Set(paint.map((a) => a.cellIndex));
    const eraseIdxSet = new Set(erase);
    const emptyAll = [
      ...new Set([
        ...emptySeeds.filter((idx) => !paintIdxSet.has(idx)),
        ...erase,
      ]),
    ];
    const anchorMap = new Map<number, number>();
    for (const a of anchors) {
      if (!eraseIdxSet.has(a.cellIndex)) {
        anchorMap.set(a.cellIndex, a.paletteId);
      }
    }
    for (const p of paint) {
      anchorMap.set(p.cellIndex, p.paletteId);
    }
    const anchorsAll: AnchorCalibration[] = [];
    for (const [cellIndex, paletteId] of anchorMap) {
      anchorsAll.push({ cellIndex, paletteId });
    }
    return {
      manualEraseCells: erase,
      manualPaintAnchors: paint,
      allProtectedEmptyCells: emptyAll,
      allProtectedAnchors: anchorsAll,
    };
  }, [manualCellOverrides, emptySeeds, anchors]);

  useLayoutEffect(() => {
    // Any change of write authority invalidates every outstanding proposal.
    if (activeTask.current) invalidate();
    setColorPreview(null);
    setPendingLimitCandidate(null);
  }, [
    manualCellOverrides,
    emptySeeds,
    anchors,
    manualInpaintRegions,
    confirmedPaletteIds,
    useConfirmedPalette,
    invalidate,
  ]);

  const baseGridWithManual = useMemo(() => {
    if (!result) return null;
    if (manualCellOverrides.size === 0) return result.grid;
    const next = result.grid.slice();
    for (const [idx, val] of manualCellOverrides) {
      if (idx >= 0 && idx < next.length) next[idx] = val;
    }
    return next;
  }, [result, manualCellOverrides]);

  // Committed draft vs visual stage preview (which allows temporary before/after compare).
  const commitGrid = useMemo(() => {
    const raw = repaired?.grid ?? baseGridWithManual;
    if (!raw) return null;
    if (!repaired || manualCellOverrides.size === 0) return raw;
    const next = raw.slice();
    for (const [idx, val] of manualCellOverrides) {
      if (idx >= 0 && idx < next.length) next[idx] = val;
    }
    return next;
  }, [repaired, baseGridWithManual, manualCellOverrides]);

  const reviewIssues = useMemo(
    () =>
      latestRepair?.pipeline?.reviewIssues?.filter(
        (issue) => !manualCellOverrides.has(issue.cellIndex),
      ) ?? [],
    [latestRepair, manualCellOverrides],
  );
  const reviewCell =
    reviewIssues[reviewIndex % (reviewIssues.length || 1)]?.cellIndex;
  // Repairs must not silently turn untouched uncertain cells into confirmed ones.
  const pendingCells = useMemo(() => {
    if (!result || !commitGrid) return [];
    const locked = new Set([
      ...allProtectedEmptyCells,
      ...allProtectedAnchors.map((a) => a.cellIndex),
    ]);
    const pending = new Set(
      result.lowConfidenceCells.filter((i) => commitGrid[i] === result.grid[i]),
    );
    for (const issue of latestRepair?.pipeline?.reviewIssues ?? [])
      pending.add(issue.cellIndex);
    for (const i of result.inpaintedWatermarkCells) pending.add(i);
    for (const i of latestRepair?.pipeline?.lowConfidenceCells ?? [])
      pending.add(i);
    return [...pending].filter((i) => !locked.has(i));
  }, [
    result,
    commitGrid,
    latestRepair,
    allProtectedEmptyCells,
    allProtectedAnchors,
  ]);

  const suspectInfo = useMemo(() => {
    if (!result) return null;
    const currentGrid = commitGrid ?? result.grid;
    return buildSuspectMask({
      grid: currentGrid,
      w: cols,
      h: rows,
      lowConfidenceCells: pendingCells,
      inpaintedWatermarkCells:
        watermarkRepair && !repaired
          ? result.inpaintedWatermarkCells
          : undefined,
      watermarkRegions: inspectWatermarkRegions
        ? mergedWatermarkRegions
        : undefined,
      emptySeeds: allProtectedEmptyCells,
      anchors: allProtectedAnchors,
      bufferRadius: 1,
    });
  }, [
    result,
    commitGrid,
    pendingCells,
    repaired,
    cols,
    rows,
    watermarkRepair,
    inspectWatermarkRegions,
    mergedWatermarkRegions,
    allProtectedEmptyCells,
    allProtectedAnchors,
  ]);

  const commitCells =
    sizeValid && commitGrid?.length === cols * rows ? commitGrid : null;
  const blockedSwatches = useMemo(
    () =>
      new Set([
        ...allProtectedEmptyCells,
        ...allProtectedAnchors.map((a) => a.cellIndex),
        ...(result?.inpaintedWatermarkCells ?? []),
        ...reviewIssues
          .filter((i) => i.kind === "occluded")
          .map((i) => i.cellIndex),
        ...(result?.grid.flatMap((id, i) => (id < 0 ? [i] : [])) ?? []),
      ]),
    [allProtectedEmptyCells, allProtectedAnchors, result, reviewIssues],
  );
  const colorDraft = colorPreview?.base === commitCells ? colorPreview : null;
  const swatchPool = useMemo(() => {
    const basePool = stockOnly
      ? (stockedIds ?? []).filter(
          (id) => !activePoolIds || activePoolIds.includes(id),
        )
      : activePoolIds;
    if (catalogMode === "221") {
      return (basePool ?? corePaletteIds).filter(
        (id) => id < CORE_PALETTE_COUNT,
      );
    }
    return basePool;
  }, [stockOnly, stockedIds, activePoolIds, catalogMode]);
  const draftVisible =
    compareStage === "after" &&
    !holdOriginal &&
    (overlay === "compare" ||
      overlay === "grid" ||
      (overlay === "overlay" && overlayOpacity > 0));
  const stageGrid =
    compareStage === "before"
      ? (colorDraft?.base ?? baseGridWithManual ?? commitGrid)
      : (colorDraft?.grid ?? commitGrid);
  const stageCells =
    sizeValid && stageGrid?.length === cols * rows ? stageGrid : null;

  const totalChangedCells = useMemo(() => {
    if (!repaired || !baseGridWithManual || !commitCells) return [];
    return diffGridCells(baseGridWithManual, commitCells);
  }, [repaired, baseGridWithManual, commitCells]);

  const countsByColor = useMemo(() => {
    const m = new Map<number, number>();
    if (!commitCells) return m;
    for (const v of commitCells) {
      if (v >= 0) m.set(v, (m.get(v) ?? 0) + 1);
    }
    return m;
  }, [commitCells]);

  const occupied = useMemo(() => {
    if (!commitCells) return 0;
    let n = 0;
    for (const v of commitCells) if (v >= 0) n++;
    return n;
  }, [commitCells]);

  const lowConf = pendingCells.length;
  const colorsUsed = countsByColor.size;
  const lockedConflicts = useMemo(
    () =>
      detectLockedPaletteConflicts(allProtectedAnchors, effectiveRepairAllowed),
    [allProtectedAnchors, effectiveRepairAllowed],
  );

  function validateGridForCommit(
    grid: readonly number[],
    bypassColorLimit = false,
  ): { error: string; colorLimitExceeded: boolean; colorCount: number } {
    if (!sizeValid || grid.length !== cols * rows) {
      return {
        error: "格数与尺寸不一致，请重新识别",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    }
    const anchorPaletteSet = new Set(
      allProtectedAnchors.map((a) => a.paletteId),
    );
    const totalIds = new Set<number>();
    const nonAnchorIds = new Set<number>();
    for (const id of grid) {
      if (id >= 0) {
        totalIds.add(id);
        if (!anchorPaletteSet.has(id)) nonAnchorIds.add(id);
      }
    }
    if (!totalIds.size) {
      return {
        error: "空稿不能保存或覆盖原作品，请先核对占格。",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    }
    const current = latestAllowed.current;
    if (
      stockOnly &&
      (!current || [...nonAnchorIds].some((id) => !current.includes(id)))
    ) {
      return {
        error: "库存色号不足或已变化，请重新识别或取消仅用有货色号",
        colorLimitExceeded: false,
        colorCount: totalIds.size,
      };
    }
    if (
      !bypassColorLimit &&
      maxColors &&
      totalIds.size > maxColors &&
      nonAnchorIds.size > 0 &&
      totalIds.size > anchorPaletteSet.size
    ) {
      return {
        error: "",
        colorLimitExceeded: true,
        colorCount: totalIds.size,
      };
    }
    return { error: "", colorLimitExceeded: false, colorCount: totalIds.size };
  }

  function acceptCandidate(
    outcome: RepairOutcome,
    nextKind: RepairKind,
    appliedScope: RepairScope = repairScope,
    bypassColorLimit = false,
    pipelineMeta?: PipelineMeta,
  ) {
    const currentBase = commitGrid ?? baseGridWithManual ?? outcome.grid;
    const originGrid = baseGridWithManual ?? currentBase;
    const effectiveScope = appliedScope;
    const guardedGrid = enforceProtectedCells(outcome.grid, {
      baseGrid: currentBase,
      cols,
      rows,
      suspectMask: suspectInfo?.mask,
      repairScope: effectiveScope,
      manualEmptyCells: allProtectedEmptyCells,
      manualAnchors: allProtectedAnchors,
    });
    const carried = latestRepair?.pipeline;
    if (carried) {
      const retained = (i: number) => guardedGrid[i] === currentBase[i];
      const issues = new Map(
        (carried.reviewIssues ?? [])
          .filter((item) => retained(item.cellIndex))
          .map((item) => [item.cellIndex, item]),
      );
      for (const issue of pipelineMeta?.reviewIssues ?? [])
        issues.set(issue.cellIndex, issue);
      pipelineMeta = {
        ...pipelineMeta,
        reviewIssues:
          carried.reviewIssues || pipelineMeta?.reviewIssues
            ? [...issues.values()]
            : undefined,
        lowConfidenceCells: [
          ...new Set([
            ...(carried.lowConfidenceCells ?? []).filter(retained),
            ...(pipelineMeta?.lowConfidenceCells ?? []),
          ]),
        ],
      };
    }
    if (pipelineMeta?.clusters) {
      // May differ after a palette-budget remap or when using an older server.
      const locked = new Set(allProtectedAnchors.map((a) => a.cellIndex));
      const clusters = pipelineMeta.clusters.flatMap((cl) => {
        const cellIndices = cl.cellIndices.filter(
          (i) => !locked.has(i) && guardedGrid[i] === cl.paletteId,
        );
        return cellIndices.length
          ? [{ ...cl, cellIndices, cellCount: cellIndices.length }]
          : [];
      });
      pipelineMeta = { ...pipelineMeta, clusters };
    }
    const check = validateGridForCommit(guardedGrid, bypassColorLimit);
    if (check.error) {
      setRepairError(check.error);
      return;
    }
    const afterScore = craftScore(guardedGrid, cols, rows);
    const beforeScore = craftScore(currentBase, cols, rows);
    const normalizedOutcome: RepairOutcome = {
      ...outcome,
      grid: guardedGrid,
      scoreBefore: beforeScore.total,
      scoreAfter: afterScore.total,
      colors: check.colorCount,
      beads: afterScore.beads,
      changedCells: diffGridCells(originGrid, guardedGrid),
    };
    if (check.colorLimitExceeded) {
      setPendingLimitCandidate({
        outcome: normalizedOutcome,
        kind: nextKind,
        scope: effectiveScope,
        colorCount: check.colorCount,
        pipeline: pipelineMeta,
      });
      setRepairError("");
      return;
    }
    setPendingLimitCandidate(null);
    setRepairError("");
    setCompareStage("after");
    setHighlightDiff(true);
    setReviewIndex(0);
    // A manual paint/erase is a removable overlay. Store only the operation
    // beneath it, otherwise clearing the lock silently bakes it into history.
    const storedGrid = guardedGrid.slice();
    for (const i of manualCellOverrides.keys())
      storedGrid[i] = (repaired?.grid ?? result?.grid ?? guardedGrid)[i];
    setRepairHistory((prev) => [
      ...prev.slice(-9),
      {
        outcome: { ...normalizedOutcome, grid: storedGrid },
        kind: nextKind,
        scope: effectiveScope,
        pipeline: pipelineMeta,
      },
    ]);
  }

  function applySwatch() {
    if (
      !colorDraft ||
      !draftVisible ||
      (swatchPool && !swatchPool.includes(colorDraft.target)) ||
      colorDraft.indices.some((i) => blockedSwatches.has(i))
    )
      return;
    invalidate();
    const { grid, indices } = colorDraft;
    const score = craftScore(grid, cols, rows);
    acceptCandidate(
      {
        grid,
        image: "",
        scoreBefore: 0,
        scoreAfter: score.total,
        colors: score.colors,
        beads: score.beads,
        candidates: 1,
        fellBack: false,
        changedCells: indices,
      },
      "local",
      "full_redraw",
    );
  }

  async function runPipeline() {
    if (
      !warpedUrl ||
      !result ||
      busy ||
      analyzing ||
      patching ||
      pipelining ||
      externalBusy
    ) {
      return;
    }
    const svc = currentAIService();
    if (!svc.connected || svc.capabilities.visionAnalyze === false) {
      setRepairError("请先连接支持视觉分析的 AI 服务");
      return;
    }
    const local = repairScope === "local_guarded";
    const suspectCells = suspectInfo?.suspectCells ?? [];
    if (local && !suspectCells.length && !reviewFinal) {
      setRepairError(
        "没有待修格，未调用 AI。可选择原图复核，或在高级工具切换到全图重绘。",
      );
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        `将向 ${svc.name}（${svc.visionModel}）发送拉直照片和比色图，进行 AI 深度还原（${local ? "局部 " + suspectCells.length + " 格" : "全图"}）。${reviewFinal ? "将额外发送原图与成稿对照图，最多增加 1 次视觉调用，复核只标疑点。" : ""}可能产生费用。确认调用？`,
      )
    ) {
      return;
    }

    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    const task = beginTask();
    setPipelining(true);
    setLivePipelineSteps([]);
    setRepairError("");
    try {
      let sendPngUrl = await limitImageDataUrl(warpedUrl, 1280).catch(
        () => warpedUrl,
      );
      if (!sendPngUrl.startsWith("data:image/png;base64,")) {
        const img = await loadImage(sendPngUrl);
        const c = renderImageCanvas(img, img.width, img.height, {
          maxEdge: 1280,
        });
        if (c) sendPngUrl = c.toDataURL("image/png");
      }
      if (!task.live()) return;

      const out = await callPipelineAI(
        {
          confirm: true,
          scanKind: kind,
          cols,
          rows,
          lockDimensions: true,
          repairScope,
          suspectCells: local ? suspectCells : undefined,
          reviewFinal,
          maxReviewRounds: reviewFinal ? 2 : 1,
          warpedImage: sendPngUrl,
          baseGrid,
          emptySensitivity: sensitivity,
          shadingCompensation: shading,
          allowedPaletteIds: effectiveRepairAllowed,
          manualEmptyCells: allProtectedEmptyCells,
          manualAnchors: allProtectedAnchors,
          manualInpaintRegions: inspectWatermarkRegions
            ? mergedWatermarkRegions
            : [],
        },
        {
          signal: task.signal,
          expectedEpoch: pinnedEpoch,
          onStep: (st) => {
            if (!task.live()) return;
            setLivePipelineSteps((prev) => {
              const next = prev.slice();
              const idx = next.findIndex((x) => x.id === st.id);
              if (idx >= 0) next[idx] = st;
              else next.push(st);
              return next;
            });
          },
        },
      );
      if (!task.live()) return;

      if (
        out.cols !== cols ||
        out.rows !== rows ||
        !Array.isArray(out.grid) ||
        out.grid.length !== cols * rows ||
        !out.grid.every(
          (id) => Number.isInteger(id) && id >= -1 && id < paletteCodes.length,
        )
      ) {
        throw new Error("还原结果尺寸或色号异常，已保留原稿");
      }
      const beforeScore = craftScore(baseGrid, cols, rows);
      const afterScore = craftScore(out.grid, cols, rows);
      const changed = diffGridCells(baseGrid, out.grid);
      const outcome: RepairOutcome = {
        grid: out.grid,
        image: "",
        scoreBefore: beforeScore.total,
        scoreAfter: afterScore.total,
        colors: out.confirmedPaletteIds?.length ?? afterScore.colors,
        beads: afterScore.beads,
        candidates: 1,
        fellBack: false,
        changedCells: changed,
      };
      setLivePipelineSteps([]);
      acceptCandidate(outcome, "ai_pipeline", repairScope, false, {
        reviewIssues: out.reviewIssues,
        lowConfidenceCells: out.lowConfidenceCells,
        clusters: out.clusters,
        summary: out.summary,
        warning: out.degraded ? out.partialWarning : "",
        steps: out.steps,
      });
    } catch (e) {
      if (!task.live()) return;
      setLivePipelineSteps([]);
      setRepairError(e instanceof Error ? e.message : "AI 深度还原失败");
    } finally {
      task.finish();
    }
  }

  function recolorCluster(clusterId: number, nextCode: string) {
    if (!result || !latestRepair?.pipeline?.clusters) return;
    const pid = paletteCodes.indexOf(nextCode.trim().toUpperCase());
    if (pid < 0) return;
    const clusters = latestRepair.pipeline.clusters;
    const target = clusters.find((c) => c.clusterId === clusterId);
    if (!target || target.paletteId === pid) return;

    invalidate();
    const curGrid = (commitGrid ?? baseGridWithManual ?? result.grid).slice();
    for (const idx of target.cellIndices) {
      if (idx >= 0 && idx < curGrid.length) curGrid[idx] = pid;
    }
    const nextClusters: PipelineClusterItem[] = clusters.map((c) =>
      c.clusterId === clusterId
        ? {
            ...c,
            mardCode: paletteCodes[pid],
            paletteId: pid,
            hex: paletteHex[pid],
            topCandidates: [
              paletteCodes[pid],
              ...c.topCandidates.filter((x) => x !== paletteCodes[pid]),
            ].slice(0, 5),
          }
        : c,
    );
    const before = craftScore(
      commitGrid ?? baseGridWithManual ?? result.grid,
      cols,
      rows,
    );
    const after = craftScore(curGrid, cols, rows);
    acceptCandidate(
      {
        grid: curGrid,
        image: "",
        scoreBefore: before.total,
        scoreAfter: after.total,
        colors: after.colors,
        beads: after.beads,
        candidates: 1,
        fellBack: false,
        changedCells: diffGridCells(baseGridWithManual ?? result.grid, curGrid),
      },
      "ai_pipeline",
      "full_redraw",
      false,
      {
        clusters: nextClusters,
        lowConfidenceCells: latestRepair.pipeline.lowConfidenceCells?.filter(
          (i) => curGrid[i] === commitGrid?.[i],
        ),
        summary: `已将色簇 #${clusterId}（${target.cellCount} 颗）一键换为 ${paletteCodes[pid]}`,
        warning: latestRepair.pipeline.warning,
        steps: latestRepair.pipeline.steps?.filter(
          (step) => step.id !== "review",
        ),
      },
    );
  }

  async function runPatch() {
    if (
      !warpedUrl ||
      !result ||
      busy ||
      analyzing ||
      patching ||
      pipelining ||
      externalBusy
    ) {
      return;
    }
    const svc = currentAIService();
    if (!svc.connected || svc.capabilities.visionAnalyze === false) {
      setRepairError("请先连接支持视觉分析的 AI 服务");
      return;
    }
    if (
      repairScope === "local_guarded" &&
      (suspectInfo?.suspectCells.length ?? 0) === 0
    ) {
      setRepairError(
        "当前没有待检查的可疑格，已保留当前豆稿；如需整盘重排请切换「全图重绘」",
      );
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

    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    const activeMask = suspectInfo?.mask;
    const sampledSuspectIndices = suspectInfo
      ? sampleSuspectCellsStratified({
          coreCells: suspectInfo.coreCells,
          suspectCells: suspectInfo.suspectCells,
          cols,
          rows,
          limit: 240,
        })
      : [];

    const task = beginTask();
    setPatching(true);
    setRepairError("");
    try {
      const { warpedImage, draftImage } = await renderPatchReferencePair({
        warpedUrl,
        grid: baseGrid,
        cols,
        rows,
        suspectMask: repairScope === "local_guarded" ? activeMask : undefined,
      });
      if (!task.live()) return;

      const allowedPalette =
        effectiveRepairAllowed && effectiveRepairAllowed.length > 0
          ? effectiveRepairAllowed.map((id) => ({
              code: paletteCodes[id],
              hex: paletteHex[id],
            }))
          : undefined;

      const suspectCells = sampledSuspectIndices.map((idx) => {
        const gx = idx % cols;
        const gy = (idx - gx) / cols;
        const id = baseGrid[idx];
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

      if (!Array.isArray((out as { patches?: unknown })?.patches))
        throw Error("AI 缺少补丁列表，已保留原稿");
      const rawPatches = (out as { patches: GridPatchItem[] }).patches;
      const outcome = applyGridPatches(rawPatches, {
        cols,
        rows,
        grid: baseGrid,
        allowedPaletteIds: effectiveRepairAllowed,
        suspectMask: activeMask,
        repairScope,
        manualEmptyCells: allProtectedEmptyCells,
        manualAnchors: allProtectedAnchors,
      });
      if (outcome.fellBack) {
        setRepairError(
          outcome.reason ?? "AI 未发现需修改的可疑格，已保留当前豆稿",
        );
      } else {
        acceptCandidate(outcome, "ai_patch", repairScope);
      }
    } catch (e) {
      if (!task.live()) return;
      setRepairError(e instanceof Error ? e.message : "AI 补丁精修失败");
    } finally {
      task.finish();
    }
  }

  async function runRepair() {
    if (
      !warpedUrl ||
      !result ||
      busy ||
      analyzing ||
      patching ||
      pipelining ||
      externalBusy
    ) {
      return;
    }
    const svc = currentAIService();
    if (!svc.connected || svc.capabilities.referenceImage !== true) {
      setRepairError("请连接支持参考图修图的模型");
      return;
    }
    if (
      repairScope === "local_guarded" &&
      (suspectInfo?.suspectCells.length ?? 0) === 0
    ) {
      setRepairError(
        "当前没有待检查的可疑格，已保留当前豆稿；如需整盘重排请切换「全图重绘」",
      );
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

    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    const activeMask = suspectInfo?.mask;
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
        grid: baseGrid,
        lowConfidence: pendingCells.length,
        kind,
        stockOnly,
        confirmedColors: confirmedColorLabels,
      });
      const prompt = repairPromptFor({
        ...facts,
        dominantColors: confirmedColorLabels
          ? undefined
          : visionAnalysis?.dominantColors
              ?.map((c) =>
                [c.name, c.mardCode, c.hex].filter(Boolean).join(" "),
              )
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
        grid: baseGrid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
        suspectMask: activeMask,
        repairScope,
        manualEmptyCells: allProtectedEmptyCells,
        manualAnchors: allProtectedAnchors,
        failureReason: failure || undefined,
      });
      if (!task.live()) return;
      if (!outcome.image || outcome.fellBack) {
        setRepairError(outcome.reason ?? "AI 修图未生效，已保留本地识别结果");
      } else {
        acceptCandidate(outcome, "ai", repairScope);
      }
    } catch (e) {
      if (!task.live()) return;
      setRepairError(e instanceof Error ? e.message : "AI 修图失败");
    } finally {
      task.finish();
    }
  }

  function runLocalRepair() {
    if (!result) return;
    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    const activeMask = suspectInfo?.mask;
    invalidate();
    acceptCandidate(
      localRepair({
        warped: warpedUrl,
        cols,
        rows,
        grid: baseGrid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
        suspectMask: activeMask,
        repairScope,
        manualEmptyCells: allProtectedEmptyCells,
        manualAnchors: allProtectedAnchors,
      }),
      "local",
      repairScope,
    );
  }

  async function importExternalChart(file: File | undefined) {
    if (
      !file ||
      !result ||
      busy ||
      analyzing ||
      patching ||
      pipelining ||
      externalBusy
    ) {
      return;
    }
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
    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    const alignSubject = externalImportMode === "align_subject";
    const refSubjectBox = alignSubject
      ? computeSubjectGridBox(baseGrid, cols, rows, {
          ignoreIsolatedStrays: true,
        })
      : null;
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
        grid: baseGrid,
        allowedPaletteIds: effectiveRepairAllowed,
        maxColors,
        repairScope: "full_redraw",
        referenceSubjectBox: refSubjectBox,
        alignToReference: alignSubject,
        enablePhaseNudge: false,
        manualEmptyCells: allProtectedEmptyCells,
        manualAnchors: allProtectedAnchors,
        baselineScore: 0,
      });
      if (!task.live()) return;
      if (!outcome.image || outcome.fellBack) {
        setRepairError(outcome.reason ?? "导入的图片无法识别为有效豆稿");
      } else {
        acceptCandidate(outcome, "ai", "full_redraw");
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
    holeCache.current = null;
    setVlmReconcile(null);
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
    compareStage === "after"
      ? ((highlightDiff ? colorDraft?.indices : undefined) ??
        (repaired && highlightDiff ? totalChangedCells : undefined))
      : undefined;

  const hasUnsavedStep3Edits =
    step === 3 &&
    Boolean(
      repaired ||
      manualCellOverrides.size > 0 ||
      emptySeeds.length > 0 ||
      anchors.length > 0 ||
      manualInpaintRegions.length > 0,
    );

  const willOverwriteRetake = Boolean(
    retakeWorkName &&
    initialSize &&
    initialSize.w === cols &&
    initialSize.h === rows &&
    (!specLocked || specChoice === spec),
  );

  function requestClose() {
    if (hasUnsavedStep3Edits && !confirmCloseOpen) {
      setConfirmCloseOpen(true);
      return;
    }
    invalidate();
    close();
  }

  function restorePrevPhotoSize() {
    if (!prevPhotoSize) return;
    if (
      commitGridSize(prevPhotoSize.w, prevPhotoSize.h) &&
      !specLocked &&
      !specChosen.current
    )
      setSpecChoice(prevPhotoSize.spec);
  }

  function commitCreate(saveOptions?: { saveAsNew?: boolean }) {
    if (colorDraft) {
      setRepairError("请先确认或取消换色预览，再保存作品。");
      return;
    }
    if (!result) return;
    const grid = commitGrid ?? baseGridWithManual ?? result.grid;
    const check = validateGridForCommit(grid);
    if (check.error) {
      setRepairError(check.error);
      return;
    }
    if (check.colorLimitExceeded) {
      const originGrid = baseGridWithManual ?? result.grid;
      const sBefore = craftScore(originGrid, cols, rows);
      const sAfter = craftScore(grid, cols, rows);
      setPendingLimitCandidate({
        outcome: {
          grid: grid.slice(),
          image: repaired?.image ?? "",
          scoreBefore: sBefore.total,
          scoreAfter: sAfter.total,
          colors: check.colorCount,
          beads: sAfter.beads,
          candidates: repaired?.candidates ?? 0,
          fellBack: false,
          changedCells: diffGridCells(originGrid, grid),
        },
        kind: repairKind ?? "local",
        scope: repairScope,
        colorCount: check.colorCount,
      });
      return;
    }
    invalidate();
    const flags = new Map<
      number,
      "ai-occluded" | "ai-review" | "inferred" | "uncertain"
    >();
    for (const i of pendingCells) flags.set(i, "uncertain");
    for (const i of result.inpaintedWatermarkCells)
      if (!manualCellOverrides.has(i)) flags.set(i, "inferred");
    for (const issue of reviewIssues)
      flags.set(
        issue.cellIndex,
        issue.kind === "occluded" ? "ai-occluded" : "ai-review",
      );
    create(grid, cols, rows, warpedUrl || undefined, specChoice, {
      catalogVersion:
        catalogMode === "221" && !grid.some((id) => id >= CORE_PALETTE_COUNT)
          ? CATALOG_MARD_221
          : CATALOG_MARD_291,
      scanFlags: [...flags].map(([i, source]) => ({ i, source, id: grid[i] })),
      ...saveOptions,
      occluded:
        mergedWatermarkRegions.length > 0 ||
        !!result.inpaintedWatermarkCells.length ||
        reviewIssues.some((i) => i.kind === "occluded"),
    });
  }

  function handleCellPick(i: number) {
    invalidate();
    if (pickMode === "erase_cell") {
      setManualCellOverrides((prev) => {
        const next = new Map(prev);
        next.set(i, -1);
        return next;
      });
      setAnchors((prev) => prev.filter((a) => a.cellIndex !== i));
      setPendingBgCalibration(null);
      return;
    }
    if (pickMode === "paint_cell") {
      const pid = paletteCodes.indexOf(anchorColor);
      if (pid < 0) return;
      setManualCellOverrides((prev) => {
        const next = new Map(prev);
        next.set(i, pid);
        return next;
      });
      setEmptySeeds((prev) => prev.filter((idx) => idx !== i));
      setPendingBgCalibration(null);
      return;
    }
    if (pickMode === "calibrate_empty") {
      if (!cachedScan || !result) return;
      const nextSeeds = emptySeeds.includes(i)
        ? emptySeeds
        : [...emptySeeds, i];
      try {
        const previewSnap = solveScan(cachedScan, {
          ...scanOptions(visionAnalysis, mergedWatermarkRegions, activePoolIds),
          emptySeedCells: nextSeeds,
          anchors: anchors.length ? anchors : undefined,
        });
        const curGrid = commitGrid ?? baseGridWithManual ?? result.grid;
        const previewGrid = enforceProtectedCells(previewSnap.result.grid, {
          baseGrid: previewSnap.result.grid,
          cols,
          rows,
          manualEmptyCells: manualEraseCells,
          manualAnchors: manualPaintAnchors,
        });
        let beforeBeads = 0;
        let afterBeads = 0;
        for (const v of curGrid) if (v >= 0) beforeBeads++;
        for (const v of previewGrid) if (v >= 0) afterBeads++;
        setPendingBgCalibration({
          cellIndex: i,
          beforeBeads,
          afterBeads,
          changedCount: diffGridCells(curGrid, previewGrid).length,
        });
      } catch (err) {
        setRepairError(err instanceof Error ? err.message : "背景校准预演失败");
      }
      return;
    }
    if (pickMode === "sample_ref") {
      if (!cachedScan) return;
      const cx = i % cols,
        cy = Math.floor(i / cols);
      const sampled = sampleRefCellRgb({
        rgba: cachedScan.rgba,
        imgWidth: cachedScan.width,
        imgHeight: cachedScan.height,
        cols,
        rows,
        cellX: cx,
        cellY: cy,
      });
      if (sampled) {
        setRefSampleState({
          cellIndex: i,
          rgb: sampled.rgb,
          hex: sampled.hex,
        });
        const matched = matchReferenceColorToPalette({
          rgb: sampled.rgb,
          topK: 5,
          includeExtended: catalogMode === "291",
          stockOnly: refPickerStockOnly && !!stockedIds?.length,
          stock,
          spec: specChoice,
        });
        if (matched.best) {
          setAnchorColor(matched.best.code);
        }
      }
      return;
    }
    if (pickMode === "calibrate_color") {
      const pid = paletteCodes.indexOf(anchorColor);
      if (pid < 0) return;
      retune();
      setManualCellOverrides((prev) => {
        if (!prev.has(i)) return prev;
        const next = new Map(prev);
        next.delete(i);
        return next;
      });
      setEmptySeeds((prev) => prev.filter((idx) => idx !== i));
      setAnchors((prev) => [
        ...prev.filter((a) => a.cellIndex !== i),
        { cellIndex: i, paletteId: pid },
      ]);
    }
  }

  const prevSizeButton =
    prevPhotoSize && (prevPhotoSize.w !== cols || prevPhotoSize.h !== rows) ? (
      <button type="button" onClick={restorePrevPhotoSize}>
        沿用上张尺寸 {prevPhotoSize.w}×{prevPhotoSize.h}
      </button>
    ) : null;

  const gridNode = stageCells && (
    <ScanReviewGrid
      previewCells={stageCells}
      cols={cols}
      rows={rows}
      reviewCell={compareStage === "after" ? reviewCell : undefined}
      lowConfidenceCells={
        compareStage === "after" ? pendingCells : result?.lowConfidenceCells
      }
      diffCells={activeDiffCells}
      emptySeeds={allProtectedEmptyCells}
      anchors={allProtectedAnchors}
      spotlightId={spotlightId}
      pickMode={pickMode}
      onPick={handleCellPick}
    />
  );

  const stageAspectVars = {
    "--scan-cols": cols,
    "--scan-rows": rows,
  } as CSSProperties;

  const displayedPipelineSteps = pipelining
    ? livePipelineSteps
    : (latestRepair?.pipeline?.steps ?? []);
  const runningPipelineStep =
    livePipelineSteps.find((s) => s.status === "running") ??
    livePipelineSteps[livePipelineSteps.length - 1];
  const effectivePipelineTotal =
    (visionOnlySession ? 4 : 5) + Number(reviewFinal);
  const effectivePipelineIdx = runningPipelineStep
    ? visionOnlySession && runningPipelineStep.index > 2
      ? runningPipelineStep.index - 1
      : runningPipelineStep.index
    : 1;
  const pipelineStageLabel = runningPipelineStep
    ? `Step ${effectivePipelineIdx}/${effectivePipelineTotal} ${runningPipelineStep.label}…`
    : `Step 1/${effectivePipelineTotal} 识别主体与手影干扰区…`;

  return (
    <>
      <Popup title="实拍还原" close={requestClose} wide>
        <>
          <div className="scan5" ref={rootRef}>
            <div className="scan-ai-bar">
              <span className="scan-hint" role="status">
                {svc.connected
                  ? `已连接：${svc.name} · 视觉 ${svc.visionModel}${
                      visionOnlySession ? "（纯视觉分析）" : ""
                    }${
                      !visionOnlySession &&
                      svc.capabilities.referenceImage &&
                      !svc.imageVerified
                        ? " · 重绘待验证权限"
                        : ""
                    }`
                  : "未连接 AI · 可直接开始本机离线识别，或连接 AI 辅助检查疑点"}
              </span>
              {canConfigureAI && (
                <button type="button" className="line5" onClick={openConfig}>
                  配置 AI 服务
                </button>
              )}
            </div>
            {confirmCloseOpen && (
              <div
                className="scan-inline-confirm scan-close-guard"
                role="region"
                aria-label="未保存修改提醒"
              >
                <span>
                  当前豆稿包含未保存的精修或标定修改，关闭弹窗后无法找回本次预览。
                </span>
                <div className="scan-chips">
                  <button
                    type="button"
                    onClick={() => setConfirmCloseOpen(false)}
                  >
                    继续核对
                  </button>
                  {sizeValid && commitGrid?.length === cols * rows && (
                    <button
                      type="button"
                      className="solid5"
                      onClick={() => commitCreate({ saveAsNew: true })}
                    >
                      先保存副本
                    </button>
                  )}
                  <button
                    type="button"
                    className="warn5"
                    onClick={() => {
                      invalidate();
                      close();
                    }}
                  >
                    放弃本次修改并关闭
                  </button>
                </div>
              </div>
            )}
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
                prevPhotoSize={prevPhotoSize}
                headingRef={stepHeadingRef}
                pick={pick}
                onContinue={() => setStep(2)}
                onRestorePrevSize={restorePrevPhotoSize}
                onSize={(w, h) => {
                  invalidate();
                  setSizeTouched(true);
                  setCols(w);
                  setRows(h);
                  if (!specChosen.current) setSpecChoice(specForSize(w, h));
                }}
                onSpec={(next) => {
                  invalidate();
                  specChosen.current = true;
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
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="scan-step-title"
                  >
                    2　对齐四个角
                  </h3>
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
                    {gridWarning && (
                      <p role="alert" className="scan-error">
                        {gridWarning} 当前 {cols} × {rows} 格。
                      </p>
                    )}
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
                          evidence={
                            kind === "pegboard_wip" &&
                            isZeroCalibration(calibration) &&
                            holeCache.current?.pixels === pixels &&
                            holeCache.current.scan &&
                            holeCache.current.scan.corners === corners &&
                            holeCache.current.scan.cols === cols &&
                            holeCache.current.scan.rows === rows
                              ? holeCache.current.scan.evidence
                              : undefined
                          }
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
                            onChange={previewCalibration}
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
                        <ScanKindPicker
                          kind={kind}
                          changeKind={changeKind}
                          compact
                        />
                      </div>
                      <p className="scan-hint">
                        {step2View === "quad"
                          ? kind === "pegboard_wip"
                            ? "豆孔清晰的单件作品可直接开始还原，自动数格并裁出主体。手动框选或填写尺寸时优先使用你的设置。"
                            : "拖动四角框住作品，再切到「正视角调网格」核对边界。"
                          : "照片已按四角拉成正视角平面：拖动蓝色四边或框内平移网格，观察左上/右下双联放大镜使首尾圆豆同时居中。"}
                      </p>
                      <GridSizeBar
                        cols={cols}
                        rows={rows}
                        onCommit={commitGridSize}
                        onAutoLock={() => autoLockSize(false)}
                        autoLockDisabled={busy || analyzing || !aligned}
                        extraActions={prevSizeButton}
                      />
                      {!patchDisabledReason ? (
                        <label className="scan-row">
                          <input
                            type="checkbox"
                            checked={assist}
                            disabled={busy || analyzing}
                            onChange={(e) => setAssist(e.target.checked)}
                          />
                          AI 辅助分析光照、水印和色盘
                        </label>
                      ) : (
                        <p className="scan-hint">
                          当前仅使用本机算法，照片不上传。连接视觉模型后可选 AI
                          辅助。
                        </p>
                      )}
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
                            本机底稿已完成，正在检查水印、光照和色盘。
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
                      <BeamAction
                        active={!busy && !analyzing && aligned}
                        strength={0.7}
                      >
                        <button
                          type="button"
                          className="solid5"
                          onClick={() => runScan(Boolean(gridWarning))}
                          disabled={busy || analyzing || !aligned}
                        >
                          {analyzing
                            ? "AI 分析中…"
                            : busy
                              ? "识别中…"
                              : gridWarning
                                ? "采用当前格数生成待核对稿"
                                : "开始还原"}
                        </button>
                      </BeamAction>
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
                  <h3
                    ref={stepHeadingRef}
                    tabIndex={-1}
                    className="scan-step-title"
                  >
                    3　核对豆稿
                  </h3>
                </div>
                <div className="scan-workbench">
                  <div className="scan-col-stage">
                    {colorDraft && (
                      <p role="status">
                        换色预览 · {colorDraft.indices.length}{" "}
                        格，备豆数按确认稿计算。
                      </p>
                    )}
                    <p className="scan-stats">
                      {cols} × {rows} 格　{occupied} 颗　{colorsUsed} 色
                      {lowConf > 0 && `　${lowConf} 格识别不确定（虚线标出）`}
                      {repaired &&
                        `　${
                          repairKind === "local"
                            ? "本机修补后"
                            : repairKind === "ai_patch"
                              ? "AI 补丁精修后"
                              : repairKind === "ai_pipeline"
                                ? "AI 深度还原后"
                                : "AI 修图后"
                        }　结构整齐度 ${repaired.scoreBefore} → ${repaired.scoreAfter}（改 ${totalChangedCells.length} 格 · 现 ${colorsUsed} 色）`}
                    </p>
                    <p className="scan-hint">
                      {cachedScan?.evidence
                        ? "豆孔定位 · 局部纠偏 · 三圈取色"
                        : "透视校正 · 网格取色"}
                      {visionAnalysis ? " · AI 辅助" : " · 本机还原"}
                    </p>
                    {scanNotice && (
                      <p role="alert" className="scan-error">
                        {scanNotice}
                      </p>
                    )}
                    {compareStage === "after" &&
                      commitCells &&
                      latestRepair?.pipeline?.reviewIssues && (
                        <ScanPhotoReview
                          issues={reviewIssues}
                          index={reviewIndex}
                          onIndex={setReviewIndex}
                          photo={warpedUrl}
                          grid={commitCells}
                          cols={cols}
                          rows={rows}
                        />
                      )}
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
                      {(repaired || colorDraft) && (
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
                            高亮改动格（
                            {colorDraft?.indices.length ??
                              totalChangedCells.length}{" "}
                            格）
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
                          onChange={previewCalibration}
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
                            setInspectWatermarkRegions(true);
                            setManualInpaintRegions((prev) => [...prev, box]);
                          }}
                        >
                          {gridNode}
                        </ScanOverlay>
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
                      <PixelMosaicStageLoader
                        active={
                          analyzing ||
                          patching ||
                          pipelining ||
                          busy ||
                          externalBusy
                        }
                        label={
                          pipelining
                            ? pipelineStageLabel
                            : analyzing
                              ? "正在视觉精校尺寸与本征色盘…"
                              : patching
                                ? "正在对照实拍生成坐标补丁…"
                                : externalBusy
                                  ? "正在对齐外部图纸落格…"
                                  : "正在采样重绘豆稿…"
                        }
                        orbState={
                          analyzing ||
                          (pipelining && runningPipelineStep?.id === "triage")
                            ? "searching"
                            : "shaping"
                        }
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
                          extraActions={prevSizeButton}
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
                                if (!commitGridSize(targetC, targetR)) return;
                                setVlmReconcile({
                                  ...vlmReconcile,
                                  usingFine: nextFine,
                                });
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
                        {commitCells && cachedScan && (
                          <ScanSwatches
                            scan={cachedScan}
                            grid={commitCells}
                            counts={countsByColor}
                            blocked={blockedSwatches}
                            pending={pendingCells}
                            pool={swatchPool}
                            visible={draftVisible}
                            stock={stock}
                            spec={specChoice}
                            catalogMode={catalogMode}
                            onCatalogMode={(nextMode) => {
                              if (nextMode === catalogMode) return;
                              retune();
                              setColorPreview(null);
                              if (nextMode === "221") {
                                if (
                                  paletteCodes.indexOf(anchorColor) >=
                                  CORE_PALETTE_COUNT
                                ) {
                                  setAnchorColor("H1");
                                }
                                setConfirmedPaletteIds((prev) =>
                                  prev.filter((id) => id < CORE_PALETTE_COUNT),
                                );
                              }
                              setCatalogMode(nextMode);
                            }}
                            maxColorsCap={maxColorsCap}
                            onMaxColorsCap={(nextCap) => {
                              retune();
                              setColorPreview(null);
                              setMaxColorsCap(nextCap);
                            }}
                            spotlightId={spotlightId}
                            onSpotlight={setSpotlightId}
                            preview={colorDraft}
                            onPreview={(next) => {
                              if (next) {
                                setOverlay("grid");
                                setHighlightDiff(true);
                              }
                              setColorPreview(next);
                              setCompareStage("after");
                            }}
                            onApply={applySwatch}
                            onMergeApply={(nextGrid, summaryText) => {
                              invalidate();
                              setColorPreview(null);
                              const sc = craftScore(nextGrid, cols, rows);
                              acceptCandidate(
                                {
                                  grid: nextGrid,
                                  image: "",
                                  scoreBefore: 0,
                                  scoreAfter: sc.total,
                                  colors: sc.colors,
                                  beads: sc.beads,
                                  candidates: 1,
                                  fellBack: false,
                                  changedCells: diffGridCells(
                                    commitCells,
                                    nextGrid,
                                  ),
                                },
                                "local",
                                "full_redraw",
                                false,
                                { summary: summaryText },
                              );
                            }}
                            canUndoGroupEdit={repairHistory.length > 0}
                            onUndoGroupEdit={undoLastRepair}
                            disabled={
                              busy ||
                              analyzing ||
                              pipelining ||
                              patching ||
                              externalBusy
                            }
                          />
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
                          inspectWatermarkRegions={inspectWatermarkRegions}
                          onToggleInspectWatermarkRegions={(next) =>
                            setInspectWatermarkRegions(next)
                          }
                          inpaintedCount={
                            repaired
                              ? 0
                              : (result?.inpaintedWatermarkCells.length ?? 0)
                          }
                        />
                        {lockedConflicts.count > 0 && (
                          <div
                            className="scan-inline-confirm"
                            role="region"
                            aria-label="锁定色号冲突提示"
                          >
                            <span>
                              有 {lockedConflicts.count} 处人工锁定色号（
                              {lockedConflicts.codes.join("、")}
                              ）不在当前限定色盘内，已优先保留锁定色号
                            </span>
                            <div className="scan-chips">
                              {useConfirmedPalette && !stockOnly && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmedPaletteIds((prev) => [
                                      ...new Set([
                                        ...prev,
                                        ...lockedConflicts.paletteIds,
                                      ]),
                                    ]);
                                  }}
                                >
                                  将锁定色并入色盘池
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  const conflictSet = new Set(
                                    lockedConflicts.paletteIds,
                                  );
                                  setAnchors((prev) =>
                                    prev.filter(
                                      (a) => !conflictSet.has(a.paletteId),
                                    ),
                                  );
                                  setManualCellOverrides((prev) => {
                                    const next = new Map(prev);
                                    for (const [k, v] of next) {
                                      if (v >= 0 && conflictSet.has(v)) {
                                        next.delete(k);
                                      }
                                    }
                                    return next;
                                  });
                                }}
                              >
                                清除冲突标定
                              </button>
                            </div>
                          </div>
                        )}
                        <ScanCalibrationPanel
                          pickMode={pickMode}
                          setPickMode={setPickMode}
                          anchorColor={anchorColor}
                          setAnchorColor={setAnchorColor}
                          overlayOn={overlay === "overlay"}
                          showOverlay={() => setOverlay("overlay")}
                          manualEraseCount={manualEraseCells.length}
                          manualPaintCount={manualPaintAnchors.length}
                          seedCount={emptySeeds.length}
                          anchorCount={anchors.length}
                          pendingBgCalibration={pendingBgCalibration}
                          onApplyBgCalibration={() => {
                            if (!pendingBgCalibration) return;
                            retune();
                            setBgCalibrationHistory((prev) => [
                              ...prev,
                              emptySeeds,
                            ]);
                            setEmptySeeds((prev) =>
                              prev.includes(pendingBgCalibration.cellIndex)
                                ? prev
                                : [...prev, pendingBgCalibration.cellIndex],
                            );
                            setPendingBgCalibration(null);
                          }}
                          onEraseOnlyFromPending={() => {
                            if (!pendingBgCalibration) return;
                            const idx = pendingBgCalibration.cellIndex;
                            setManualCellOverrides((prev) => {
                              const next = new Map(prev);
                              next.set(idx, -1);
                              return next;
                            });
                            setPendingBgCalibration(null);
                          }}
                          onCancelBgCalibration={() =>
                            setPendingBgCalibration(null)
                          }
                          canUndoBgCalibration={
                            emptySeeds.length > 0 ||
                            bgCalibrationHistory.length > 0
                          }
                          onUndoBgCalibration={() => {
                            retune();
                            setBgCalibrationHistory((prev) => {
                              if (!prev.length) {
                                setEmptySeeds([]);
                                return [];
                              }
                              const last = prev[prev.length - 1];
                              setEmptySeeds(last);
                              return prev.slice(0, -1);
                            });
                            setPendingBgCalibration(null);
                          }}
                          clearCalibration={() => {
                            invalidate();
                            if (emptySeeds.length > 0 || anchors.length > 0) {
                              retune();
                            }
                            setEmptySeeds([]);
                            setBgCalibrationHistory([]);
                            setPendingBgCalibration(null);
                            setAnchors([]);
                            setManualCellOverrides(new Map());
                            setRefSampleState(null);
                          }}
                          manualInpaintRegions={manualInpaintRegions}
                          setManualInpaintRegions={setManualInpaintRegions}
                          retune={retune}
                        />
                        {refSampleState &&
                          refSampleState.cellIndex >= 0 &&
                          refSampleState.cellIndex < cols * rows &&
                          (() => {
                            const matched = matchReferenceColorToPalette({
                              rgb: refSampleState.rgb,
                              topK: 5,
                              includeExtended: catalogMode === "291",
                              stockOnly:
                                refPickerStockOnly && !!stockedIds?.length,
                              stock,
                              spec: specChoice,
                            });
                            return (
                              <div
                                className="scan-inline-confirm"
                                role="region"
                                aria-label="参考图取色匹配"
                              >
                                <div className="scan-chips">
                                  <span>
                                    参考图原色{" "}
                                    <i
                                      aria-hidden="true"
                                      className="scan-palette-dot"
                                      style={{
                                        backgroundColor: refSampleState.hex,
                                      }}
                                    />{" "}
                                    {refSampleState.hex}（第{" "}
                                    {Math.floor(refSampleState.cellIndex / cols) +
                                      1}{" "}
                                    行{" "}
                                    {(refSampleState.cellIndex % cols) + 1} 列）
                                  </span>
                                  {!!stockedIds?.length && (
                                    <label>
                                      <input
                                        type="checkbox"
                                        checked={refPickerStockOnly}
                                        onChange={(e) =>
                                          setRefPickerStockOnly(
                                            e.target.checked,
                                          )
                                        }
                                      />{" "}
                                      仅配豆仓有货
                                    </label>
                                  )}
                                  <button
                                    type="button"
                                    className="line5"
                                    onClick={() => setRefSampleState(null)}
                                  >
                                    收起
                                  </button>
                                </div>
                                <div className="scan-chips">
                                  {matched.topMatches.map((m) => (
                                    <button
                                      key={m.id}
                                      type="button"
                                      onClick={() => {
                                        if (
                                          refSampleState.cellIndex < 0 ||
                                          refSampleState.cellIndex >= cols * rows
                                        ) {
                                          setRefSampleState(null);
                                          return;
                                        }
                                        setAnchorColor(m.code);
                                        setManualCellOverrides((prev) => {
                                          const next = new Map(prev);
                                          next.set(
                                            refSampleState.cellIndex,
                                            m.id,
                                          );
                                          return next;
                                        });
                                        setEmptySeeds((prev) =>
                                          prev.filter(
                                            (idx) =>
                                              idx !== refSampleState.cellIndex,
                                          ),
                                        );
                                      }}
                                    >
                                      <i
                                        aria-hidden="true"
                                        className="scan-palette-dot"
                                        style={{ backgroundColor: m.hex }}
                                      />{" "}
                                      {m.code} {m.nameZh} · ΔE00 {m.deltaE00}
                                      {m.inStock ? "（有货）" : ""}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            );
                          })()}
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
                          pipelining={pipelining}
                          busy={busy}
                          canCancel={!!activeTask.current}
                          hasWarp={!!warpedUrl}
                          repaired={repaired}
                          repairKind={repairKind}
                          repairDepth={repairHistory.length}
                          reviewFinal={reviewFinal}
                          setReviewFinal={setReviewFinal}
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
                          pipelineSteps={displayedPipelineSteps}
                          pipelineSummary={
                            latestRepair?.pipeline?.summary ?? ""
                          }
                          pipelineWarning={
                            latestRepair?.pipeline?.warning ?? ""
                          }
                          pipelineClusters={
                            latestRepair?.pipeline?.clusters ?? []
                          }
                          onRecolorCluster={recolorCluster}
                          runPipeline={runPipeline}
                          runAnalyze={() =>
                            cachedScan && analyzeDraft(cachedScan)
                          }
                          runPatch={runPatch}
                          invalidate={invalidate}
                          runLocalRepair={runLocalRepair}
                          runRepair={runRepair}
                          undoLastRepair={undoLastRepair}
                          retune={retune}
                          copiedSpell={copiedSpell}
                          setCopiedSpell={setCopiedSpell}
                          externalBusy={externalBusy}
                          externalImportMode={externalImportMode}
                          setExternalImportMode={setExternalImportMode}
                          importExternalChart={importExternalChart}
                        />
                        {pendingLimitCandidate &&
                          (() => {
                            const activeLimit = maxColors ?? 12;
                            return (
                              <div
                                className="scan-inline-confirm"
                                role="region"
                                aria-label="限色超限处理"
                              >
                                <span>
                                  新增颜色超出 {activeLimit} 色上限（候选共{" "}
                                  {pendingLimitCandidate.colorCount}{" "}
                                  色），已保留原稿
                                </span>
                                <div className="scan-chips">
                                  <button
                                    type="button"
                                    className="solid5"
                                    onClick={() => {
                                      const base =
                                        commitGrid ??
                                        baseGridWithManual ??
                                        result.grid;
                                      const projected =
                                        projectGridToPaletteBudget(
                                          pendingLimitCandidate.outcome.grid,
                                          base,
                                          activeLimit,
                                          {
                                            cols,
                                            rows,
                                            suspectMask: suspectInfo?.mask,
                                            repairScope:
                                              pendingLimitCandidate.scope,
                                            manualEmptyCells:
                                              allProtectedEmptyCells,
                                            manualAnchors: allProtectedAnchors,
                                          },
                                        );
                                      acceptCandidate(
                                        {
                                          ...pendingLimitCandidate.outcome,
                                          grid: projected,
                                        },
                                        pendingLimitCandidate.kind,
                                        pendingLimitCandidate.scope,
                                        true,
                                        pendingLimitCandidate.pipeline,
                                      );
                                    }}
                                  >
                                    映射到当前 {activeLimit} 色并应用
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const cand = pendingLimitCandidate;
                                      setLimitColors(false);
                                      setMaxColorsCap(null);
                                      acceptCandidate(
                                        cand.outcome,
                                        cand.kind,
                                        cand.scope,
                                        true,
                                        cand.pipeline,
                                      );
                                    }}
                                  >
                                    放开 {activeLimit} 色上限并应用
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPendingLimitCandidate(null)
                                    }
                                  >
                                    保留当前稿
                                  </button>
                                </div>
                              </div>
                            );
                          })()}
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

                    {confirmOverwriteOpen ? (
                      <div
                        className="scan-inline-confirm scan-overwrite-guard"
                        role="region"
                        aria-label="覆盖原作品确认"
                      >
                        <span>
                          即将用当前豆稿覆盖原作品《{retakeWorkName}
                          》，也可另存副本保留原稿。
                        </span>
                        <div className="scan-actions">
                          <button
                            type="button"
                            className="line5"
                            onClick={() => setConfirmOverwriteOpen(false)}
                          >
                            返回继续核对
                          </button>
                          <button
                            type="button"
                            className="line5"
                            onClick={() => commitCreate({ saveAsNew: true })}
                          >
                            另存为新作品（保留原稿）
                          </button>
                          <button
                            type="button"
                            className="solid5"
                            onClick={() => commitCreate({ saveAsNew: false })}
                          >
                            覆盖原作品
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="scan-actions scan-actions-pinned">
                        <button
                          type="button"
                          className="line5"
                          onClick={() => {
                            if (!confirmGeometryChange()) return;
                            invalidate();
                            setStep(1);
                          }}
                        >
                          换照片
                        </button>
                        <button
                          type="button"
                          className="line5"
                          onClick={() => {
                            if (!confirmGeometryChange()) return;
                            invalidate();
                            setStep(2);
                          }}
                        >
                          重放四角
                        </button>
                        {willOverwriteRetake && (
                          <button
                            type="button"
                            className="line5"
                            disabled={
                              !sizeValid || commitGrid?.length !== cols * rows
                            }
                            onClick={() => commitCreate({ saveAsNew: true })}
                          >
                            另存为新作品（保留原稿）
                          </button>
                        )}
                        <button
                          type="button"
                          className="solid5"
                          disabled={
                            !sizeValid || commitGrid?.length !== cols * rows
                          }
                          onClick={() => {
                            if (willOverwriteRetake) {
                              setConfirmOverwriteOpen(true);
                              return;
                            }
                            commitCreate({ saveAsNew: false });
                          }}
                        >
                          进入像素编辑
                        </button>
                      </div>
                    )}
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
