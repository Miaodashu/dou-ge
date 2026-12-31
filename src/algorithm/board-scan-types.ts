export type CellFeature = {
  holeEvidence?: { occupied: boolean; weak: boolean };
  ringSpread?: number;
  wallRgb?: [number, number, number];
  wallLab: [number, number, number];
  holeL: number;
  rimGrad: number;
  wallVar: number;
  centerOffset: [number, number];
};

export type AnchorCalibration = { cellIndex: number; paletteId: number };

export type BoardScanKind = "pegboard_wip" | "ironed_piece";

export type BoardScanBackgroundType =
  | "pegboard"
  | "grid_mat"
  | "plain"
  | "unknown";

export type DominantColorPrior = {
  hex?: string;
  mardCode?: string;
  weight?: number;
};

export type BoardScanOptions = {
  emptySensitivity?: number;
  emptySeedCells?: number[];
  anchors?: AnchorCalibration[];
  shadingCompensation?: boolean;
  maxColors?: number;
  allowedPaletteIds?: number[];
  preselectedPaletteIds?: readonly number[];
  estimatedColorCount?: number;
  watermarkInpaint?: boolean;
  /** In interactive recovery the user alone confirms changes to occupancy. */
  preserveMaskOccupancy?: boolean;
  spatialCoherence?: boolean;
  levelsNormalization?: boolean;
  clusterConvergence?: boolean;
  targetFineClusters?: number;
  cachedFineClusterData?: ReturnType<
    typeof import("./board-scan-wall-colors").clusterWalls
  > | null;
  scanKind?: BoardScanKind;
  backgroundType?: BoardScanBackgroundType;
  // Watermark boxes in normalised [xmin, ymin, xmax, ymax] (0..1) coordinates.
  watermarkRegions?: readonly (readonly [number, number, number, number])[];
  // Intrinsic colours reported by the VLM, used to estimate a gentle white
  // balance and to nudge near-tied palette matches.
  dominantColors?: readonly DominantColorPrior[];
  autoWhiteBalance?: boolean;
  // Optional VLM subject box / lighting cast diagnosis, normalised to 0..1.
  subjectBox?: readonly [number, number, number, number];
  lightingCast?: {
    kind?: string;
    aOffset?: number;
    bOffset?: number;
    note?: string;
  } | null;
};

export type ExtractFeaturesOptions = {
  watermarkRegions?: readonly (readonly [number, number, number, number])[];
};

export type VlmLatticeReconcileInput = {
  vlmCols: number;
  vlmRows: number;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  scanKind?: BoardScanKind;
  subjectBox?: readonly [number, number, number, number];
  ignoreRegions?: readonly (readonly [number, number, number, number])[];
};

export type VlmLatticeReconcileResult = {
  cols: number;
  rows: number;
  subdivFactor: number | null;
  lattice: AlignedLattice;
};

// A lattice recovered from an already-rectified buffer by `alignLatticePhase`.
// Coordinates are in that buffer's pixels; cell (i, j) has its centre at
// (phaseX + (i + 0.5) * pitchX, phaseY + (j + 0.5) * pitchY).
export type AlignedLattice = {
  cols: number;
  rows: number;
  pitchX: number;
  pitchY: number;
  phaseX: number;
  phaseY: number;
  confidence: number;
};

export type PhaseAlignmentOptions = {
  expectedCols?: number;
  expectedRows?: number;
  minCols?: number;
  maxCols?: number;
  scanKind?: BoardScanKind;
  subjectBox?: readonly [number, number, number, number];
  ignoreRegions?: readonly (readonly [number, number, number, number])[];
};

export type LatticeResidualStats = {
  valid: boolean;
  meanVar: number;
  meanSeam: number;
  pitchAniso: number;
  oobCells: number;
  cost: number;
  fgCount: number;
};

export type BoardScanResult = {
  materialAudit?: import("./scan-finish").MaterialAudit;
  appearance?: import("./scan-finish").ScanAppearance;
  /** Session only. Calibrated Oklab per cell before palette quantisation. */
  corrected?: [number, number, number][];
  /** Session only. Detail-preserving fine clusters (1..K) with Top-3 MARD candidates. */
  fineClusters?: import("./board-scan-wall-colors").FineClusterInfo[];
  /** Session only. Reusable cluster assignment across palette/count switches. */
  fineClusterData?: ReturnType<
    typeof import("./board-scan-wall-colors").clusterWalls
  > | null;
  grid: number[];
  occupied: Uint8Array;
  lowConfidenceCells: number[];
  inpaintedWatermarkCells: number[];
  watermarkSuspects?:number[];
  estimatedBoardLab: [number, number, number];
};
