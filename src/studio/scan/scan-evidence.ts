import { MAX_SCAN_GROUPS } from "../../../server/scan-contract.mjs";
import {
  ciede2000Lab,
  rgbToCieLab,
  oklabDistSq,
  paletteOklab,
} from "../../algorithm/color";
import { medianSwatch } from "../../algorithm/scan-swatches";
import { oklabToSrgbTuple } from "../../algorithm/board-scan-wall-colors";
import type { ScanSnapshot } from "./scan-geometry";

// Serialize the aligned draft, never the original-resolution image or ring data.
export function scanEvidence(
  scan: ScanSnapshot,
  grid: number[],
  pending: number[],
  locked: ReadonlySet<number> = new Set(),
) {
  const corrected = scan.result.corrected;
  if (!corrected || grid.length !== scan.features.length)
    throw Error("缺少本机色组，请重新取样");
  const members = new Map<string, number[]>();
  const inferred = new Set(scan.result.inpaintedWatermarkCells);
  // Display swatches may be unique to one fallback pixel. Identity comes
  // from measured membership, the current material and confidence source.
  const fine = scan.result.fineClusterData?.groupOfCell;
  const suspects = new Set(scan.result.watermarkSuspects);
  const source = (i: number) =>
    locked.has(i)
      ? "locked"
      : inferred.has(i)
        ? "inferred"
        : (fine?.[i] ?? -1) < 0 ||
            suspects.has(i) ||
            scan.features[i].holeEvidence?.weak ||
            (scan.features[i].ringSpread ?? 0) >= 0.18
          ? "uncertain"
          : grid[i] !== scan.result.grid[i]
            ? "edited"
            : "measured";
  grid.forEach((id, i) => {
    if (id < 0) return;
    const key = [fine?.[i] ?? -1, id, source(i)].join("/");
    const bucket = members.get(key) ?? [];
    bucket.push(i);
    members.set(key, bucket);
  });
  if (members.size > MAX_SCAN_GROUPS)
    throw Error("当前稿色组过多，已保留本机稿，请先核对色组");
  const groups = Array.from(members.values(), (cells) => {
    const samples = cells;
    return {
      cells,
      origin: source(cells[0]),
      fine: fine?.[cells[0]] ?? -1,
      trusted: source(cells[0]) === "measured",
      cellRgb: cells.map((i) => oklabToSrgbTuple(corrected[i])),
      raw: medianSwatch(
        samples,
        (i) =>
          scan.evidence?.[i].wallRgb ??
          scan.features[i].wallRgb ??
          oklabToSrgbTuple(scan.features[i].wallLab),
      ),
      corrected: medianSwatch(samples, (i) => oklabToSrgbTuple(corrected[i])),
    };
  });
  return { version: 1, cols: scan.cols, rows: scan.rows, groups, pending };
}

// Recheck the actual post-projection membership, including existing members
// of each target. This also covers locally performed merges with no server.
export function acceptsMeasuredMerge(
  scan: ScanSnapshot,
  before: number[],
  after: number[],
) {
  const labs = scan.result.corrected;
  if (!scan.evidence || !labs) return true;
  const targets = new Set<number>();
  for (const [i, id] of after.entries()) {
    if (id < 0 || before[i] < 0 || before[i] === id) continue;
    if (oklabDistSq(labs[i], paletteOklab[id]) > 0.24 ** 2) return false;
    targets.add(id);
  }
  const groups = scan.result.fineClusterData?.groupOfCell;
  const buckets = new Map<number, Map<number, number[]>>();
  for (const [i, id] of after.entries()) {
    if (!targets.has(id) || before[i] < 0) continue;
    const g = groups?.[i] ?? -1;
    if (g < 0) continue;
    const members = buckets.get(id) ?? new Map<number, number[]>();
    const cells = members.get(g) ?? [];
    cells.push(i);
    members.set(g, cells);
    buckets.set(id, members);
  }
  for (const [id, groups] of buckets) {
    const peers = [...groups.values()].map((cells) => ({
      changed: cells.some((i) => before[i] !== id),
      cie: rgbToCieLab(
        ...medianSwatch(cells, (i) => oklabToSrgbTuple(labs[i])),
      ),
    }));
    if (
      peers.some((p, i) =>
        peers.some(
          (q, j) =>
            j < i &&
            (p.changed || q.changed) &&
            ciede2000Lab(p.cie, q.cie) > 28,
        ),
      )
    )
      return false;
  }
  return true;
}
