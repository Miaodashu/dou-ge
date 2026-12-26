import { paletteOklab } from "./color";
import type {
  CellFeature,
  BoardScanKind,
  DominantColorPrior,
  BoardScanOptions,
  BoardScanResult,
} from "./board-scan-types";
import { assertBoardSize } from "./board-scan-shared";
import {
  labDist,
  priorTargetLab,
  priorPaletteIds,
  solve3,
  estimateBoardRef,
  buildGainField,
  nearestPalette,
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

export function resolveBoardGrid(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions = {},
): BoardScanResult {
  assertBoardSize(w, h);
  const n = w * h;
  if (features.length !== n) throw Error("格子特征数量与宽高不一致");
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
      occupied[i] = dist > colorThreshold || hasRim ? 1 : 0;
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
  // Explicit empty seeds always win so the user can correct a false positive.
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
  }
  // Watermark / glare boxes: split exterior background badges (clear to empty)
  // from interior foreground watermarks (keep occupied for de-blended colour
  // recovery and neighborhood BFS inpainting so plates/motifs get zero holes).
  const wmMask = options.watermarkRegions?.length
    ? classifyWatermarkOccupancy(occupied, w, h, options.watermarkRegions)
    : new Uint8Array(n);
  if (options.emptySeedCells) {
    for (const idx of options.emptySeedCells) {
      if (idx >= 0 && idx < n) occupied[idx] = 0;
    }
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

  // Anchor calibration: solve a linear L gain and a chroma offset from cells
  // the user identified by hand (for example one white and one black bead).
  let lGain = 1,
    lOffset = 0;
  let aOffset = 0,
    bOffset = 0;
  const anchors = (options.anchors ?? []).filter(
    (a) =>
      a && a.cellIndex >= 0 && a.cellIndex < n && paletteOklab[a.paletteId],
  );
  if (anchors.length === 1) {
    const f = features[anchors[0].cellIndex];
    const target = paletteOklab[anchors[0].paletteId];
    // A single anchor cannot separate true tint from lamp cast, so treat the
    // measured chroma as the cast and remove it. Warm indoor light adds a
    // positive b shift that pulls A5 toward A20 and F5 toward F4; subtracting
    // the anchor's own offset sends every cell back toward its true hue.
    lOffset = target[0] - flat[anchors[0].cellIndex];
    aOffset = target[1] - f.wallLab[1];
    bOffset = target[2] - f.wallLab[2];
  } else if (anchors.length >= 2) {
    let sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      m = 0;
    for (const anchor of anchors) {
      const measured = flat[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId][0];
      sx += measured;
      sy += target;
      sxx += measured * measured;
      sxy += measured * target;
      m++;
    }
    const denom = m * sxx - sx * sx;
    if (Math.abs(denom) > 1e-6) {
      lGain = (m * sxy - sx * sy) / denom;
      lOffset = (sy - lGain * sx) / m;
      lGain = Math.min(2, Math.max(0.5, lGain));
    }
    let da = 0,
      db = 0;
    for (const anchor of anchors) {
      const f = features[anchor.cellIndex];
      const target = paletteOklab[anchor.paletteId];
      da += target[1] - f.wallLab[1];
      db += target[2] - f.wallLab[2];
    }
    aOffset = da / m;
    bOffset = db / m;
  } else if (
    options.autoWhiteBalance !== false &&
    (options.autoWhiteBalance === true || kind === "ironed_piece")
  ) {
    // No hand-placed anchors: estimate the indoor lamp cast from the VLM's
    // intrinsic palette and/or a near-neutral background. Clamped hard (0.06
    // in Oklab) because an over-correction is worse than the cast: it turns
    // every orange into red and every cream into yellow.
    const entries = (options.dominantColors ?? [])
      .map((prior) => ({ prior, target: priorTargetLab(prior) }))
      .filter(
        (
          e,
        ): e is {
          prior: DominantColorPrior;
          target: [number, number, number];
        } => !!e.target,
      );
    const medianOf = (values: number[]) => {
      const sorted = values.slice().sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const estA: number[] = [];
    const estB: number[] = [];
    const midEstA: number[] = [];
    const midEstB: number[] = [];
    const neutralL: number[] = [];
    for (const { target } of entries) {
      let bestI = -1;
      let bestD = Infinity;
      for (let i = 0; i < n; i++) {
        if (!occupied[i]) continue;
        const d = labDist(
          [
            flat[i],
            features[i].wallLab[1] * chromaScale[i],
            features[i].wallLab[2] * chromaScale[i],
          ],
          target,
        );
        if (d < bestD) {
          bestD = d;
          bestI = i;
        }
      }
      if (bestI >= 0 && bestD < 0.16) {
        const band = Math.min(0.15, bestD + 0.035);
        const matchL: number[] = [];
        const matchA: number[] = [];
        const matchB: number[] = [];
        for (let i = 0; i < n; i++) {
          if (!occupied[i]) continue;
          const ca = features[i].wallLab[1] * chromaScale[i];
          const cb = features[i].wallLab[2] * chromaScale[i];
          if (labDist([flat[i], ca, cb], target) <= band) {
            matchL.push(flat[i]);
            matchA.push(ca);
            matchB.push(cb);
          }
        }
        const medL = matchL.length ? medianOf(matchL) : flat[bestI];
        const medA = matchA.length
          ? medianOf(matchA)
          : features[bestI].wallLab[1] * chromaScale[bestI];
        const medB = matchB.length
          ? medianOf(matchB)
          : features[bestI].wallLab[2] * chromaScale[bestI];
        const da = target[1] - medA;
        const db = target[2] - medB;
        estA.push(da);
        estB.push(db);
        // Unclipped mid-tone priors (neither blown highlights nor saturated red)
        // measure the true lamp chromaticity shift without 255-clipping skew.
        if (target[0] > 0.25 && target[0] < 0.88 && target[1] < 0.16) {
          midEstA.push(da);
          midEstB.push(db);
        }
        const chroma = Math.hypot(target[1], target[2]);
        if (chroma < 0.06 && (target[0] > 0.93 || target[0] < 0.2)) {
          neutralL.push(target[0] - medL);
        }
      }
    }
    const clampOffset = (v: number) => Math.max(-0.06, Math.min(0.06, v));
    const castA = clampOffset(-(options.lightingCast?.aOffset ?? 0));
    const castB = clampOffset(-(options.lightingCast?.bOffset ?? 0));
    const hasCast = Math.abs(castA) > 1e-4 || Math.abs(castB) > 1e-4;
    const chosenA = midEstA.length >= 2 ? midEstA : estA;
    const chosenB = midEstB.length >= 2 ? midEstB : estB;
    if (chosenA.length) {
      aOffset = clampOffset(medianOf(chosenA));
      bOffset = clampOffset(medianOf(chosenB));
      if (hasCast) {
        aOffset = clampOffset(aOffset * 0.75 + castA * 0.25);
        bOffset = clampOffset(bOffset * 0.75 + castB * 0.25);
      }
      if (neutralL.length) {
        lOffset = Math.max(-0.08, Math.min(0.08, medianOf(neutralL)));
      }
    } else if (hasCast) {
      aOffset = castA;
      bOffset = castB;
    }
    // A near-neutral plain table is itself a white reference: its own chroma
    // *is* the lamp cast. Use it as the primary estimate when the VLM gave no
    // usable colours, or as a gentle second vote when it did so a single
    // mismatched prior cannot dominate.
    if (options.backgroundType !== "grid_mat") {
      const chroma = Math.hypot(rawBoardRef[1], rawBoardRef[2]);
      if (chroma > 0.004 && chroma < 0.14) {
        const bgA = clampOffset(-rawBoardRef[1]);
        const bgB = clampOffset(-rawBoardRef[2]);
        if (estA.length) {
          aOffset = clampOffset(aOffset * 0.75 + bgA * 0.25);
          bOffset = clampOffset(bOffset * 0.75 + bgB * 0.25);
        } else {
          aOffset = bgA;
          bOffset = bgB;
        }
      }
    }
  }

  const corrected: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = features[i];
    corrected[i] = [
      Math.min(1, Math.max(0, flat[i] * lGain + lOffset)),
      f.wallLab[1] * chromaScale[i] + aOffset,
      f.wallLab[2] * chromaScale[i] + bOffset,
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
    const withAnchors = [
      ...new Set([
        ...preselected.filter((id) => id >= 0 && !!paletteOklab[id]),
        ...anchors.map((a) => a.paletteId),
      ]),
    ];
    if (stockAllowed) {
      const inter = withAnchors.filter((id) => stockAllowed.includes(id));
      effectiveAllowed = inter.length ? inter : stockAllowed;
    } else if (withAnchors.length) {
      effectiveAllowed = withAnchors;
    }
  }

  const shadowChromaPriority = shading;
  const preferred = priorPaletteIds(options.dominantColors, effectiveAllowed);
  const cache: number[] = new Array(n);
  const grid: number[] = new Array(n).fill(EMPTY_CELL);
  const distances = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    const { id, distance } = nearestPalette(
      corrected[i],
      effectiveAllowed,
      cache,
      preferred,
      shadowChromaPriority,
    );
    grid[i] = id;
    distances[i] = distance;
  }

  const protectedAnchorCells = new Set(anchors.map((a) => a.cellIndex));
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

  if (
    options.spatialCoherence === true ||
    (options.spatialCoherence !== false && Boolean(preselected))
  ) {
    smoothPaletteGrid(
      grid,
      occupied,
      corrected,
      features,
      w,
      h,
      protectedAnchorCells,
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
          const d = labDist(paletteOklab[id], paletteOklab[kid]);
          if (d < bestDist) {
            bestDist = d;
            best = kid;
          }
        }
        if (best >= 0) remap.set(id, best);
      }
      for (let i = 0; i < n; i++) {
        const mapped = remap.get(grid[i]);
        if (mapped !== undefined) grid[i] = mapped;
      }
    }
  }

  // Flag cells whose winning palette entry was not clearly ahead.
  const lowConfidenceCells: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!occupied[i]) continue;
    if (distances[i] > 0.055) lowConfidenceCells.push(i);
  }

  return {
    grid,
    occupied,
    lowConfidenceCells,
    inpaintedWatermarkCells,
    estimatedBoardLab: [boardRef[0], boardRef[1], boardRef[2]],
  };
}
