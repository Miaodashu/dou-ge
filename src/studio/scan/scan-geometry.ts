import {
  alignLatticePhase,
  assertBoardSize,
  computeHomography,
  extractBoardFeatures,
  isConvexClockwiseQuad,
  resolveBoardGrid,
  shouldAcceptLatticeCalibration,
  warpBoardImage,
  type BoardScanOptions,
  type BoardScanResult,
  type CellFeature,
  type HoleScan,
  type QuadCorners,
} from "../../algorithm/board-scan";
import { sampledAppearance } from "../../algorithm/scan-finish";
import { cellTouchesNormalizedRegions } from "../../algorithm/board-scan-shared";
import {
  calibrationCropPixels,
  isZeroCalibration,
  type OrthoCalibration,
} from "../OrthoGridCalibrator";
import { pixelsToDataUrl } from "../image-io";

export type ScanPixels = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
};
export type Region = readonly [number, number, number, number];

const CELL_PX = 24;

// Bilinear resample of a sub-rectangle [x0, x0+rw] x [y0, y0+rh] from a
// rectified buffer into an outW x outH RGBA buffer. Used to turn the locked
// lattice sub-rect into the canonical (cols * CELL_PX) x (rows * CELL_PX)
// image, so the Step 3 overlay and the canvas reference layer align 1:1 with
// the recovered grid even when the lattice had a sub-cell phase offset.
export function resampleRectRgba(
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

export function scanGeometry({
  pixels,
  corners,
  targetCols,
  targetRows,
  cal,
  getOrthoBase,
  options,
}: {
  pixels: ScanPixels | null;
  corners: QuadCorners | null;
  targetCols: number;
  targetRows: number;
  cal: OrthoCalibration;
  getOrthoBase: () => ScanPixels | null;
  options: BoardScanOptions;
}) {
  const {
    scanKind: kind,
    subjectBox,
    watermarkRegions: activeRegions = [],
    watermarkInpaint: watermarkRepair,
  } = options;
  assertBoardSize(targetCols, targetRows);
  if (!pixels || !corners) throw new Error("请先上传照片");
  if (!isConvexClockwiseQuad(corners)) {
    throw new Error(
      "四角顺序不对或四边形自交，请按左上、右上、右下、左下重放。",
    );
  }
  const extractOpts =
    watermarkRepair && activeRegions.length
      ? { watermarkRegions: activeRegions }
      : undefined;

  let render: ScanPixels;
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
    render = {
      rgba: warped.rgba,
      width: warped.width,
      height: warped.height,
    };
    if (kind === "ironed_piece") {
      const ignoreRegions = activeRegions.length ? activeRegions : undefined;
      const locked = alignLatticePhase(
        warped.rgba,
        warped.width,
        warped.height,
        {
          expectedCols: targetCols,
          expectedRows: targetRows,
          scanKind: kind,
          subjectBox,
          ignoreRegions,
        },
      );
      if (
        locked.cols === targetCols &&
        locked.rows === targetRows &&
        shouldAcceptLatticeCalibration(
          warped.rgba,
          warped.width,
          warped.height,
          targetCols,
          targetRows,
          locked,
          { subjectBox, ignoreRegions },
        )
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

  return {
    ...render,
    features,
    cols: targetCols,
    rows: targetRows,
    warpedUrl: pixelsToDataUrl(render),
  };
}
type Geometry = ReturnType<typeof scanGeometry> & {
  evidence?: HoleScan["evidence"];
  holeCorners?: QuadCorners;
};

function applyHoleEvidence(
  features: CellFeature[],
  cols: number,
  rows: number,
  evidence: HoleScan["evidence"],
  regions?: readonly Region[],
) {
  features.forEach((feature, i) => {
    const { occupied, weak, wallLab, wallRgb } = evidence[i];
    feature.holeEvidence = { occupied, weak };
    feature.wallRgb = wallRgb;
    feature.ringSpread = evidence[i].spread;
    if (
      !cellTouchesNormalizedRegions(
        i % cols,
        Math.floor(i / cols),
        cols,
        rows,
        regions,
      )
    ) {
      feature.wallLab = wallLab;
    }
  });
}

// The raw 72-point ring samples survive re-tuning. Only cells under a marked
// overlay use the more aggressive highlight rejection in extractBoardFeatures.
export function holeGeometry(scan: HoleScan): Geometry {
  const { rgba, width, height, cols, rows, evidence } = scan;
  const features = extractBoardFeatures(rgba, cols, rows, CELL_PX);
  applyHoleEvidence(features, cols, rows, evidence);
  return {
    rgba,
    width,
    height,
    cols,
    rows,
    features,
    evidence,
    holeCorners: scan.corners,
    warpedUrl: pixelsToDataUrl(scan),
  };
}

export type ScanSnapshot = Geometry & {
  featureKey: string;
  calibrationKey?: string;
  optionsKey: string;
  result: BoardScanResult;
};

function watermarkFeatureKey(
  regions: readonly Region[],
  repairOn: boolean,
): string {
  if (!repairOn || !regions.length) return "none";
  return JSON.stringify(regions);
}

function calibrationCacheKey(options: BoardScanOptions): string {
  return JSON.stringify({
    scanKind: options.scanKind ?? "pegboard_wip",
    backgroundType: options.backgroundType,
    emptySensitivity: options.emptySensitivity ?? 50,
    emptySeedCells: options.emptySeedCells,
    anchors: options.anchors,
    shadingCompensation: options.shadingCompensation ?? true,
    levelsNormalization: options.levelsNormalization !== false,
    autoWhiteBalance: options.autoWhiteBalance,
    lightingCast: options.lightingCast,
    subjectBox: options.subjectBox,
    watermarkRegions: options.watermarkRegions,
    watermarkInpaint: options.watermarkInpaint !== false,
    preserveMaskOccupancy: !!options.preserveMaskOccupancy,
    clusterConvergence: options.clusterConvergence !== false,
    targetFineClusters: options.targetFineClusters,
    estimatedColorCount: options.estimatedColorCount,
  });
}

// The rectified image, extracted features and solution belong to one scan.
// Only compare tuning inputs within that snapshot, never across geometries.
export function solveScan(
  scan: Geometry | ScanSnapshot,
  options: BoardScanOptions,
): ScanSnapshot {
  const { cols, rows, rgba, width, height } = scan;
  const { watermarkRegions, watermarkInpaint } = options;
  const optionsKey = JSON.stringify({
    ...options,
    cachedFineClusterData: undefined,
  });
  if ("optionsKey" in scan && scan.optionsKey === optionsKey) return scan;

  const featureKey = watermarkFeatureKey(
    watermarkRegions ?? [],
    !!watermarkInpaint,
  );
  const calibrationKey = calibrationCacheKey(options);
  let features = scan.features;
  let featureChanged = false;
  if (
    ("featureKey" in scan ? scan.featureKey : "none") !== featureKey &&
    ("featureKey" in scan || scan.evidence)
  ) {
    featureChanged = true;
    features = extractBoardFeatures(
      rgba,
      cols,
      rows,
      CELL_PX,
      undefined,
      width,
      height,
      watermarkInpaint && watermarkRegions?.length
        ? { watermarkRegions }
        : undefined,
    );
    if (scan.evidence) {
      applyHoleEvidence(
        features,
        cols,
        rows,
        scan.evidence,
        watermarkInpaint ? watermarkRegions : undefined,
      );
    }
  }
  const reusableClusters =
    !featureChanged &&
    "calibrationKey" in scan &&
    scan.calibrationKey === calibrationKey
      ? scan.result.fineClusterData
      : undefined;
  const result = resolveBoardGrid(features, cols, rows, {
    ...options,
    cachedFineClusterData: reusableClusters,
  });
  if (!result.appearance && result.corrected) {
    const excluded = new Set([
      ...result.inpaintedWatermarkCells,
      ...(options.anchors ?? []).map((a) => a.cellIndex),
    ]);
    result.appearance = sampledAppearance(
      result.grid,
      result.corrected,
      excluded,
    );
  }
  return {
    ...scan,
    features,
    featureKey,
    calibrationKey,
    optionsKey,
    result,
  };
}
