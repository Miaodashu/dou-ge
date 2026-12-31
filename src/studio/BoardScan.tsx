import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { OccupancyReview, type Proposal } from "./scan/OccupancyReview";
import { Popup, Preview } from "./common";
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
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  isSpecialOpticalPaletteId,
  paletteCodes,
  paletteHex,
  paletteIdsForCatalog,
  type CatalogMode,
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
import { scanEvidence, acceptsMeasuredMerge } from "./scan/scan-evidence";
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

type RepairKind = "ai_pipeline" | "ai" | "ai_patch" | "local" | "import";

type PipelineMeta = {
  merge?: boolean;
  writable?: number[];
  inferred?: number[];
  constraints?: { groups: number[][]; pairs: [number, number][] }[];
  reviewIssues?: ReviewIssue[];
  lowConfidenceCells?: number[];
  clusters?: PipelineClusterItem[];
  summary?: string;
  warning?: string;
  steps?: PipelineStepState[];
};

type RepairHistoryEntry = {
  scan: ScanSnapshot | null;
  manual: Map<number, number>;
  basedOn: number[];
  outcome: RepairOutcome;
  kind: RepairKind;
  scope: RepairScope;
  pipeline?: PipelineMeta;
};

export function BoardScan({
  close,
  create,
  registerLeaveGuard,
  ensureBackFloor,
  spec,
  initialSize,
  specLocked,
  retakeWorkName,
  stock = {},
}: {
  close: () => void;
  registerLeaveGuard?: (guard: (() => boolean) | null) => void;
  ensureBackFloor?: () => void;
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
      scanLimit?: number | null;
      scanLocks?: import("./model").Work["scanLocks"];
      scanOriginal?: import("./model").Work["scanOriginal"];
      history?: import("./model").Work["history"];
      initialGrid?: number[];
      scanAppearance?: import("./model").Work["scanAppearance"];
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
  const [catalogMode, setCatalogMode] = useState<CatalogMode>("249");
  const [maxColorsCap, setMaxColorsCap] = useState<number | null>(null);
  const [refSampleState, setRefSampleState] = useState<{
    cellIndex: number;
    rgb: [number, number, number];
    hex: string;
  } | null>(null);
  const [refPickerStockOnly, setRefPickerStockOnly] = useState(false);
  const [emptySeeds, setEmptySeeds] = useState<number[]>([]);
  const [bgCalibrationHistory, setBgCalibrationHistory] = useState<number[]>(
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
    currentDraft?: boolean;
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
  const initialGrid = useRef<number[] | undefined>(undefined);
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

  const [proposal, setProposal] = useState<Proposal | null>(null);
  const activeProposal = useRef<Proposal | null>(null);
  function requestChoices(
    before: number[],
    after: number[],
    cols: number,
    description?: string,
  ) {
    return new Promise<Set<number> | null>((resolve) => {
      const item = { before, after, cols, description, resolve };
      activeProposal.current = item;
      setProposal(item);
    });
  }
  const finishChoices = useCallback((selection: Set<number> | null) => {
    activeProposal.current?.resolve(selection);
    activeProposal.current = null;
    setProposal(null);
  }, []);
  const [saveAfter, setSaveAfter] = useState<{ saveAsNew?: boolean } | null>(
    null,
  );
  const [inpaintPreview, setInpaintPreview] = useState<number[] | null>(null);
  const invalidate = useCallback(() => {
    finishChoices(null);
    setSaveAfter(null);
    setInpaintPreview(null);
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
  }, [finishChoices]);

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

  const [photoFill, setPhotoFill] = useState(true);
  type Frame = import("./model").Work["history"][number];
  const firstScan = useRef<import("./model").Work["scanOriginal"]>(undefined);
  const [advisoryRegions, setAdvisoryRegions] = useState<Region[]>([]);
  const [annotations, setAnnotations] = useState<{
    scan: ScanSnapshot | null;
    repair: RepairHistoryEntry | null;
    issues: ReviewIssue[];
  } | null>(null);
  const actionToken = {};
  function snapshot() {
    return {
      actionToken,
      cols,
      rows,
      specChoice,
      annotations,
      advisoryRegions,
      aiDefaultPaletteIds,
      vlmReconcile,
      frame: commitGrid ? saveFrame(commitGrid) : undefined,
      repairHistory,
      catalogMode,
      maxColorsCap,
      stockOnly,
      limitColors,
      sensitivity,
      shading,
      manualCellOverrides,
      emptySeeds,
      anchors,
      bgCalibrationHistory,
      manualInpaintRegions,
      watermarkRepair,
      inspectWatermarkRegions,
      visionAnalysis,
      confirmedPaletteIds,
      useConfirmedPalette,
      cachedScan,
    };
  }
  type Revision = ReturnType<typeof snapshot>;
  const [past, setPast] = useState<Revision[]>([]);
  const [future, setFuture] = useState<Revision[]>([]);
  function checkpoint() {
    if (step !== 3 || !cachedScan) return;
    const current = snapshot();
    setPast((items) =>
      items.at(-1)?.actionToken === current.actionToken
        ? items
        : [...items.slice(-19), current],
    );
    setFuture([]);
  }
  function restoreRevision(back: boolean) {
    const s = (back ? past : future).at(-1);
    if (!s) return;
    invalidate();
    const current = snapshot();
    (back ? setFuture : setPast)((items) => [...items, current]);
    (back ? setPast : setFuture)((items) => items.slice(0, -1));
    setCols(s.cols);
    setRows(s.rows);
    setSpecChoice(s.specChoice);
    setAnnotations(s.annotations);
    setAdvisoryRegions(s.advisoryRegions);
    setAiDefaultPaletteIds(s.aiDefaultPaletteIds);
    setVlmReconcile(s.vlmReconcile);
    setRepairHistory(s.repairHistory);
    setCatalogMode(s.catalogMode);
    setMaxColorsCap(s.maxColorsCap);
    setStockOnly(s.stockOnly);
    setLimitColors(s.limitColors);
    setSensitivity(s.sensitivity);
    setShading(s.shading);
    setManualCellOverrides(s.manualCellOverrides);
    setEmptySeeds(s.emptySeeds);
    setAnchors(s.anchors);
    setBgCalibrationHistory(s.bgCalibrationHistory);
    setManualInpaintRegions(s.manualInpaintRegions);
    setWatermarkRepair(s.watermarkRepair);
    setInspectWatermarkRegions(s.inspectWatermarkRegions);
    setVisionAnalysis(s.visionAnalysis);
    setConfirmedPaletteIds(s.confirmedPaletteIds);
    setUseConfirmedPalette(s.useConfirmedPalette);
    setCachedScan(s.cachedScan);
    setPendingBgCalibration(null);
    setCompareStage("after");
    setScanNotice("");
  }
  function retune() {
    checkpoint();
    if (currentAnnotations?.issues.length)
      setScanNotice("采样变化后旧复核标记仅保留在原稿次，可撤销调整查看。");
    else if (repairHistory.length)
      setScanNotice(
        "正在预览调整，已保留确认修改。若与色池冲突，请撤销本次调整或重新选色。",
      );
    invalidate();
    setPendingLimitCandidate(null);
    setPendingBgCalibration(null);
    setConfirmOverwriteOpen(false);
    setCompareStage("after");
  }

  function undoLastRepair() {
    const prev = past.at(-1);
    if (
      prev &&
      prev.cachedScan === cachedScan &&
      prev.manualCellOverrides === manualCellOverrides &&
      prev.repairHistory.at(-1) === repairHistory.at(-2) &&
      prev.repairHistory.length === repairHistory.length - 1
    ) {
      restoreRevision(true);
      return;
    }
    checkpoint();
    invalidate();
    setPendingLimitCandidate(null);
    setConfirmOverwriteOpen(false);
    setCompareStage("after");
    setRepairHistory((prev) => prev.slice(0, -1));
  }

  const catalogAllowed = useMemo(
    () => paletteIdsForCatalog(catalogMode),
    [catalogMode],
  );
  const allowed = useMemo(() => {
    if (stockOnly) {
      if (!stockedIds) return [];
      const allowSet = new Set(catalogAllowed);
      return stockedIds.filter((id) => allowSet.has(id));
    }
    return catalogAllowed;
  }, [stockOnly, stockedIds, catalogAllowed]);
  const activePoolIds =
    useConfirmedPalette && confirmedPaletteIds.length
      ? confirmedPaletteIds
      : undefined;
  const effectiveRepairAllowed = useMemo(() => {
    if (allowed && activePoolIds) {
      const inter = activePoolIds.filter((id) => allowed.includes(id));
      return inter;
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
  }, [stockOnly, activePoolIds, effectiveRepairAllowed]);

  const stockKey = allowed?.join(",");
  const latestAllowed = useRef(allowed);
  useLayoutEffect(() => {
    if (latestAllowed.current?.join(",") !== stockKey) invalidate();
    latestAllowed.current = allowed;
  }, [allowed, stockKey, invalidate]);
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
      preserveMaskOccupancy: true,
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
    setAnnotations(null);
    setAdvisoryRegions([]);
    firstScan.current = localFrame(next);
    initialGrid.current = next.result.grid.slice();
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
    setPast([]);
    setFuture([]);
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
    if (kind === "ironed_piece" && !sizeTouched && !acceptEstimate) {
      setStep2View("quad");
      setGridWarning(
        "熨烫作品无法可靠推算行列。请先核对四角与实际行列，再确认继续。",
      );
      return;
    }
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
          if (holes.detachedCandidates)
            setScanNotice(
              `发现 ${holes.detachedCandidates} 处独立孔群，请核对主体外沿与独立图案。`,
            );
          setCorners(holes.corners);
        }
        setVisionAnalysis(analysis);
        setVlmReconcile(null);
        commitLocal(draft);
        firstScan.current = localFrame(local);
        if (analysis)
          setPast([
            {
              ...snapshot(),
              cols: local.cols,
              rows: local.rows,
              frame: localFrame(local),
              annotations: null,
              advisoryRegions: [],
              cachedScan: local,
              visionAnalysis: null,
              vlmReconcile: null,
              repairHistory: [],
              manualCellOverrides: new Map(),
              emptySeeds: [],
              anchors: [],
              bgCalibrationHistory: [],
              manualInpaintRegions: [],
            },
          ]);
        if (draft.cols === local.cols && draft.rows === local.rows)
          initialGrid.current = local.result.grid.slice();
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
      const allowSet = new Set(catalogAllowed);
      const pool = stockOnly
        ? paletteCodes.flatMap((code, i) =>
            stock[nextSpec + "/" + code] > 0 && allowSet.has(i) ? [i] : [],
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
          " 发送校正后的实拍图，分析水印、光照和色盘，最多 1 次视觉调用，可能产生费用。确认调用？",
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
      const draft = solveScan(geometry, {
        ...options,
        preselectedPaletteIds: activePoolIds,
        ...(!commit ? { emptySeedCells: emptySeeds, anchors } : {}),
      });
      // An AI estimate can populate the picker but never restrict matching.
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
      const edits = diffGridCells(local.result.grid, draft.result.grid);
      const declined = new Map<number, number>();
      let compared = false;
      if (sameDims && local.cols === draft.cols && local.rows === draft.rows) {
        const occupancy = edits.filter(
          (i) => local.result.grid[i] < 0 !== draft.result.grid[i] < 0,
        );
        if (
          occupancy.length >
          Math.max(1, Math.floor(draft.result.grid.length * 0.03))
        ) {
          if (
            analysis.watermarkRegions?.length &&
            confirm("分析建议增删过多，已拦截。仅保留遮挡框用于局部核对？")
          ) {
            if (commit) commit(local, null);
            else checkpoint();
            setAdvisoryRegions((prev) => [
              ...(commit ? [] : prev),
              ...(analysis.watermarkRegions ?? []),
            ]);
            setScanNotice("已保留本机稿，遮挡框只用于核对。");
          } else commit?.(local, null);
          return;
        }
        if (occupancy.length) {
          const chosen = await requestChoices(
            local.result.grid,
            draft.result.grid,
            draft.cols,
            `分析建议标记 ${analysis.watermarkRegions?.length ?? 0} 处遮挡。`,
          );
          if (!task.live()) return;
          if (!chosen) {
            commit?.(local, null);
            return;
          }
          compared = true;
          for (const i of occupancy)
            if (!chosen.has(i)) declined.set(i, local.result.grid[i]);
        }
      }
      if (
        !compared &&
        !confirm(
          `分析建议调整 ${edits.length} 格，标记 ${analysis.watermarkRegions?.length ?? 0} 处遮挡。采用建议并进入核对？取消保留本机稿。`,
        )
      ) {
        commit?.(local, null);
        return;
      }
      if (commit) {
        commit(draft, analysis);
        setVlmReconcile(reconcile);
      } else {
        checkpoint();
        // Re-analysis of an existing draft must not reset manual edits or anchors.
        setVisionAnalysis(analysis);
        setCachedScan(draft);
      }
      if (declined.size)
        setManualCellOverrides((prev) => new Map([...declined, ...prev]));
      if (suggested.length) {
        setAiDefaultPaletteIds(suggested);
        setConfirmedPaletteIds(suggested);
        setUseConfirmedPalette(false);
        setScanNotice("已保留 AI 候选色盘供手选，当前稿仍按允许色池匹配。");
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
      if (!eraseIdxSet.has(a.cellIndex) && !emptySeeds.includes(a.cellIndex)) {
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
    catalogMode,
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

  // Changing occupancy invalidates the precondition for a prior colour edit.
  // Keep it in history, suspend it and block saving until explicitly resolved.
  const conflicts = useMemo(() => {
    if (!result || !latestRepair || repairKind === "import")
      return new Set<number>();
    const { basedOn, outcome } = latestRepair;
    const locked = new Set([
      ...allProtectedEmptyCells,
      ...allProtectedAnchors.map((a) => a.cellIndex),
    ]);
    return new Set(
      outcome.changedCells.filter(
        (i) =>
          !locked.has(i) &&
          result.grid[i] < 0 !== basedOn[i] < 0 &&
          result.grid[i] !== outcome.grid[i],
      ),
    );
  }, [
    result,
    latestRepair,
    repairKind,
    allProtectedEmptyCells,
    allProtectedAnchors,
  ]);
  // Committed draft vs visual stage preview (which allows temporary before/after compare).
  const commitGrid = useMemo(() => {
    if (!result || !repaired) return baseGridWithManual;
    // Replay only explicitly accepted changes against the new solution. The
    // current locks always take precedence, including calibration anchors.
    const next = result.grid.slice();
    for (const i of repaired.changedCells)
      if (i < next.length && !conflicts.has(i)) next[i] = repaired.grid[i];
    for (const i of allProtectedEmptyCells) next[i] = -1;
    for (const a of allProtectedAnchors) next[a.cellIndex] = a.paletteId;
    return next;
  }, [
    repaired,
    conflicts,
    repairKind,
    result,
    baseGridWithManual,
    allProtectedEmptyCells,
    allProtectedAnchors,
  ]);

  const currentPipeline =
    latestRepair && latestRepair.scan === cachedScan
      ? latestRepair.pipeline
      : undefined;
  const activeClusters =
    latestRepair?.manual === manualCellOverrides
      ? currentPipeline?.clusters
      : undefined;
  const currentAnnotations =
    annotations &&
    annotations.scan === cachedScan &&
    annotations.repair === latestRepair
      ? annotations
      : null;
  const reviewIssues = useMemo(
    () => [
      ...new Map(
        [
          ...(currentPipeline?.reviewIssues ?? []),
          ...(currentAnnotations?.issues ?? []),
        ]
          .filter((x) => !manualCellOverrides.has(x.cellIndex))
          .map((x) => [x.cellIndex, x]),
      ).values(),
    ],
    [currentPipeline, currentAnnotations, manualCellOverrides],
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
    for (const issue of reviewIssues) pending.add(issue.cellIndex);
    for (const i of result.inpaintedWatermarkCells) pending.add(i);
    for (const i of currentPipeline?.inferred ?? []) pending.add(i);
    for (const i of currentPipeline?.lowConfidenceCells ?? []) pending.add(i);
    return [...pending].filter((i) => !locked.has(i));
  }, [
    result,
    reviewIssues,
    commitGrid,
    currentPipeline,
    allProtectedEmptyCells,
    allProtectedAnchors,
  ]);

  const suspectInfo = useMemo(() => {
    if (!result) return null;
    const currentGrid = commitGrid ?? result.grid;
    const info = buildSuspectMask({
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
    if (!inspectWatermarkRegions) {
      const excluded = new Set(
        result.watermarkSuspects ?? result.inpaintedWatermarkCells,
      );
      for (const i of info.suspectCells) {
        if (
          excluded.has(i) ||
          cellTouchesNormalizedRegions(
            i % cols,
            Math.floor(i / cols),
            cols,
            rows,
            mergedWatermarkRegions,
          )
        )
          info.mask[i] = 0;
      }
      return {
        ...info,
        suspectCells: info.suspectCells.filter((i) => info.mask[i]),
        coreCells: info.coreCells.filter((i) => info.mask[i]),
      };
    }
    return info;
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
        ...(inspectWatermarkRegions ? [] : (result?.watermarkSuspects ?? [])),
        ...reviewIssues
          .filter((i) => i.kind === "occluded")
          .map((i) => i.cellIndex),
        ...(result?.grid.flatMap((id, i) => (id < 0 ? [i] : [])) ?? []),
      ]),
    [
      allProtectedEmptyCells,
      allProtectedAnchors,
      result,
      reviewIssues,
      inspectWatermarkRegions,
    ],
  );
  const colorDraft = colorPreview?.base === commitCells ? colorPreview : null;
  const swatchPool = useMemo(() => {
    const basePool = stockOnly
      ? (stockedIds ?? []).filter(
          (id) => !activePoolIds || activePoolIds.includes(id),
        )
      : activePoolIds;
    if (catalogMode === "291") return basePool;
    const allowSet = new Set(catalogAllowed);
    return (basePool ?? catalogAllowed).filter((id) => allowSet.has(id));
  }, [stockOnly, stockedIds, activePoolIds, catalogMode, catalogAllowed]);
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
    if (!stageCells) return m;
    for (const v of stageCells) {
      if (v >= 0) m.set(v, (m.get(v) ?? 0) + 1);
    }
    return m;
  }, [stageCells]);

  const occupied = useMemo(() => {
    if (!stageCells) return 0;
    let n = 0;
    for (const v of stageCells) if (v >= 0) n++;
    return n;
  }, [stageCells]);

  const lowConf = pendingCells.length;
  const previewCounts = useMemo(() => {
    if (!colorDraft || !draftVisible) return countsByColor;
    const counts = new Map<number, number>();
    for (const id of colorDraft.grid)
      if (id >= 0) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  }, [colorDraft, draftVisible, countsByColor]);
  const colorsUsed = previewCounts.size;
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

    if (catalogMode === "221" && grid.some((id) => id >= CORE_PALETTE_COUNT))
      return {
        error: "稿件含扩展色，请切换到 291 色卡或重新指定锁格。",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    if (
      catalogMode === "249" &&
      grid.some((id) => isSpecialOpticalPaletteId(id))
    )
      return {
        error: "稿件含珠光或夜光特殊色，请切换到 291 色卡或重新指定锁格。",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    const locks = new Map(
      allProtectedAnchors.map((a) => [a.cellIndex, a.paletteId]),
    );
    if (
      allProtectedEmptyCells.some((i) => grid[i] !== -1) ||
      allProtectedAnchors.some((a) => grid[a.cellIndex] !== a.paletteId) ||
      grid.some(
        (id) => !Number.isInteger(id) || id < -1 || id >= paletteCodes.length,
      )
    )
      return {
        error: "锁定位置或色号无效，已保留原稿",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    const totalIds = new Set<number>();
    const nonAnchorIds = new Set<number>();
    for (const [index, id] of grid.entries()) {
      if (id >= 0) {
        totalIds.add(id);
        if (locks.get(index) !== id) nonAnchorIds.add(id);
      }
    }
    if (!totalIds.size) {
      return {
        error: "空稿不能保存或覆盖原作品，请先核对占格。",
        colorLimitExceeded: false,
        colorCount: 0,
      };
    }
    const current = effectiveRepairAllowed;
    if (
      !current?.length ||
      [...nonAnchorIds].some((id) => !current.includes(id))
    ) {
      return {
        error: stockOnly
          ? "库存色号不足或已变化，请重新识别或取消仅用有货色号"
          : "当前色卡与限定色池冲突，请核对色号",
        colorLimitExceeded: false,
        colorCount: totalIds.size,
      };
    }
    if (!bypassColorLimit && maxColors && totalIds.size > maxColors) {
      return {
        error: "",
        colorLimitExceeded: true,
        colorCount: totalIds.size,
      };
    }
    return { error: "", colorLimitExceeded: false, colorCount: totalIds.size };
  }

  async function acceptCandidate(
    outcome: RepairOutcome,
    nextKind: RepairKind,
    appliedScope: RepairScope = repairScope,
    limitAction: false | "project" | "release" = false,
    pipelineMeta?: PipelineMeta,
  ) {
    if (
      outcome.grid.length !== cols * rows ||
      outcome.grid.some(
        (id) => !Number.isInteger(id) || id < -1 || id >= paletteCodes.length,
      )
    ) {
      setRepairError("格数或色号不合法，已保留当前稿");
      return;
    }
    if (conflicts.size) {
      setRepairError("占格变化与已确认改稿冲突，请先撤销调整或撤回对应修图。");
      return;
    }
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
    if (!inspectWatermarkRegions) {
      const excluded = new Set(
        result?.watermarkSuspects ?? result?.inpaintedWatermarkCells,
      );
      for (let i = 0; i < guardedGrid.length; i++)
        if (
          excluded.has(i) ||
          cellTouchesNormalizedRegions(
            i % cols,
            Math.floor(i / cols),
            cols,
            rows,
            mergedWatermarkRegions,
          )
        )
          guardedGrid[i] = currentBase[i];
    }
    const constraints = [
      ...new Set([
        ...(currentPipeline?.constraints ?? []),
        ...(pipelineMeta?.constraints ?? []),
      ]),
    ];
    if (constraints.length) pipelineMeta = { ...pipelineMeta, constraints };
    if (nextKind !== "local" && nextKind !== "import" && !limitAction) {
      const diff = diffGridCells(currentBase, guardedGrid);
      const occupancy = diff.filter(
        (i) => guardedGrid[i] < 0 !== currentBase[i] < 0,
      );
      const cumulative = currentBase.filter(
        (id, i) => id < 0 !== originGrid[i] < 0,
      ).length;
      // A deliberate whole-image redraw is distinct from a small corrective
      // patch. Both still require a separate decision per addition/deletion.
      const maxOccupancyDelta =
        nextKind === "ai" && appliedScope === "full_redraw" ? 0.35 : 0.03;
      if (
        cumulative >
        Math.max(1, Math.floor(currentBase.length * maxOccupancyDelta))
      ) {
        setRepairError("候选增删占格过多，已保留当前稿。");
        return;
      }
      if (occupancy.length) {
        const generation = scanGenRef.current,
          epoch = currentAIService().epoch;
        const chosen = await requestChoices(currentBase, guardedGrid, cols);
        if (
          !chosen ||
          generation !== scanGenRef.current ||
          epoch !== currentAIService().epoch
        )
          return;
        for (const i of occupancy)
          if (!chosen.has(i)) guardedGrid[i] = currentBase[i];
        const final = diffGridCells(currentBase, guardedGrid);
        if (!final.length) return;
        if (
          Math.max(
            chosen.size,
            guardedGrid.filter((id, i) => id < 0 !== originGrid[i] < 0).length,
          ) > Math.max(1, Math.floor(currentBase.length * maxOccupancyDelta))
        ) {
          setRepairError("所选增删累计超出范围，已保留当前稿。");
          return;
        }
      } else if (
        diff.length &&
        !confirm(
          `候选修改 ${diff.length} 格。采纳到当前稿？可撤销，取消保留原稿。`,
        )
      )
        return;
    }
    for (const { groups, pairs } of constraints) {
      const ids = groups.map(
        (cells) =>
          new Set(cells.map((i) => guardedGrid[i]).filter((id) => id >= 0)),
      );
      if (
        pairs.some(
          ([a, b]) =>
            !ids[a - 1] ||
            !ids[b - 1] ||
            [...ids[a - 1]].some(
              (id) =>
                ids[b - 1].has(id) &&
                [...groups[a - 1], ...groups[b - 1]].some(
                  (i) => guardedGrid[i] === id && currentBase[i] !== id,
                ),
            ),
        )
      ) {
        setRepairError("建议使要求分开的颜色合并，已保留当前稿。");
        return;
      }
    }
    const corrective = nextKind === "ai_patch" || nextKind === "ai_pipeline";
    if (
      (corrective || pipelineMeta?.merge) &&
      cachedScan &&
      !acceptsMeasuredMerge(cachedScan, currentBase, guardedGrid)
    ) {
      setRepairError("补丁与实采或同料成员色差过大，已保留当前稿。");
      return;
    }
    if (
      corrective &&
      Math.max(
        diffGridCells(currentBase, guardedGrid).length,
        diffGridCells(originGrid, guardedGrid).length,
      ) > Math.max(4, currentBase.filter((id) => id >= 0).length * 0.35)
    ) {
      setRepairError("补丁修改面积过大，已保留当前稿。");
      return;
    }
    const carried = currentPipeline ?? {};
    if (currentPipeline || reviewIssues.length) {
      const retained = (i: number) => guardedGrid[i] === currentBase[i];
      const issues = new Map(
        reviewIssues
          .filter((item) => retained(item.cellIndex))
          .map((item) => [item.cellIndex, item]),
      );
      for (const issue of pipelineMeta?.reviewIssues ?? [])
        issues.set(issue.cellIndex, issue);
      pipelineMeta = {
        ...pipelineMeta,
        reviewIssues:
          reviewIssues.length || pipelineMeta?.reviewIssues
            ? [...issues.values()]
            : undefined,
        inferred: [
          ...(carried.inferred ?? []).filter(retained),
          ...(pipelineMeta?.inferred ?? []),
        ],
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
    if (
      corrective &&
      guardedGrid.some(
        (id, i) =>
          currentBase[i] !== id &&
          ((appliedScope === "local_guarded" && !suspectInfo?.mask[i]) ||
            (id >= 0 && !effectiveRepairAllowed?.includes(id))),
      )
    ) {
      setRepairError("补丁超出当前授权范围，已保留当前稿。");
      return;
    }
    const check = validateGridForCommit(guardedGrid, limitAction === "release");
    if (limitAction === "project" && check.colorLimitExceeded) {
      setRepairError("映射后仍超出上限，已保留当前稿。");
      return;
    }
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
    for (const i of [
      ...allProtectedEmptyCells,
      ...allProtectedAnchors.map((a) => a.cellIndex),
    ])
      storedGrid[i] = (repaired?.grid ?? result?.grid ?? guardedGrid)[i];
    checkpoint();
    if (limitAction === "release") {
      setLimitColors(false);
      setMaxColorsCap(null);
    }
    setRepairHistory((prev) => [
      ...prev.slice(-9),
      {
        scan: cachedScan,
        manual: manualCellOverrides,
        basedOn: (result?.grid ?? originGrid).slice(),
        outcome: {
          ...normalizedOutcome,
          grid: storedGrid,
          changedCells:
            nextKind === "import"
              ? storedGrid.map((_, i) => i)
              : [
                  ...new Set([
                    ...(repaired?.changedCells ?? []),
                    ...diffGridCells(currentBase, guardedGrid),
                  ]),
                ],
        },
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

  async function runPipeline(onlyReview = false) {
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
    if (!cachedScan || !effectiveRepairAllowed?.length) {
      setRepairError("没有可用实采稿或色池，未调用 AI");
      return;
    }
    const local = repairScope === "local_guarded";
    const suspectCells = suspectInfo?.suspectCells ?? [];
    const reviewOnly =
      onlyReview || (local && !suspectCells.length && reviewFinal);
    if (!reviewOnly && local && !suspectCells.length && !reviewFinal) {
      setRepairError(
        "没有待修格，未调用 AI。可选择原图复核，或在高级工具切换到全图重绘。",
      );
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        reviewOnly
          ? `将向 ${svc.name}（${svc.visionModel}）发送原照拉直图与当前稿对照，最多 1 次视觉调用，可能产生费用。仅标疑点，不修改稿件。继续？`
          : `将向 ${svc.name}（${svc.visionModel}）发送拉直照片、当前稿和实采比色表，最多 4 次视觉调用，不生图。进行 AI 深度还原（${local ? "局部 " + suspectCells.length + " 格" : "全盘仅合色"}）。${reviewFinal ? "将额外发送原图与成稿对照图，最多增加 1 次视觉调用，复核只标疑点。" : ""}可能产生费用。确认调用？`,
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

      const evidence = scanEvidence(
        cachedScan,
        baseGrid,
        pendingCells,
        new Set(allProtectedAnchors.map((a) => a.cellIndex)),
      );
      const out = await callPipelineAI(
        {
          confirm: true,
          scanKind: kind,
          cols,
          rows,
          lockDimensions: true,
          repairScope,
          suspectCells: local ? suspectCells : undefined,
          reviewOnly,
          reviewFinal: reviewOnly || reviewFinal,
          maxReviewRounds: 1,
          enablePhotometricCleanse: false,
          scanEvidence: evidence,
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
      if (
        !out.ok ||
        (out.reviewRoundsUsed ?? 0) > Number(reviewOnly || reviewFinal) ||
        out.lowConfidenceCells?.some(
          (i) => !Number.isInteger(i) || i < 0 || i >= baseGrid.length,
        ) ||
        (reviewOnly &&
          (out.reviewRoundsUsed !== 1 ||
            out.grid.some((id, i) => id !== baseGrid[i]))) ||
        (out.reviewIssues &&
          (!Array.isArray(out.reviewIssues) || out.reviewIssues.length > 24)) ||
        out.reviewIssues?.some(
          (item) =>
            !["color", "missing", "extra", "alignment", "occluded"].includes(
              item.kind,
            ) ||
            !Number.isInteger(item.cellIndex) ||
            item.cellIndex < 0 ||
            item.cellIndex >= baseGrid.length ||
            allProtectedEmptyCells.includes(item.cellIndex) ||
            allProtectedAnchors.some((a) => a.cellIndex === item.cellIndex),
        )
      ) {
        throw Error("复核回包与授权不符，已保留原稿");
      }
      if (
        out.degraded ||
        out.steps?.some((step) => step.status === "degraded")
      ) {
        setRepairError(
          "AI 还原未完整完成，已保留调用前原稿。" + (out.partialWarning ?? ""),
        );
        return;
      }
      if (
        out.grid.some(
          (id, i) =>
            id !== baseGrid[i] &&
            ((local && !suspectInfo?.mask[i]) ||
              allProtectedEmptyCells.includes(i) ||
              allProtectedAnchors.some((a) => a.cellIndex === i) ||
              !effectiveRepairAllowed.includes(id)),
        ) ||
        diffGridCells(baseGrid, out.grid).length >
          Math.max(4, baseGrid.filter((id) => id >= 0).length * 0.35)
      ) {
        throw Error("建议越权或面积过大，已保留调用前原稿。");
      }
      if (out.grid.some((id, i) => id < 0 !== baseGrid[i] < 0)) {
        setRepairError("AI 建议改变占格，已拦截。请对照原图逐格确认。");
        return;
      }
      const ids = new Set(out.clusters.map((c) => c.clusterId));
      if (ids.size !== out.clusters.length)
        throw Error("返回色簇编号重复，已保留原稿。");
      const listed = new Set<number>();
      if (
        out.clusters.some(
          (c) =>
            !Number.isInteger(c.clusterId) ||
            c.clusterId < 1 ||
            !Array.isArray(c.cellIndices) ||
            c.cellIndices.length !== c.cellCount ||
            !c.cellCount ||
            !paletteCodes[c.paletteId] ||
            paletteCodes[c.paletteId] !== c.mardCode ||
            c.cellIndices.some((i) => {
              if (
                !Number.isInteger(i) ||
                listed.has(i) ||
                out.grid[i] !== c.paletteId
              )
                return true;
              listed.add(i);
              return false;
            }),
        )
      )
        throw Error("返回的色簇与稿件不匹配，已保留原稿。");
      if (reviewOnly) {
        const combined = new Map(reviewIssues.map((x) => [x.cellIndex, x]));
        for (const issue of out.reviewIssues ?? [])
          combined.set(issue.cellIndex, issue);
        setAnnotations({
          scan: cachedScan,
          repair: latestRepair,
          issues: [...combined.values()],
        });
        setReviewIndex(0);
        setLivePipelineSteps([]);
        setScanNotice(
          `本次新增 ${combined.size - reviewIssues.length} 处，当前 ${combined.size} 处未决，未修改稿件。`,
        );
        return;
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
      await acceptCandidate(outcome, "ai_pipeline", repairScope, false, {
        constraints: out.keepSeparate?.length
          ? [
              {
                groups: evidence.groups.map((g) => g.cells),
                pairs: out.keepSeparate,
              },
            ]
          : undefined,
        reviewIssues: out.reviewIssues,
        lowConfidenceCells: out.lowConfidenceCells,
        writable: local ? suspectCells : undefined,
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
    if (!result || !latestRepair || !activeClusters || !currentPipeline) return;
    if (latestRepair.scope !== repairScope) {
      setRepairError("修图范围已切换，请先恢复原授权范围。");
      return;
    }
    const pid = paletteCodes.indexOf(nextCode.trim().toUpperCase());
    if (pid < 0 || !effectiveRepairAllowed?.includes(pid)) {
      setRepairError("目标色号不在当前允许池内");
      return;
    }
    const clusters = activeClusters;
    const target = clusters.find((c) => c.clusterId === clusterId);
    if (!target || target.paletteId === pid) return;
    const scope = latestRepair.scope;
    const writable = new Set(currentPipeline.writable);
    if (
      target.cellIndices.some(
        (i) =>
          !Number.isInteger(i) ||
          commitGrid?.[i] !== target.paletteId ||
          allProtectedAnchors.some((a) => a.cellIndex === i) ||
          allProtectedEmptyCells.includes(i) ||
          (scope === "local_guarded" &&
            (!writable.has(i) || !suspectInfo?.mask[i])),
      )
    ) {
      setRepairError("簇成员或授权范围已变化，请重新核对。");
      return;
    }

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
      scope,
      false,
      {
        writable: currentPipeline.writable,
        clusters: nextClusters,
        lowConfidenceCells: currentPipeline.lowConfidenceCells?.filter(
          (i) => curGrid[i] === commitGrid?.[i],
        ),
        summary: `已将色簇 #${clusterId}（${target.cellCount} 颗）一键换为 ${paletteCodes[pid]}`,
        warning: currentPipeline.warning,
        steps: currentPipeline.steps?.filter((step) => step.id !== "review"),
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
      setRepairError("当前没有待检查的可疑格，已保留当前豆稿。");
      return;
    }
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        `将向 ${svc.name}（${svc.visionModel}）发送带行列标尺的实拍图与当前豆稿进行 AI 补丁精修，最多 1 次视觉调用，可能产生费用。确认调用？`,
      )
    ) {
      return;
    }

    const baseGrid = commitGrid ?? baseGridWithManual ?? result.grid;
    if (!effectiveRepairAllowed?.length) {
      setRepairError("没有可用色号，未调用 AI");
      return;
    }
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
      if (rawPatches.length > 512) throw Error("补丁列表过长，已保留原稿。");
      const authorized = new Set(sampledSuspectIndices);
      const outcome = applyGridPatches(
        rawPatches.filter(
          (p) =>
            repairScope !== "local_guarded" ||
            authorized.has((p.row - 1) * cols + p.col - 1),
        ),
        {
          cols,
          rows,
          grid: baseGrid,
          allowedPaletteIds: effectiveRepairAllowed,
          suspectMask: activeMask,
          repairScope,
          manualEmptyCells: allProtectedEmptyCells,
          manualAnchors: allProtectedAnchors,
        },
      );
      if (outcome.fellBack) {
        setRepairError(
          outcome.reason ?? "AI 未发现需修改的可疑格，已保留当前豆稿",
        );
      } else {
        await acceptCandidate(outcome, "ai_patch", repairScope);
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
    if (!effectiveRepairAllowed?.length) {
      setRepairError("没有可用色号，未调用 AI");
      return;
    }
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
      if (failure || images.length !== 2)
        throw Error(failure || "修图未完整返回，已保留原稿");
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
        await acceptCandidate(outcome, "ai", repairScope);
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
    if (!effectiveRepairAllowed?.length) {
      setRepairError("没有可用色号，已保留原稿");
      return;
    }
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
        acceptCandidate(outcome, "import", "full_redraw");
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
      currentAnnotations?.issues.length ||
      advisoryRegions.length ||
      visionAnalysis ||
      future.length ||
      repaired ||
      past.length ||
      colorDraft ||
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

  const hasUnsavedRef = useRef(false);
  hasUnsavedRef.current = hasUnsavedStep3Edits;

  useLayoutEffect(() => {
    if (!registerLeaveGuard) return;
    registerLeaveGuard(() => {
      if (!hasUnsavedRef.current) return false;
      setConfirmCloseOpen(true);
      return true;
    });
    return () => registerLeaveGuard(null);
  }, [registerLeaveGuard]);

  useLayoutEffect(() => {
    if (hasUnsavedStep3Edits) ensureBackFloor?.();
  }, [hasUnsavedStep3Edits, ensureBackFloor]);

  useEffect(() => {
    if (!hasUnsavedStep3Edits) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const guard = (e: HashChangeEvent) => {
      if (registerLeaveGuard) return;
      e.stopImmediatePropagation();
      window.history.replaceState(null, "", e.oldURL);
      setConfirmCloseOpen(true);
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("hashchange", guard, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("hashchange", guard, true);
    };
  }, [hasUnsavedStep3Edits, registerLeaveGuard]);
  function requestClose() {
    if (hasUnsavedStep3Edits) {
      setConfirmCloseOpen(!confirmCloseOpen);
      return;
    }
    hasUnsavedRef.current = false;
    registerLeaveGuard?.(null);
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
    if (compareStage === "before" && !colorDraft) {
      setCompareStage("after");
      setSaveAfter(saveOptions ?? {});
      return;
    }
    if (conflicts.size) {
      setRepairError("请先处理占格冲突。");
      return;
    }
    if (colorDraft) {
      setRepairError("请先返回当前稿并确认或取消换色预览，再保存作品。");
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
        currentDraft: true,
        scope: "full_redraw",
        colorCount: check.colorCount,
      });
      return;
    }
    hasUnsavedRef.current = false;
    registerLeaveGuard?.(null);
    invalidate();
    const frame = saveFrame(grid);
    create(grid, cols, rows, warpedUrl || undefined, specChoice, {
      ...frame,
      initialGrid:
        firstScan.current?.w === cols && firstScan.current.h === rows
          ? firstScan.current.grid
          : initialGrid.current,
      scanOriginal: firstScan.current,
      history: past
        .slice()
        .reverse()
        .flatMap((s) =>
          s.cols === cols && s.rows === rows && s.frame ? [s.frame] : [],
        )
        .slice(0, 10),
      ...saveOptions,
      occluded: frame.scanOcclusion,
    });
  }
  function localFrame(scan: ScanSnapshot) {
    const { result: r, cols: w, rows: h } = scan;
    const inferred = new Set(r.inpaintedWatermarkCells);
    return {
      w,
      h,
      grid: r.grid.slice(),
      scanLimit: maxColors ?? null,
      time: Date.now(),
      scanAppearance: r.appearance,
      catalogVersion:
        catalogMode === "221" && !r.grid.some((id) => id >= CORE_PALETTE_COUNT)
          ? CATALOG_MARD_221
          : catalogMode === "249" &&
              !r.grid.some((id) => isSpecialOpticalPaletteId(id))
            ? CATALOG_MARD_249
            : CATALOG_MARD_291,
      scanOcclusion: !!inferred.size,
      scanFlags: [...new Set([...r.lowConfidenceCells, ...inferred])].map(
        (i) => ({
          i,
          id: r.grid[i],
          source: inferred.has(i)
            ? ("inferred" as const)
            : ("uncertain" as const),
        }),
      ),
    };
  }
  function saveFrame(grid: number[]): Frame {
    const scanLocks: Frame["scanLocks"] = [
      ...allProtectedEmptyCells.map((i) => ({
        i,
        id: -1,
        kind: manualCellOverrides.has(i)
          ? ("empty" as const)
          : ("background" as const),
      })),
      ...allProtectedAnchors.map(({ cellIndex: i, paletteId: id }) => ({
        i,
        id,
        kind: manualCellOverrides.has(i)
          ? ("paint" as const)
          : ("anchor" as const),
      })),
    ];
    if (!result) return { grid, time: Date.now() };
    const flags = new Map<
      number,
      "ai-occluded" | "ai-review" | "inferred" | "uncertain"
    >();
    for (const i of pendingCells) flags.set(i, "uncertain");
    for (const i of result.inpaintedWatermarkCells)
      if (!manualCellOverrides.has(i) && grid[i] === result.grid[i])
        flags.set(i, "inferred");
    for (const issue of reviewIssues)
      flags.set(
        issue.cellIndex,
        issue.kind === "occluded" ? "ai-occluded" : "ai-review",
      );
    const inferred = new Set([
      ...result.inpaintedWatermarkCells,
      ...(currentPipeline?.inferred ?? []),
    ]);
    const issueKind = new Map(reviewIssues.map((x) => [x.cellIndex, x.kind]));
    for (const i of currentPipeline?.inferred ?? [])
      if (!issueKind.has(i) && !manualCellOverrides.has(i))
        flags.set(i, "inferred");
    return {
      grid,
      time: Date.now(),
      scanLimit: maxColors ?? null,
      scanLocks,
      catalogVersion:
        catalogMode === "221" && !grid.some((id) => id >= CORE_PALETTE_COUNT)
          ? CATALOG_MARD_221
          : catalogMode === "249" &&
              !grid.some((id) => isSpecialOpticalPaletteId(id))
            ? CATALOG_MARD_249
            : CATALOG_MARD_291,

      scanAppearance: appearance,
      scanFlags: [...flags].map(([i, source]) => ({
        i,
        source,
        kind: issueKind.get(i),
        id: grid[i],
        inferred:
          inferred.has(i) &&
          (grid[i] === result.grid[i] ||
            !!currentPipeline?.inferred?.includes(i)) &&
          !manualCellOverrides.has(i),
      })),
      scanOcclusion:
        mergedWatermarkRegions.length > 0 ||
        !!inferred.size ||
        reviewIssues.some((i) => i.kind === "occluded"),
    };
  }

  function handleCellPick(i: number) {
    invalidate();
    if (pickMode === "erase_cell") {
      checkpoint();
      setEmptySeeds((prev) => prev.filter((idx) => idx !== i));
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
      checkpoint();
      setAnchors((prev) => prev.filter((a) => a.cellIndex !== i));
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
          manualEmptyCells: [...manualEraseCells, i],
          manualAnchors: manualPaintAnchors.filter((a) => a.cellIndex !== i),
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
          includeExtended: catalogMode !== "221",
          allowedIds: catalogMode === "249" ? catalogAllowed : undefined,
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

  const appearance = useMemo(() => {
    const a = result?.appearance;
    if (!a || !result || !commitCells || commitCells.length !== a.groups.length)
      return undefined;
    return {
      ...a,
      groups: a.groups.map((g, i) =>
        commitCells[i] === result.grid[i] ? g : -1,
      ),
    };
  }, [commitCells, result]);
  const displayFills = useMemo(
    () =>
      appearance &&
      stageCells?.map((id, i) =>
        id >= 0 && id === commitCells?.[i]
          ? (appearance.swatches[appearance.groups[i]] ?? "")
          : "",
      ),
    [appearance, stageCells, commitCells],
  );
  const prevSizeButton =
    prevPhotoSize && (prevPhotoSize.w !== cols || prevPhotoSize.h !== rows) ? (
      <button type="button" onClick={restorePrevPhotoSize}>
        沿用上张尺寸 {prevPhotoSize.w}×{prevPhotoSize.h}
      </button>
    ) : null;

  const advisoryCells = useMemo(
    () =>
      advisoryRegions.length
        ? (commitCells?.flatMap((_, i) =>
            cellTouchesNormalizedRegions(
              i % cols,
              Math.floor(i / cols),
              cols,
              rows,
              advisoryRegions,
            )
              ? [i]
              : [],
          ) ?? [])
        : [],
    [advisoryRegions, commitCells, cols, rows],
  );
  function previewAdvisory() {
    if (!cachedScan || !commitCells || !inspectWatermarkRegions) return;
    try {
      const preview = solveScan(cachedScan, {
        ...scanOptions(
          visionAnalysis,
          [...mergedWatermarkRegions, ...advisoryRegions],
          activePoolIds,
        ),
        emptySeedCells: emptySeeds,
        anchors,
        watermarkInpaint: true,
      });
      const grid = commitCells.slice();
      const allowed = new Set(advisoryCells);
      for (const i of preview.result.inpaintedWatermarkCells) {
        if (
          allowed.has(i) &&
          grid[i] >= 0 &&
          preview.result.grid[i] >= 0 &&
          !allProtectedAnchors.some((a) => a.cellIndex === i) &&
          !allProtectedEmptyCells.includes(i)
        )
          grid[i] = preview.result.grid[i];
      }
      setInpaintPreview(grid);
    } catch {
      setRepairError("无法生成续纹预览，已保留原稿。");
    }
  }
  function applyInpaint(grid: number[], base: number[]) {
    const changedCells = diffGridCells(base, grid);
    const score = craftScore(grid, cols, rows);
    invalidate();
    void acceptCandidate(
      {
        grid,
        image: "",
        changedCells,
        scoreBefore: craftScore(base, cols, rows).total,
        scoreAfter: score.total,
        colors: score.colors,
        beads: score.beads,
        candidates: 1,
        fellBack: false,
      },
      "local",
      "full_redraw",
      false,
      { inferred: changedCells, summary: "已按预览应用框内续纹推断。" },
    );
  }
  const gridNode = stageCells && (
    <ScanReviewGrid
      advisoryCells={advisoryCells}
      previewCells={stageCells}
      fills={photoFill ? displayFills : undefined}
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
    : (currentPipeline?.steps ?? []);
  const runningPipelineStep =
    livePipelineSteps.find((s) => s.status === "running") ??
    livePipelineSteps[livePipelineSteps.length - 1];
  const effectivePipelineTotal = 4 + Number(reviewFinal);
  const effectivePipelineIdx = runningPipelineStep
    ? runningPipelineStep.index > 2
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
                  {reviewIssues.length > 0 &&
                    `还有 ${reviewIssues.length} 处未决批注。`}
                  {!!advisoryRegions.length && "只读建议框不会写入作品。"}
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
                      hasUnsavedRef.current = false;
                      registerLeaveGuard?.(null);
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
                    <p className="scan-hint">
                      保存规格 {specChoice} · 按行列建议{" "}
                      {specForSize(cols, rows)}，请按实物豆径确认。
                    </p>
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
                        格，确认后更新备料。
                      </p>
                    )}
                    <div className="scan-chips">
                      {appearance && (
                        <label>
                          <input
                            type="checkbox"
                            checked={photoFill}
                            onChange={(e) => setPhotoFill(e.target.checked)}
                          />{" "}
                          模拟照片填色 · 色号估配
                        </label>
                      )}
                      {past.length > 0 && (
                        <button
                          type="button"
                          onClick={() => restoreRevision(true)}
                        >
                          撤销本次调整
                        </button>
                      )}
                      {future.length > 0 && (
                        <button
                          type="button"
                          onClick={() => restoreRevision(false)}
                        >
                          重做调整
                        </button>
                      )}
                    </div>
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
                                : repairKind === "import"
                                  ? "外部导入后"
                                  : "AI 修图后"
                        }　结构整齐度 ${repaired.scoreBefore} → ${repaired.scoreAfter}（改 ${totalChangedCells.length} 格 · 现 ${colorsUsed} 色）`}
                    </p>
                    <p className="scan-hint">
                      {cachedScan?.evidence
                        ? "豆孔定位 · 局部纠偏 · 三圈取色"
                        : "透视校正 · 网格取色"}
                      {visionAnalysis ? " · AI 辅助" : " · 本机还原"}
                    </p>

                    {conflicts.size > 0 && (
                      <p role="alert">
                        {conflicts.size}{" "}
                        处占格变化，已暂停冲突改色。请撤销调整或撤回对应修图。
                      </p>
                    )}
                    {scanNotice && (
                      <p role="alert" className="scan-error">
                        {scanNotice}
                      </p>
                    )}
                    {compareStage === "after" &&
                      commitCells &&
                      (currentAnnotations || currentPipeline?.reviewIssues) && (
                        <ScanPhotoReview
                          issues={reviewIssues}
                          index={reviewIndex}
                          onIndex={setReviewIndex}
                          photo={warpedUrl}
                          fills={photoFill ? displayFills : undefined}
                          grid={commitCells}
                          cols={cols}
                          rows={rows}
                        />
                      )}
                    {!!advisoryRegions.length && (
                      <div>
                        遮挡建议 {advisoryRegions.length} 框 ·
                        蓝框只作标记，未改稿。
                        <button
                          disabled={
                            !inspectWatermarkRegions ||
                            !!colorDraft ||
                            pipelining ||
                            analyzing ||
                            patching ||
                            busy ||
                            compareStage === "before"
                          }
                          onClick={previewAdvisory}
                        >
                          预览框内续纹
                        </button>
                        <button
                          onClick={() => {
                            invalidate();
                            checkpoint();
                            setAdvisoryRegions([]);
                          }}
                        >
                          移除建议框
                        </button>
                      </div>
                    )}
                    {result?.materialAudit && (
                      <details>
                        <summary>
                          实采分色依据 · {result.materialAudit.groups.length}{" "}
                          个细簇
                        </summary>
                        <p>
                          仅本次识别。按可信采样与邻接边界分配材料，色号为估配。停点{" "}
                          {result.materialAudit.stopCost.toFixed(2)}。
                        </p>
                        <div style={{ maxHeight: 210, overflow: "auto" }}>
                          {result.materialAudit.groups.map((g) => (
                            <div key={g.fine}>
                              簇 {g.fine} · 可信 {g.trusted}/{g.count} · 最近{" "}
                              {paletteCodes[g.nearest]} → {paletteCodes[g.id]} ·
                              ΔE00 {g.distance.toFixed(1)} · 相邻分界{" "}
                              {g.edges.join("、") || "无"}
                            </div>
                          ))}
                          {Object.entries(result.materialAudit.reasons).map(
                            ([i, reasons]) => (
                              <div key={i}>
                                第 {Math.floor(Number(i) / cols) + 1} 行第{" "}
                                {(Number(i) % cols) + 1} 列 ·{" "}
                                {reasons.join("、")}
                              </div>
                            ),
                          )}
                        </div>
                      </details>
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
                    <p className="scan-hint">
                      按 {specChoice} 保存。行列建议 {specForSize(cols, rows)}
                      ，请按实物核对豆径。
                    </p>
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
                              const nextAllowed = new Set(
                                paletteIdsForCatalog(nextMode),
                              );
                              if (
                                !nextAllowed.has(
                                  paletteCodes.indexOf(anchorColor),
                                )
                              ) {
                                setAnchorColor("H1");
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
                                { summary: summaryText, merge: true },
                              );
                            }}
                            canUndoGroupEdit={past.length > 0}
                            onUndoGroupEdit={() => restoreRevision(true)}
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
                          countsByColor={previewCounts}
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
                            !!cachedScan?.evidence ||
                            mergedWatermarkRegions.length > 0
                          }
                          watermarkRepair={watermarkRepair}
                          onToggleWatermarkRepair={(next) => {
                            retune();
                            setWatermarkRepair(next);
                          }}
                          inspectWatermarkRegions={inspectWatermarkRegions}
                          onToggleInspectWatermarkRegions={(next) => {
                            invalidate();
                            checkpoint();
                            setInspectWatermarkRegions(next);
                          }}
                          inpaintedCount={
                            result?.inpaintedWatermarkCells.filter(
                              (i) => commitGrid?.[i] === result.grid[i],
                            ).length ?? 0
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
                                    checkpoint();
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
                                  checkpoint();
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
                            const idx = pendingBgCalibration.cellIndex;
                            setAnchors((prev) =>
                              prev.filter((a) => a.cellIndex !== idx),
                            );
                            setManualCellOverrides((prev) => {
                              const next = new Map(prev);
                              next.delete(idx);
                              return next;
                            });
                            setBgCalibrationHistory((prev) => [
                              ...prev.filter((i) => i !== idx),
                              idx,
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
                            checkpoint();
                            setAnchors((prev) =>
                              prev.filter((a) => a.cellIndex !== idx),
                            );
                            setEmptySeeds((prev) =>
                              prev.filter((i) => i !== idx),
                            );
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
                          canUndoBgCalibration={emptySeeds.length > 0}
                          onUndoBgCalibration={() => {
                            retune();
                            const previous =
                              [...bgCalibrationHistory]
                                .reverse()
                                .find((i) => emptySeeds.includes(i)) ??
                              emptySeeds.at(-1);
                            setEmptySeeds((prev) =>
                              prev.filter((i) => i !== previous),
                            );
                            setBgCalibrationHistory((prev) =>
                              prev.filter(
                                (i) => i !== previous && emptySeeds.includes(i),
                              ),
                            );
                            setPendingBgCalibration(null);
                          }}
                          clearCalibration={() => {
                            invalidate();
                            if (
                              manualCellOverrides.size ||
                              emptySeeds.length > 0 ||
                              anchors.length > 0
                            ) {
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
                              includeExtended: catalogMode !== "221",
                              allowedIds:
                                catalogMode === "249"
                                  ? catalogAllowed
                                  : undefined,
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
                                    {Math.floor(
                                      refSampleState.cellIndex / cols,
                                    ) + 1}{" "}
                                    行 {(refSampleState.cellIndex % cols) + 1}{" "}
                                    列）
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
                                          refSampleState.cellIndex >=
                                            cols * rows
                                        ) {
                                          setRefSampleState(null);
                                          return;
                                        }
                                        checkpoint();
                                        setAnchors((prev) =>
                                          prev.filter(
                                            (a) =>
                                              a.cellIndex !==
                                              refSampleState.cellIndex,
                                          ),
                                        );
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
                          pipelineSummary={currentPipeline?.summary ?? ""}
                          pipelineWarning={currentPipeline?.warning ?? ""}
                          pipelineClusters={activeClusters ?? []}
                          onRecolorCluster={recolorCluster}
                          runPipeline={() => runPipeline()}
                          runReview={() => runPipeline(true)}
                          runAnalyze={() =>
                            cachedScan && analyzeDraft(cachedScan)
                          }
                          runPatch={runPatch}
                          invalidate={invalidate}
                          runLocalRepair={runLocalRepair}
                          runRepair={runRepair}
                          undoLastRepair={undoLastRepair}
                          retune={() => {
                            retune();
                            setRepairHistory([]);
                            setScanNotice("已撤销修补，保留本机识别和锁格。");
                          }}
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
                                      if (
                                        new Set(
                                          projected.filter((id) => id >= 0),
                                        ).size > activeLimit ||
                                        repaired?.changedCells.some(
                                          (i) =>
                                            projected[i] !== base[i] &&
                                            pendingLimitCandidate.outcome.grid[
                                              i
                                            ] === base[i],
                                        )
                                      ) {
                                        setRepairError(
                                          "限色与已确认改色或锁格冲突，请放开上限或撤销调整。",
                                        );
                                        return;
                                      }
                                      acceptCandidate(
                                        {
                                          ...pendingLimitCandidate.outcome,
                                          grid: projected,
                                        },
                                        pendingLimitCandidate.kind,
                                        pendingLimitCandidate.scope,
                                        "project",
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
                                      if (cand.currentDraft) {
                                        retune();
                                        setLimitColors(false);
                                        setMaxColorsCap(null);
                                        return;
                                      }
                                      acceptCandidate(
                                        cand.outcome,
                                        cand.kind,
                                        cand.scope,
                                        "release",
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
                          》，也可另存副本保留原稿。覆盖后首撤仅本次画布有效，离开后可在历史中恢复格网。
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
      {inpaintPreview && commitCells && (
        <Popup title="框内续纹预览" close={() => setInpaintPreview(null)}>
          <p>只改框内已有豆，保留锁格。下列推断将按标准色回退显示。</p>
          <Preview w={cols} g={inpaintPreview} />
          {diffGridCells(commitCells, inpaintPreview).map((i) => (
            <div key={i}>
              第 {Math.floor(i / cols) + 1} 行第 {(i % cols) + 1} 列 ·{" "}
              {paletteCodes[commitCells[i]]} → {paletteCodes[inpaintPreview[i]]}
            </div>
          ))}
          {!diffGridCells(commitCells, inpaintPreview).length ? (
            <p>没有足够证据支持改色。</p>
          ) : (
            <button onClick={() => applyInpaint(inpaintPreview, commitCells)}>
              确认应用续纹
            </button>
          )}
          <button onClick={() => setInpaintPreview(null)}>
            取消并保留原稿
          </button>
        </Popup>
      )}
      {proposal && (
        <OccupancyReview proposal={proposal} finish={finishChoices} />
      )}
      {saveAfter && commitGrid && (
        <Popup title="核对将保存的修后稿" close={() => setSaveAfter(null)}>
          <Preview w={cols} g={commitGrid} />
          <p>
            已切回修后稿，共 {commitGrid.filter((id) => id >= 0).length}{" "}
            颗，修改 {totalChangedCells.length} 格。
            {willOverwriteRetake && !saveAfter.saveAsNew
              ? "将覆盖原作品。"
              : ""}
          </p>
          <button onClick={() => setSaveAfter(null)}>返回核对</button>
          <button
            onClick={() => {
              setSaveAfter(null);
              commitCreate(saveAfter);
            }}
          >
            确认保存修后稿
          </button>
        </Popup>
      )}
      {configOpen && canConfigureAI && <AI close={closeConfig} />}
    </>
  );
}
