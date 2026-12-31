import {
  clusterWalls,
  summarizeFineClusters,
  type FineClusterInfo,
} from "./board-scan-wall-colors";
import { CORE_PALETTE_COUNT, paletteOklab, solidPaletteIds } from "./color";
import type {
  CellFeature,
  BoardScanKind,
  BoardScanOptions,
  BoardScanResult,
} from "./board-scan-types";
import { correctLocalCast, finishMeasured } from "./scan-finish";
import { assertBoardSize } from "./board-scan-shared";
import {
  labDist,
  priorPaletteIds,
  solve3,
  estimateBoardRef,
  buildGainField,
  nearestPalette,
  normalizeDynamicLevels,
  estimateNeutralWhiteBalance,
} from "./board-scan-lighting";
import {
  classifyWatermarkOccupancy,
  smoothPaletteGrid,
  inpaintForegroundWatermarks,
} from "./board-scan-watermark";

const EMPTY_CELL = -1;

// How far a cell's centre must sit in the *peg* direction before its signed
// contrast is allowed to override colour evidence. Bare pegs on the real boards
// measure well past this (about -0.02), and beads land on the other side.
const PEG_SIGN_MARGIN = 0.004;

// A cell whose rim gradient stays under this carries no moulded bead's outer
// ring, so it is a bare peg (or flat board). Measured on both synthetic
// fixtures and the real photos: every real bead exceeds 0.03 while every bare
// peg sits under 0.005, so there is an order of magnitude of headroom. Used only
// to select which cells vote on the peg sign -- the classification threshold
// itself is sensitivity-dependent and lives further down.
const RIM_FREE_MAX = 0.015;

type FineClusterData = NonNullable<BoardScanOptions["cachedFineClusterData"]>;
type CachedPhotometry = {
  features: readonly CellFeature[];
  w: number;
  h: number;
  calibSig: string;
  occupied: Uint8Array;
  wmMask: Uint8Array;
  anchors: NonNullable<BoardScanOptions["anchors"]>;
  corrected: [number, number, number][];
  boardRef: [number, number, number];
};
const photometryByCluster = new WeakMap<FineClusterData, CachedPhotometry>();

function photometrySig(options: BoardScanOptions): string {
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
  });
}

export function resolveBoardGrid(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions = {},
): BoardScanResult {
  assertBoardSize(w, h);
  const n = w * h;
  if (features.length !== n) throw Error("格子特征数量与宽高不一致");
  const calibSig = photometrySig(options);
  if (options.cachedFineClusterData?.centers.length) {
    const hit = photometryByCluster.get(options.cachedFineClusterData);
    if (
      hit &&
      hit.features === features &&
      hit.w === w &&
      hit.h === h &&
      hit.calibSig === calibSig &&
      features[0]?.holeEvidence &&
      features[0]?.wallRgb !== undefined &&
      options.clusterConvergence !== false
    ) {
      if (options.allowedPaletteIds?.length === 0)
        throw Error("当前没有可用色号");
      const stockAllowed =
        options.allowedPaletteIds && options.allowedPaletteIds.length
          ? options.allowedPaletteIds
          : undefined;
      const preselected =
        options.preselectedPaletteIds && options.preselectedPaletteIds.length
          ? options.preselectedPaletteIds
          : undefined;
      let effectiveAllowed: number[] | undefined = stockAllowed;
      if (preselected) {
        effectiveAllowed = [
          ...new Set(
            preselected.filter(
              (id) =>
                !!paletteOklab[id] &&
                (!stockAllowed || stockAllowed.includes(id)),
            ),
          ),
        ];
        if (!effectiveAllowed.length)
          throw Error("当前色卡、库存与指定色池没有交集");
      }
      const pool = (stockAllowed ?? paletteOklab.map((_, i) => i)).filter(
        (id) => !!paletteOklab[id] && (!preselected || preselected.includes(id)),
      );
      if (!pool.length) throw Error("当前色卡、库存与指定色池没有交集");
      const fineClusters = summarizeFineClusters({
        groupOfCell: options.cachedFineClusterData.groupOfCell,
        centers: options.cachedFineClusterData.centers,
        cols: w,
        rows: h,
        allowedPaletteIds: effectiveAllowed,
        topK: 3,
      });
      const finished = finishMeasured(
        options.cachedFineClusterData,
        hit.corrected,
        features,
        hit.occupied,
        hit.wmMask,
        w,
        pool,
        hit.anchors,
        options.maxColors,
        options.watermarkInpaint !== false,
      );
      return {
        ...finished,
        occupied: hit.occupied,
        corrected: hit.corrected,
        fineClusters,
        fineClusterData: options.cachedFineClusterData,
        estimatedBoardLab: hit.boardRef,
      };
    }
  }
  const sensitivity = Math.min(
    100,
    Math.max(0, options.emptySensitivity ?? 50),
  );
  const kind: BoardScanKind = options.scanKind ?? "pegboard_wip";
  const rawBoardRef = estimateBoardRef(features, w, h, options.emptySeedCells, {
    scanKind: kind,
    watermarkRegions: options.watermarkRegions,
  });

  // Board reference, and a per-cell reference luminance that follows the
  // lighting instead of assuming it is uniform.
  //
  // `estimateBoardRef` returns one colour for the whole board, drawn from the
  // brightest, flattest decile. On a lamp-lit or vignetted shot that decile sits
  // at the bright end of the gradient, so the shadowed half of the same bare
  // board measures "different colour" purely for being dimmer, and the classifier
  // fills the shadowed rows with phantom beads. Measured on the perspective
  // fixture, all 244 false positives were in the lower rows while not one of the
  // 284 real beads was missed.
  //
  // A gain field fixes that, but only if it is fitted to *pegs*. Fitting it to
  // "cells that look like board" fails on a translucent board, where pale beads
  // look like board too: the field then tracks the beads' brightness, pegs end up
  // 0.098 away from the reference against a 0.0725 threshold, and the entire
  // background fills in (measured 4080 of 4134 cells occupied on the real photo).
  // Rim gradient is the one property that separates pegs from beads regardless of
  // colour, so the seed is rim-free cells; the colour test is kept only as a
  // second filter to exclude dark motifs whose side walls also read as rim-free.
  // ---------------------------------------------------------------------
  const shading = options.shadingCompensation ?? true;
  const rawLuma = new Float64Array(n);
  for (let i = 0; i < n; i++) rawLuma[i] = features[i].wallLab[0];

  // Fit a smooth *tilt plane* to the bare cells instead of a block-averaged field.
  //
  // The gain field is built from block averages, so on a board whose motif covers
  // most of the frame it tracks the motif: the reference dips to bead brightness
  // right where the beads are, those beads then measure "same as board", and the
  // classifier drops them. Measured on the 哪吒 photo, a block field cost roughly
  // 1500 of the 3377 true beads.
  //
  // A plane can only describe a gradient, not a picture, so it cannot be pulled
  // by content. That is exactly the model needed here: real lighting drift across
  // a hand-held board is a low-order, slowly varying surface. Least squares over
  // bare cells gives it, and because bare cells surround the motif on all sides
  // the fit is well conditioned even when the motif is large.
  let tilt: [number, number, number] | null = null;
  if (shading) {
    // Normalised coordinates, so the coefficients are in luminance units.
    let n0 = 0,
      sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      syy = 0,
      sl = 0,
      sxl = 0,
      syl = 0;
    for (let i = 0; i < n; i++) {
      const f = features[i];
      if (kind === "ironed_piece") {
        // There are no bare pegs inside a fused piece. Only the surrounding
        // table border anchors the lighting plane; fitting to the whole frame
        // would let a pale bead pull the reference onto the motif.
        const col = i % w;
        const row = Math.floor(i / w);
        if (col > 1 && col < w - 2 && row > 1 && row < h - 2) continue;
        if (options.backgroundType === "grid_mat") {
          // Printed mat lines give every border cell a rim gradient, so colour
          // (chroma + a generous luminance envelope for shading) is the only
          // valid filter here.
          const chromaDist = Math.hypot(
            f.wallLab[1] - rawBoardRef[1],
            f.wallLab[2] - rawBoardRef[2],
          );
          if (chromaDist >= 0.06) continue;
          if (f.wallLab[0] < rawBoardRef[0] - 0.32) continue;
        } else {
          if (f.rimGrad > RIM_FREE_MAX) continue;
          if (labDist(f.wallLab, rawBoardRef) >= 0.16) continue;
        }
      } else {
        // Bare cells only: rim-free (no moulded ring) and board-coloured (not a
        // dark motif whose side wall also reads as rim-free).
        if (f.rimGrad > RIM_FREE_MAX) continue;
        if (labDist(f.wallLab, rawBoardRef) >= 0.16) continue;
      }
      const x = (i % w) / Math.max(1, w - 1) - 0.5;
      const y = Math.floor(i / w) / Math.max(1, h - 1) - 0.5;
      n0++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
      syy += y * y;
      sl += f.wallLab[0];
      sxl += x * f.wallLab[0];
      syl += y * f.wallLab[0];
    }
    // Need enough samples, and enough spread, for the 3x3 system to be stable.
    if (n0 >= 24 && sxx > 1 && syy > 1) {
      const A: number[][] = [
        [n0, sx, sy],
        [sx, sxx, sxy],
        [sy, sxy, syy],
      ];
      const rhs = [sl, sxl, syl];
      const sol = solve3(A, rhs);
      if (sol) tilt = [sol[0], sol[1], sol[2]];
    }
  }

  // Per-cell reference luminance: what bare board is worth *here*, from the plane.
  const localBoardL = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!tilt) {
      localBoardL[i] = rawBoardRef[0];
      continue;
    }
    const x = (i % w) / Math.max(1, w - 1) - 0.5;
    const y = Math.floor(i / w) / Math.max(1, h - 1) - 0.5;
    localBoardL[i] = tilt[0] + tilt[1] * x + tilt[2] * y;
  }
  const boardRef: [number, number, number] = [
    rawBoardRef[0],
    rawBoardRef[1],
    rawBoardRef[2],
  ];
  // Distance from this cell to what bare board is worth here. Luminance is
  // compared against the local plane; chroma against the global reference, since
  // shading is essentially a luminance effect.
  const cellDist = (i: number) => {
    const f = features[i];
    const dl = f.wallLab[0] - localBoardL[i];
    const da = f.wallLab[1] - boardRef[1];
    const db = f.wallLab[2] - boardRef[2];
    return Math.sqrt(dl * dl + da * da + db * db);
  };
  const normLuma = rawLuma;

  // Which way does "bare peg" point in luminance?
  //
  // A white/translucent pegboard has white posts, so a bare cell is brighter at
  // the centre than at its wall, giving a *negative* wall-minus-hole. A dark
  // pegboard is the mirror image. Hard-coding either direction gets one board
  // family exactly wrong -- the original code assumed a dark post and silently
  // discarded most beads on a white board, which is what these photos are.
  //
  // Decide from the data. The discriminating property of a bare peg is not
  // "there are many of them" -- on a nearly finished board the beads outnumber
  // the pegs, and counting raw cells then elects the beads' own dark centre
  // holes as the peg sign and inverts the entire board. The property that does
  // hold regardless of fill level is that a bare peg has *no closed rim* while
  // every moulded bead does. So vote only over rim-free cells: whatever their
  // centre contrast does, that is the bare-peg sign on this board.
  let brightPegVotes = 0,
    darkPegVotes = 0;
  for (let i = 0; i < n; i++) {
    const f = features[i];
    if (f.rimGrad > RIM_FREE_MAX) continue;
    const drop = f.wallLab[0] - f.holeL;
    if (!Number.isFinite(drop)) continue;
    if (drop < -0.012) brightPegVotes++;
    else if (drop > 0.012) darkPegVotes++;
  }
  // Ties fall back to the classic dark-post reading.
  const pegCentreIsBright = brightPegVotes > darkPegVotes;

  // Sensitivity 0 is strict (only strong colour evidence counts), 100 is loose.
  const colorThreshold = 0.035 + (sensitivity / 100) * 0.075;
  const rimThreshold = 0.035 - (sensitivity / 100) * 0.015;

  const occupied = new Uint8Array(n);
  if (kind === "ironed_piece") {
    // A fused piece has no bare pegs; anything meaningfully different from the
    // table is a bead. White beads are the hazard here, so trust the rim ring
    // even when the colour is close to the table.
    for (let i = 0; i < n; i++) {
      const f = features[i];
      const dist = cellDist(i);
      const hasRim = f.rimGrad > rimThreshold;
      const holeDrop = f.wallLab[0] - f.holeL;
      const hasHole =
        Number.isFinite(holeDrop) && holeDrop > 0.065 && f.wallVar < 0.015;
      occupied[i] = dist > colorThreshold || hasRim || hasHole ? 1 : 0;
    }
    // A cutting mat's printed grid lines give every background cell a strong
    // rim gradient, so the raw classifier fills the entire mat with phantom
    // beads. Flood-fill from the four borders through cells that sit close to
    // the background colour: printed lines are thin and their cell mean is
    // still background, while a white bead inside a closed silhouette is
    // unreachable from the border and survives.
    if (options.backgroundType === "grid_mat") {
      const reached = new Uint8Array(n);
      const queue: number[] = [];
      // A printed mat line gives a cell a rim gradient but its trimmed mean is
      // still the mat colour and it has no centre-hole shadow. A real bead --
      // including an unclosed white H1 on the outer edge -- blocks the flood
      // either through a clear colour step or through the hole + closed rim
      // signature. Inside the piece, the closed silhouette makes white beads
      // unreachable from the border anyway, so this only protects white beads
      // sitting on an open outer edge.
      // A real bead leaves a hole/rim signature or a clear colour step. A step
      // shadow on the mat only darkens it and leaves its hue untouched, so a
      // cell that got darker without changing chroma or showing a true bead's
      // hole+rim must stay passable. Without this, the seam of a 28% step
      // shadow produced a ~-0.085 luminance residual and leaked ~3.6% phantom
      // beads along the boundary.
      const hasBeadSignature = (idx: number): boolean => {
        const f = features[idx];
        const holeDrop = f.wallLab[0] - f.holeL;
        return (
          f.wallVar < 0.02 &&
          Number.isFinite(holeDrop) &&
          holeDrop > 0.04 &&
          f.rimGrad > 0.032
        );
      };
      const isShadowedMat = (idx: number): boolean => {
        if (hasBeadSignature(idx)) return false;
        const f = features[idx];
        const dl = f.wallLab[0] - localBoardL[idx];
        const chromaDist = Math.hypot(
          f.wallLab[1] - boardRef[1],
          f.wallLab[2] - boardRef[2],
        );
        // A first-order plane tilts downward into a step shadow, so an unshaded
        // mat cell just above the seam can sit slightly *brighter* than the
        // fitted plane (dl > 0.035) while still matching the raw mat colour.
        // Accept it as mat unless it shows a true bead's hole+rim signature.
        const nearRawL = Math.abs(f.wallLab[0] - rawBoardRef[0]) <= 0.045;
        return chromaDist < 0.032 && ((dl <= 0.035 && dl >= -0.22) || nearRawL);
      };
      const solidBead = (idx: number): boolean => {
        if (isShadowedMat(idx)) return false;
        if (hasBeadSignature(idx)) return true;
        return cellDist(idx) > colorThreshold * 1.15;
      };
      const passable = (idx: number) =>
        isShadowedMat(idx) ||
        (cellDist(idx) <= colorThreshold * 1.35 && !solidBead(idx));
      const seed = (idx: number) => {
        if (reached[idx] || !passable(idx)) return;
        reached[idx] = 1;
        queue.push(idx);
      };
      for (let x = 0; x < w; x++) {
        seed(x);
        seed((h - 1) * w + x);
      }
      for (let y = 0; y < h; y++) {
        seed(y * w);
        seed(y * w + w - 1);
      }
      for (let head = 0; head < queue.length; head++) {
        const idx = queue[head];
        const x = idx % w;
        const y = Math.floor(idx / w);
        if (x > 0) seed(idx - 1);
        if (x < w - 1) seed(idx + 1);
        if (y > 0) seed(idx - w);
        if (y < h - 1) seed(idx + w);
      }
      for (let i = 0; i < n; i++) if (reached[i]) occupied[i] = 0;
    } else {
      // Plain / hand-held / tabletop ironed piece: suppress border-connected
      // bead-free smooth background regions (palm skin, shadowed wall, wood
      // tabletop) whose flat intra-cell texture and low step gradient clearly
      // distinguish them from the moulded outer bead silhouette.
      const reached = new Uint8Array(n);
      const queue: number[] = [];
      const isFlatSurfaceCell = (idx: number): boolean => {
        const f = features[idx];
        // Never treat deep dark outline beads (far darker than the border background plane) as flat background.
        if (f.wallLab[0] < Math.min(0.42, localBoardL[idx] - 0.28)) {
          return false;
        }
        const holeDrop = Math.abs(f.wallLab[0] - f.holeL);
        return (
          f.rimGrad < 0.0095 &&
          f.wallVar < 0.0009 &&
          Number.isFinite(holeDrop) &&
          holeDrop < 0.024
        );
      };
      const borderIndices: number[] = [];
      for (let x = 0; x < w; x++) {
        borderIndices.push(x);
        if (h > 1) borderIndices.push((h - 1) * w + x);
      }
      for (let y = 1; y < h - 1; y++) {
        borderIndices.push(y * w);
        if (w > 1) borderIndices.push(y * w + w - 1);
      }
      const minSupport = Math.max(3, Math.floor(borderIndices.length * 0.02));
      for (const idx of borderIndices) {
        if (reached[idx]) continue;
        if (!occupied[idx]) {
          reached[idx] = 1;
          queue.push(idx);
          continue;
        }
        if (!isFlatSurfaceCell(idx)) continue;
        const lab = features[idx].wallLab;
        if (Math.hypot(lab[1], lab[2]) >= 0.11) continue;
        let support = 0;
        for (const jdx of borderIndices) {
          if (labDist(lab, features[jdx].wallLab) < 0.065) support++;
        }
        if (support >= minSupport) {
          reached[idx] = 1;
          queue.push(idx);
        }
      }
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        const cx = cur % w;
        const cy = Math.floor(cur / w);
        const curLab = features[cur].wallLab;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const nb = ny * w + nx;
          if (reached[nb]) continue;
          if (!occupied[nb]) {
            reached[nb] = 1;
            queue.push(nb);
            continue;
          }
          if (!isFlatSurfaceCell(nb)) continue;
          const nbLab = features[nb].wallLab;
          const stepDist = labDist(curLab, nbLab);
          const chromaStep = Math.hypot(
            curLab[1] - nbLab[1],
            curLab[2] - nbLab[2],
          );
          if (stepDist < 0.058 && chromaStep < 0.035) {
            reached[nb] = 1;
            queue.push(nb);
          }
        }
      }
      for (let i = 0; i < n; i++) if (reached[i]) occupied[i] = 0;
    }
  } else {
    // The sign that means "bare peg" on this board, as a multiplier. If pegs are
    // bright, a bead's centre is darker than its wall, so a bead's signed drop
    // is positive; on a dark-post board it is negative.
    const beadSign = pegCentreIsBright ? 1 : -1;
    for (let i = 0; i < n; i++) {
      const f = features[i];
      const dist = cellDist(i);
      // Centre contrast is a ratio of the cell's own wall to its own hole, so
      // both sides must be in the same units. `normLuma` holds raw luminance
      // here, so the hole is raw too -- mixing a gain-corrected hole with a raw
      // wall silently inverts the sign on every lit cell and the veto stops
      // working (measured: 22 bare pegs on an evenly lit board escaped it).
      const signedDrop = (normLuma[i] - f.holeL) * beadSign;
      // Rim presence is judged at the *fixed* physical threshold here, not at the
      // sensitivity-adjusted one. The rim is what actually proves a bead exists:
      // every moulded bead has an outer ring, a bare post has none. At
      // sensitivity 50 `rimThreshold` is 0.0275, but real bare pegs measure under
      // 0.005 while real beads measure over 0.03 -- so anything between the two,
      // which is mostly warp blur on a peg, gets called a bead and the background
      // fills in. Measured on the 哪吒 photo: 2934 of 4058 occupied cells were
      // rim-free, i.e. phantom beads. The strict threshold is the right one for
      // deciding whether a rim exists at all; sensitivity still governs how much
      // colour deviation counts.
      const hasRim = f.rimGrad > RIM_FREE_MAX;
      // A strong centre contrast in the *peg* direction with no closed rim is
      // evidence of a bare peg -- but it is not decisive on its own, and the
      // colour gate is what keeps it from destroying the scan.
      //
      // On a *translucent* board (the real 哪吒 photo is a yellow one) a white
      // peg shows through a bead's own hole, so a real bead's centre is bright
      // too and its signed drop points the same way as a bare peg's. Measured on
      // that photo: of 1150 clearly moulded cells, 559 have the peg-facing
      // centre sign. Vetoing on the sign alone threw away those 559 beads and
      // collapsed the reconstruction from 2298 occupied cells to 1178.
      //
      // So the sign only votes when the cell *also* looks like the board. A real
      // bead on a translucent board looks like the board too, which is why the
      // rim still has to be absent -- but between the two conditions the veto
      // now applies only where colour evidence is weak, and colour carries the
      // rest.
      const pegged = signedDrop < -PEG_SIGN_MARGIN && !hasRim;
      if (pegged && dist < colorThreshold * 1.5) {
        occupied[i] = 0;
        continue;
      }
      // Otherwise colour distance carries the decision. Measured on a real
      // translucent board this separates the populations completely: 1376/1376
      // of the unambiguous bead cells are caught and none of the 2199
      // unambiguous bare cells are.
      // A closed rim plus a centre that differs from the wall is positively a
      // bead and needs no colour support. That pairing is what identifies a
      // white bead on a white board: colour is identical, but a moulded bead
      // still has its own rim and a hole, and a bare post has neither. The rim
      // gradient on a real white bead measures ~0.15 against a 0.03 threshold,
      // so this is a strong signal, not a tie-breaker.
      const contrastive = signedDrop > PEG_SIGN_MARGIN * 0.5 && hasRim;
      // Colour alone is not enough on a board whose own colour changes across
      // the frame: the residual lighting error is several times the gap between
      // neighbouring palette entries, so "different from board" is satisfied by
      // pegs as well as beads. Measured on the 哪吒 photo at sensitivity 50, a
      // pure colour test called 1012 rim-free cells beads at the strict end of
      // the sweep and 1432 at the loose end -- pure phantom, and the only thing
      // they had in common was the absence of a rim.
      //
      // So a cell must show some rim to be a bead once colour evidence is weak.
      // "Weak" means within the band where bare pegs are known to sit: they
      // measure ~0.10 from the reference under a real gradient, while a genuine
      // coloured bead is far past that.
      occupied[i] = dist > colorThreshold || contrastive ? 1 : 0;
    }
  }
  // In a verified round-hole lattice use the original wall/contour evidence.
  // Extreme sensitivity settings let the ordinary classifier break weak ties.
  if (kind === "pegboard_wip") {
    for (let i = 0; i < n; i++) {
      const hint = features[i].holeEvidence;
      if (!hint) continue;
      if (hint.weak && sensitivity < 35 && occupied[i]) continue;
      if (hint.weak && sensitivity > 65 && !occupied[i]) continue;
      occupied[i] = Number(hint.occupied);
    }
  }
  // Explicit empty seeds always win so the user can correct a false positive.
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
  }
  // Watermark / glare boxes: split exterior background badges (clear to empty)
  // from interior foreground watermarks (keep occupied for de-blended colour
  // recovery and neighborhood BFS inpainting so plates/motifs get zero holes).
  const wmMask =
    options.watermarkInpaint !== false && options.watermarkRegions?.length
      ? classifyWatermarkOccupancy(
          features[0]?.holeEvidence||options.preserveMaskOccupancy ? occupied.slice():occupied,
          w,
          h,
          options.watermarkRegions,
        )
      : new Uint8Array(n);
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
  }

  // P3-01: Explicit colour calibration anchors mark their cell as occupied
  // immediately (unless overridden by an explicit emptySeed), so Step 3 colour
  // anchors take visual effect on missed/pale beads even before running repair.
  const emptySeedSet = new Set(options.emptySeedCells ?? []);
  const anchors = (options.anchors ?? []).filter(
    (a) =>
      a &&
      a.cellIndex >= 0 &&
      a.cellIndex < n &&
      !!paletteOklab[a.paletteId] &&
      !emptySeedSet.has(a.cellIndex),
  );
  for (const a of anchors) {
    occupied[a.cellIndex] = 1;
  }

  // Luminance buffer used for shading and for anchor fitting. Already
  // light-normalised above, so the gain estimate below is a second, finer pass
  // that only has to mop up residual model error.
  const luminance = normLuma;

  const flat = new Float64Array(n);
  const chromaScale = new Float64Array(n).fill(1);
  if (shading) {
    const emptyHint = new Uint8Array(n);
    for (let i = 0; i < n; i++) emptyHint[i] = occupied[i] ? 1 : 0;
    const field = buildGainField(luminance, emptyHint, w, h, 7, tilt);
    const emptyFieldVals: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!occupied[i]) emptyFieldVals.push(field[i]);
    }
    let refField = 1;
    if (emptyFieldVals.length > 0) {
      emptyFieldVals.sort((a, b) => a - b);
      // Reference the unshadowed upper quartile/decile of the bare board rather
      // than the shadow-depressed average, so shaded motifs recover daylight L.
      refField =
        emptyFieldVals[
          Math.min(
            emptyFieldVals.length - 1,
            Math.floor(emptyFieldVals.length * 0.88),
          )
        ];
    }
    for (let i = 0; i < n; i++) {
      const g = field[i] > 1e-6 ? refField / field[i] : 1;
      const clampedG = Math.min(2.5, Math.max(0.4, g));
      flat[i] = Math.min(1, Math.max(0, luminance[i] * clampedG));
      if (luminance[i] > 0.25) {
        chromaScale[i] = Math.min(1.35, Math.max(0.85, clampedG));
      }
    }
  } else {
    flat.set(luminance);
  }

  // Dynamic black-point & white-point levels normalization (piecewise linear).
  const { leveledL, darkChromaBoost } =
    anchors.length < 2 && options.levelsNormalization !== false
      ? normalizeDynamicLevels(flat, occupied, features, chromaScale)
      : {
          leveledL: new Float64Array(flat),
          darkChromaBoost: new Float64Array(n).fill(1),
        };

  // Anchor calibration: solve a linear L gain and a chroma offset from cells
  // the user identified by hand (for example one white and one black bead).
  let lGain = 1,
    lOffset = 0;
  let aOffset = 0,
    bOffset = 0;
  if (anchors.length === 1) {
    const idx0 = anchors[0].cellIndex;
    const f = features[idx0];
    const target = paletteOklab[anchors[0].paletteId];
    // A single anchor cannot separate true tint from lamp cast, so treat the
    // measured chroma as the cast and remove it. Warm indoor light adds a
    // positive b shift that pulls A5 toward A20 and F5 toward F4; subtracting
    // the anchor's own offset sends every cell back toward its true hue.
    lOffset = target[0] - leveledL[idx0];
    aOffset = target[1] - f.wallLab[1] * chromaScale[idx0];
    bOffset = target[2] - f.wallLab[2] * chromaScale[idx0];
  } else if (anchors.length >= 2) {
    let sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      m = 0;
    for (const anchor of anchors) {
      const measured = leveledL[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId][0];
      sx += measured;
      sy += target;
      sxx += measured * measured;
      sxy += measured * target;
      m++;
    }
    const denom = m * sxx - sx * sx;
    lOffset = (sy - sx) / m;
    if (denom > m * m * 0.0004) {
      lGain = (m * sxy - sx * sy) / denom;
      lGain = Math.min(2, Math.max(0.5, lGain));
      lOffset = (sy - lGain * sx) / m;
    }
    let da = 0,
      db = 0;
    for (const anchor of anchors) {
      const f = features[anchor.cellIndex];
      const scale = chromaScale[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId];
      da += target[1] - f.wallLab[1] * scale;
      db += target[2] - f.wallLab[2] * scale;
    }
    aOffset = da / m;
    bOffset = db / m;
  } else {
    const wb = estimateNeutralWhiteBalance(
      flat,
      leveledL,
      occupied,
      features,
      chromaScale,
      options,
    );
    lOffset = wb.lOffset;
    aOffset = wb.aOffset;
    bOffset = wb.bOffset;
  }

  const corrected: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = features[i];
    corrected[i] = [
      Math.min(1, Math.max(0, leveledL[i] * lGain + lOffset)),
      (f.wallLab[1] * chromaScale[i] + aOffset) * darkChromaBoost[i],
      (f.wallLab[2] * chromaScale[i] + bOffset) * darkChromaBoost[i],
    ];
  }

  const stockAllowed =
    options.allowedPaletteIds && options.allowedPaletteIds.length
      ? options.allowedPaletteIds
      : undefined;
  const preselected =
    options.preselectedPaletteIds && options.preselectedPaletteIds.length
      ? options.preselectedPaletteIds
      : undefined;
  let effectiveAllowed: number[] | undefined = stockAllowed;
  if (preselected) {
    effectiveAllowed = [
      ...new Set(
        preselected.filter(
          (id) =>
            !!paletteOklab[id] && (!stockAllowed || stockAllowed.includes(id)),
        ),
      ),
    ];
    if (!effectiveAllowed.length)
      throw Error("当前色卡、库存与指定色池没有交集");
  }
  if (options.allowedPaletteIds?.length === 0) throw Error("当前没有可用色号");

  const shadowChromaPriority = shading;
  const preferred = priorPaletteIds(options.dominantColors, effectiveAllowed);
  const useFineClusters =
    Boolean(features[0]?.holeEvidence) && options.clusterConvergence !== false;
  const measured = useFineClusters && features[0]?.wallRgb !== undefined;
  if (measured && shading && !anchors.length)
    correctLocalCast(corrected, features, occupied, wmMask, w, h);
  const fineClusterOut = useFineClusters
    ? (options.cachedFineClusterData ??
      clusterWalls(
        corrected,
        occupied,
        wmMask,
        options.targetFineClusters,
        w,
        h,
      ))
    : null;
  const clustered = fineClusterOut
    ? fineClusterOut.clustered.slice()
    : corrected;
  let fineClusters: FineClusterInfo[] | undefined;
  if (fineClusterOut && fineClusterOut.centers.length > 0) {
    fineClusters = summarizeFineClusters({
      groupOfCell: fineClusterOut.groupOfCell,
      centers: fineClusterOut.centers,
      cols: w,
      rows: h,
      allowedPaletteIds: effectiveAllowed,
      topK: 3,
    });
  }

  if (measured && fineClusterOut?.centers.length) {
    photometryByCluster.set(fineClusterOut, {
      features,
      w,
      h,
      calibSig,
      occupied,
      wmMask,
      anchors,
      corrected,
      boardRef,
    });
    const pool = (stockAllowed ?? paletteOklab.map((_, i) => i)).filter(
      (id) => !!paletteOklab[id] && (!preselected || preselected.includes(id)),
    );
    if (!pool.length) throw Error("当前色卡、库存与指定色池没有交集");
    const finished = finishMeasured(
      fineClusterOut,
      corrected,
      features,
      occupied,
      wmMask,
      w,
      pool,
      anchors,
      options.maxColors,
      options.watermarkInpaint !== false,
    );
    return {
      ...finished,
      occupied,
      corrected,
      fineClusters,
      fineClusterData: fineClusterOut,
      estimatedBoardLab: boardRef,
    };
  }

  // Protect measured detail before the cluster assigns an entire region one
  // code. A second lookup uses exactly the same stock, pool and prior rules.
  const detail = new Set<number>();
  if (clustered !== corrected) {
    const candidates = corrected.map((lab, i) =>
      occupied[i] && !wmMask[i]
        ? nearestPalette(lab, effectiveAllowed, [], preferred, shading, shading)
            .id
        : -1,
    );
    const centerIds = new Map<number[], number>();
    for (let i = 0; i < n; i++) {
      const id = candidates[i];
      if (id < 0 || features[i].wallVar > 0.018) continue;
      const lab = corrected[i],
        center = clustered[i];
      let assigned = centerIds.get(center);
      if (assigned === undefined) {
        assigned = nearestPalette(
          center,
          effectiveAllowed,
          [],
          preferred,
          shading,
          shading,
        ).id;
        centerIds.set(center, assigned);
      }
      if (assigned < 0) continue;
      const precise =
        !features[i].holeEvidence?.weak && features[i].wallVar < 0.006;
      const d = labDist(lab, paletteOklab[id]);
      const exact = precise && d < 0.012;
      let support = 0;
      const x = i % w,
        y = Math.floor(i / w);
      for (let r = Math.max(0, y - 1); r <= Math.min(h - 1, y + 1); r++)
        for (let c = Math.max(0, x - 1); c <= Math.min(w - 1, x + 1); c++) {
          const j = r * w + c;
          if (
            j !== i &&
            candidates[j] === id &&
            labDist(lab, corrected[j]) < 0.045
          )
            support++;
        }
      if (!exact && support < (precise ? 1 : 2)) continue;
      const loss = labDist(lab, paletteOklab[assigned]) - d;
      const shift = labDist(lab, center);
      if (assigned === id || exact || (shift > 0.014 && loss > 0.008)) {
        clustered[i] = lab;
        detail.add(i);
      }
    }
  }

  const cache: number[] = new Array(n);
  const grid: number[] = new Array(n).fill(EMPTY_CELL);
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const { id, distance } = nearestPalette(
      clustered[i],
      effectiveAllowed,
      cache,
      preferred,
      shadowChromaPriority,
      shading && !!features[i].holeEvidence,
    );
    grid[i] = id;
    distances[i] =
      clustered === corrected || id < 0
        ? distance
        : labDist(corrected[i], paletteOklab[id]);
  }

  const protectedAnchorCells = new Set(anchors.map((a) => a.cellIndex));
  for (const a of anchors) {
    grid[a.cellIndex] = a.paletteId;
    distances[a.cellIndex] = 0;
  }

  const inpaintedWatermarkCells =
    options.watermarkRegions?.length && options.watermarkInpaint !== false
      ? inpaintForegroundWatermarks(
          grid,
          occupied,
          corrected,
          features,
          distances,
          w,
          h,
          wmMask,
          protectedAnchorCells,
        )
      : [];

  const protectedDetails = new Set([...protectedAnchorCells, ...detail]);
  let totalOcc = 0;
  const rawCounts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (!occupied[i] || grid[i] < 0) continue;
    totalOcc++;
    rawCounts.set(grid[i], (rawCounts.get(grid[i]) ?? 0) + 1);
  }

  // Lightweight intrinsic cluster convergence: on non-hole scans collapse minor
  // lighting-fringe satellite codes; on verified hole scans keep fine celadon
  // layers intact by using a tight perceptual merge floor (0.032 vs 0.068).
  const isSparseStockFilter =
    Boolean(stockAllowed) &&
    stockAllowed!.length !== CORE_PALETTE_COUNT &&
    stockAllowed!.length !== solidPaletteIds.length &&
    stockAllowed!.length !== paletteOklab.length;
  if (
    options.clusterConvergence !== false &&
    !preselected &&
    !isSparseStockFilter &&
    !options.dominantColors?.length &&
    totalOcc >= 64 &&
    rawCounts.size > 16
  ) {
    const anchorIds = new Set(anchors.map((a) => a.paletteId));
    const sortedCodes = [...rawCounts.entries()].sort((a, b) => b[1] - a[1]);
    const fringeCap = useFineClusters
      ? Math.max(2, Math.round(totalOcc * 0.008))
      : Math.max(3, Math.round(totalOcc * 0.04));
    const mergeMaxDist = useFineClusters ? 0.032 : 0.068;
    const remap = new Map<number, number>();
    for (let idx = sortedCodes.length - 1; idx >= 0; idx--) {
      const [smallId, smallCnt] = sortedCodes[idx];
      if (anchorIds.has(smallId) || smallCnt > fringeCap) continue;
      let bestTarget = -1;
      let bestD = Infinity;
      for (let j = 0; j < idx; j++) {
        const [bigId, bigCnt] = sortedCodes[j];
        const rootBig = remap.get(bigId) ?? bigId;
        if (effectiveAllowed && !effectiveAllowed.includes(rootBig)) continue;
        if (bigCnt < smallCnt * 1.6) continue;
        const d = labDist(paletteOklab[smallId], paletteOklab[rootBig]);
        if (d <= mergeMaxDist && d < bestD) {
          bestD = d;
          bestTarget = rootBig;
        }
      }
      if (bestTarget >= 0) remap.set(smallId, bestTarget);
    }
    if (remap.size > 0) {
      for (let i = 0; i < n; i++) {
        if (protectedDetails.has(i) || grid[i] < 0) continue;
        const mapped = remap.get(grid[i]);
        if (
          mapped !== undefined &&
          labDist(corrected[i], paletteOklab[mapped]) <= 0.1
        ) {
          grid[i] = mapped;
        }
      }
    }
  }

  if (
    options.spatialCoherence === true ||
    (options.spatialCoherence !== false &&
      (Boolean(preselected) ||
        (!options.dominantColors?.length &&
          totalOcc >= 64 &&
          options.clusterConvergence !== false)))
  ) {
    smoothPaletteGrid(
      grid,
      occupied,
      corrected,
      features,
      w,
      h,
      protectedDetails,
    );
  }

  // Optional colour-count cap: fold the least-used non-anchor colours into
  // their nearest surviving neighbour.
  const maxColors = options.maxColors;
  if (maxColors && maxColors >= 2) {
    const counts = new Map<number, number>();
    const anchorIds = new Set(anchors.map((a) => a.paletteId));
    for (let i = 0; i < n; i++) {
      if (grid[i] < 0) continue;
      counts.set(grid[i], (counts.get(grid[i]) ?? 0) + 1);
    }
    if (counts.size > maxColors) {
      const ranked = [...counts.entries()].sort((a, b) => {
        const aAnchor = anchorIds.has(a[0]) ? 1 : 0;
        const bAnchor = anchorIds.has(b[0]) ? 1 : 0;
        if (aAnchor !== bAnchor) return bAnchor - aAnchor;
        return b[1] - a[1];
      });
      const keep = new Set<number>();
      for (const [id] of ranked) {
        if (keep.size >= maxColors) break;
        keep.add(id);
      }
      const remap = new Map<number, number>();
      for (const [id] of counts) {
        if (keep.has(id)) continue;
        let best = -1,
          bestDist = Infinity;
        for (const kid of keep) {
          if (effectiveAllowed && !effectiveAllowed.includes(kid)) continue;
          const d = labDist(paletteOklab[id], paletteOklab[kid]);
          if (d < bestDist) {
            bestDist = d;
            best = kid;
          }
        }
        if (best >= 0) remap.set(id, best);
      }
      for (let i = 0; i < n; i++) {
        if (protectedAnchorCells.has(i)) continue;
        const mapped = remap.get(grid[i]);
        if (mapped !== undefined) grid[i] = mapped;
      }
    }
  }

  for (const a of anchors) {
    occupied[a.cellIndex] = 1;
    grid[a.cellIndex] = a.paletteId;
    distances[a.cellIndex] = 0;
  }

  // Smoothing and legacy watermark repair can copy a nearby lock. Its
  // stock exception is positional, so reproject only affected non-locks.
  if (effectiveAllowed) {
    const valid = new Set(effectiveAllowed);
    for (let i = 0; i < n; i++) {
      if (grid[i] < 0 || protectedAnchorCells.has(i) || valid.has(grid[i]))
        continue;
      let best = Infinity;
      for (const id of valid) {
        const d = labDist(corrected[i], paletteOklab[id]);
        if (d < best) {
          best = d;
          grid[i] = id;
        }
      }
      distances[i] = best;
    }
  }
  // Flag cells whose winning palette entry was not clearly ahead.
  const lowConfidenceCells: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    if (features[i].holeEvidence?.weak || distances[i] > 0.055)
      lowConfidenceCells.push(i);
  }

  return {
    corrected,
    fineClusters,
    fineClusterData: fineClusterOut,
    grid,
    occupied,
    lowConfidenceCells,
    inpaintedWatermarkCells,
    estimatedBoardLab: [boardRef[0], boardRef[1], boardRef[2]],
  };
}
