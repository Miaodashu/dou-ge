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
  shouldAcceptLatticeCalibration,
  warpBoardImage,
  isConvexClockwiseQuad,
  type AnchorCalibration,
  type BoardScanBackgroundType,
  type BoardScanKind,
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
  callPipelineAI,
  canConfigureAI,
  currentAIService,
  onAIServiceChange,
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

type RepairKind = "ai_pipeline" | "ai" | "ai_patch" | "local";

type PipelineMeta = {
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
    options?: { saveAsNew?: boolean },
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
      let nextValid = sizeValid;
      if (hadPreviousPhoto) {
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
      setBgCalibrationHistory([]);
      setPendingBgCalibration(null);
      setAnchors([]);
      setManualCellOverrides(new Map());
      setSpotlightId(null);
      if (!opts.keepManualRegions) {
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
        const targetCols = useLocked ? lattice.cols : cols;
        const targetRows = useLocked ? lattice.rows : rows;
        setSizeTouched(true);
        const nextCal =
          useLocked &&
          snapCalibration &&
          isZeroCalibration(calibration) &&
          acceptResidual
            ? latticeToCalibration(lattice, probeW, probeH)
            : calibration;
        if (nextCal !== calibration) setCalibration(nextCal);
        if (step === 3) {
          if (
            targetCols !== cols ||
            targetRows !== rows ||
            nextCal !== calibration
          ) {
            applyScan(targetCols, targetRows, visionAnalysis, true, {
              cal: nextCal,
              keepManualRegions: true,
            });
          }
        } else {
          setCols(targetCols);
          setRows(targetRows);
        }
      } else {
        setError(
          "自动数行列未找到清晰周期，请直接输入或拖动网格微调，或连接 AI 后点击「AI 智能识别」。",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "自动数行列失败");
    } finally {
      setBusy(false);
    }
  }

  async function runAnalyze() {
    if (
      !pixels ||
      !aligned ||
      analyzing ||
      busy ||
      patching ||
      pipelining ||
      externalBusy
    )
      return;
    const svc = currentAIService();
    if (!svc.connected) {
      setRepairError(
        "尚未连接 AI 服务。请点击上方「配置 AI 服务」，或直接使用本机离线识别。",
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

  const suspectInfo = useMemo(() => {
    if (!result) return null;
    const currentGrid = commitGrid ?? result.grid;
    return buildSuspectMask({
      grid: currentGrid,
      w: cols,
      h: rows,
      lowConfidenceCells: repaired ? [] : result.lowConfidenceCells,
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
  const stageGrid =
    repaired && compareStage === "before"
      ? (baseGridWithManual ?? repaired.grid)
      : commitGrid;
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

  const lowConf = repaired ? 0 : (result?.lowConfidenceCells.length ?? 0);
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
    const effectiveScope: RepairScope =
      nextKind === "ai_pipeline" ? "full_redraw" : appliedScope;
    const guardedGrid = enforceProtectedCells(outcome.grid, {
      baseGrid: currentBase,
      cols,
      rows,
      suspectMask: suspectInfo?.mask,
      repairScope: effectiveScope,
      manualEmptyCells: allProtectedEmptyCells,
      manualAnchors: allProtectedAnchors,
    });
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
    setRepairHistory((prev) => [
      ...prev.slice(-9),
      {
        outcome: normalizedOutcome,
        kind: nextKind,
        scope: effectiveScope,
        pipeline: pipelineMeta,
      },
    ]);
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
    const pinnedEpoch = svc.epoch;
    if (
      !confirm(
        `将向 ${svc.name}（${svc.visionModel}）发起 AI 深度还原流水线（场景去杂 → 同屏比色卡合簇定色 → 微距精修），可能产生费用。确认调用？`,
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
          warpedImage: sendPngUrl,
          baseGrid,
          emptySensitivity: sensitivity,
          shadingCompensation: shading,
          allowedPaletteIds: effectiveRepairAllowed,
          manualEmptyCells: allProtectedEmptyCells,
          manualAnchors: allProtectedAnchors,
          manualInpaintRegions: mergedWatermarkRegions,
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
      acceptCandidate(outcome, "ai_pipeline", "full_redraw", false, {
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
        changedCells: diffGridCells(
          baseGridWithManual ?? result.grid,
          curGrid,
        ),
      },
      "ai_pipeline",
      "full_redraw",
      false,
      {
        clusters: nextClusters,
        summary: `已将色簇 #${clusterId}（${target.cellCount} 颗）一键换为 ${paletteCodes[pid]}`,
        warning: latestRepair.pipeline.warning,
        steps: latestRepair.pipeline.steps,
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

      const rawPatches = Array.isArray((out as { patches?: unknown }).patches)
        ? (out as { patches: GridPatchItem[] }).patches
        : [];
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
        lowConfidence: repaired ? 0 : result.lowConfidenceCells.length,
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
      ? totalChangedCells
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
    if (!specLocked) setSpecChoice(prevPhotoSize.spec);
    commitGridSize(prevPhotoSize.w, prevPhotoSize.h);
  }

  function commitCreate(saveOptions?: { saveAsNew?: boolean }) {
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
    create(grid, cols, rows, warpedUrl || undefined, specChoice, saveOptions);
  }

  function handleCellPick(i: number) {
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
    prevPhotoSize &&
    (prevPhotoSize.w !== cols || prevPhotoSize.h !== rows) ? (
      <button type="button" onClick={restorePrevPhotoSize}>
        沿用上张尺寸 {prevPhotoSize.w}×{prevPhotoSize.h}
      </button>
    ) : null;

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
  const effectivePipelineTotal = visionOnlySession ? 4 : 5;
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
                <button
                  type="button"
                  className="line5"
                  onClick={openConfig}
                >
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
                        <ScanKindPicker
                          kind={kind}
                          changeKind={changeKind}
                          compact
                        />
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
                        extraActions={prevSizeButton}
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
                            高亮改动格（{totalChangedCells.length} 格）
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
                            if (emptySeeds.length > 0 || anchors.length > 0) {
                              retune();
                            }
                            setEmptySeeds([]);
                            setBgCalibrationHistory([]);
                            setPendingBgCalibration(null);
                            setAnchors([]);
                            setManualCellOverrides(new Map());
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
                          pipelining={pipelining}
                          busy={busy}
                          canCancel={!!activeTask.current}
                          hasWarp={!!warpedUrl}
                          repaired={repaired}
                          repairKind={repairKind}
                          repairDepth={repairHistory.length}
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
                          pipelineSummary={latestRepair?.pipeline?.summary ?? ""}
                          pipelineWarning={latestRepair?.pipeline?.warning ?? ""}
                          pipelineClusters={
                            latestRepair?.pipeline?.clusters ?? []
                          }
                          onRecolorCluster={recolorCluster}
                          runPipeline={runPipeline}
                          runAnalyze={runAnalyze}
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
                        {pendingLimitCandidate && (
                          <div
                            className="scan-inline-confirm"
                            role="region"
                            aria-label="限色超限处理"
                          >
                            <span>
                              新增颜色超出 12 色上限（候选共{" "}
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
                                  const projected = projectGridToPaletteBudget(
                                    pendingLimitCandidate.outcome.grid,
                                    base,
                                    12,
                                    {
                                      cols,
                                      rows,
                                      suspectMask: suspectInfo?.mask,
                                      repairScope: pendingLimitCandidate.scope,
                                      manualEmptyCells: allProtectedEmptyCells,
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
                                映射到当前 12 色并应用
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const cand = pendingLimitCandidate;
                                  setLimitColors(false);
                                  acceptCandidate(
                                    cand.outcome,
                                    cand.kind,
                                    cand.scope,
                                    true,
                                    cand.pipeline,
                                  );
                                }}
                              >
                                放开 12 色上限并应用
                              </button>
                              <button
                                type="button"
                                onClick={() => setPendingLimitCandidate(null)}
                              >
                                保留当前稿
                              </button>
                            </div>
                          </div>
                        )}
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
