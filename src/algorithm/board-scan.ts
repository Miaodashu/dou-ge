// Reverse-engineering a photographed bead board back into a bead grid.
//
// Everything here is pure array math: no DOM, no Canvas, no Image. That keeps
// the module usable from a Web Worker and testable in Node.
//
// Pipeline (see docs/board-scan-spec.md):
//   1. isConvexClockwiseQuad / computeHomography / warpBoardImage
//      -> perspective-correct, axis-aligned RGBA buffer
//   2. extractBoardFeatures
//      -> per-cell rim-free colour, hole luminance, rim gradient
//   3. resolveBoardGrid
//      -> occupancy split, 2D shading flattening, anchor white balance,
//         nearest palette lookup

export {
  computeHomography,
  isConvexClockwiseQuad,
  warpBoardImage,
  type HomographyMatrix,
  type Point2D,
  type QuadCorners,
  type WarpResult,
} from "./homography";
export type * from "./board-scan-types";
export { extractBoardFeatures } from "./board-scan-features";
export {
  alignLatticePhase,
  evaluateLatticeResidual,
  shouldAcceptLatticeCalibration,
  reconcileVlmAndLatticeDims,
} from "./board-scan-lattice";
export { validBoardSize, assertBoardSize } from "./board-scan-shared";
export {
  parsePaletteCodePool,
  buildPreselectedPalette,
} from "./board-scan-palette";
export {
  type LatticeOptions,
  type BoardLattice,
  detectBoardLattice,
} from "./board-scan-offline";
export { resolveBoardGrid } from "./board-scan-resolve";
export {
  detectBeadHoles,
  WALL_SAMPLE_RING_FACTORS,
  type HoleAxisRecovery,
  type HoleScan,
} from "./board-scan-holes";
export {
  clusterWalls,
  defaultFineClusterTarget,
  summarizeFineClusters,
  type FineClusterCandidate,
  type FineClusterInfo,
} from "./board-scan-wall-colors";
