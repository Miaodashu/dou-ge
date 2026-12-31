import { useMemo } from "react";
import { paletteHex } from "../../algorithm/color";
import type { AnchorCalibration } from "../../algorithm/board-scan";

export type PickMode =
  | "none"
  | "erase_cell"
  | "paint_cell"
  | "calibrate_empty"
  | "calibrate_color"
  | "sample_ref"
  | "inpaint";

export function ScanReviewGrid({
  advisoryCells,
  previewCells,
  fills,
  cols,
  rows,
  reviewCell,
  lowConfidenceCells,
  diffCells,
  emptySeeds,
  anchors,
  spotlightId,
  pickMode,
  onPick,
}: {
  advisoryCells?: number[];
  previewCells: number[];
  fills?: readonly string[];
  cols: number;
  rows: number;
  reviewCell?: number;
  lowConfidenceCells?: number[];
  diffCells?: number[];
  emptySeeds: number[];
  anchors: AnchorCalibration[];
  spotlightId: number | null;
  pickMode: PickMode;
  onPick: (index: number) => void;
}) {
  const advisory = useMemo(() => new Set(advisoryCells), [advisoryCells]);
  const lowCells = useMemo(
    () => new Set(lowConfidenceCells),
    [lowConfidenceCells],
  );
  const changedSet = useMemo(() => new Set(diffCells), [diffCells]);
  const seeds = useMemo(() => new Set(emptySeeds), [emptySeeds]);
  const anchorCells = useMemo(
    () => new Set(anchors.map((a) => a.cellIndex)),
    [anchors],
  );
  const cellPickActive =
    pickMode === "erase_cell" ||
    pickMode === "paint_cell" ||
    pickMode === "calibrate_empty" ||
    pickMode === "calibrate_color" ||
    pickMode === "sample_ref";
  return (
    <div
      className="scan-grid"
      data-picking={cellPickActive ? "true" : "false"}
      data-spotlight={spotlightId !== null ? "true" : undefined}
      style={{
        gridTemplateColumns: `repeat(${cols}, 1fr)`,
        aspectRatio: `${cols} / ${rows}`,
      }}
    >
      {previewCells.map((v, i) => {
        const low = lowCells.has(i);
        const diff = changedSet.has(i);
        const seed = seeds.has(i);
        const anchor = anchorCells.has(i);
        const pale = v >= 0 && isPaleColor(fills?.[i] || colorOf(v));
        const spotHit = spotlightId !== null && v === spotlightId;
        const spotDim = spotlightId !== null && v >= 0 && v !== spotlightId;
        const cls = [
          low ? "low" : "",
          diff ? "diff-hit" : "",
          seed ? "seed" : "",
          anchor ? "anchor" : "",
          pale ? "pale" : "",
          spotHit ? "spot-hit" : "",
          spotDim ? "spot-dim" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <span
            key={i}
            className={cls || undefined}
            data-palette-id={v}
            data-advisory={advisory.has(i) ? "true" : undefined}
            data-review={i === reviewCell ? "true" : undefined}
            data-seed={seed ? "true" : undefined}
            data-anchor={anchor ? "true" : undefined}
            data-diff={diff ? "true" : undefined}
            data-spot={spotHit ? "hit" : spotDim ? "dim" : undefined}
            style={{
              ...(v >= 0 ? { background: fills?.[i] || colorOf(v) } : {}),
              ...(cellPickActive ? { cursor: "crosshair" } : {}),
            }}
            onClick={() => {
              if (cellPickActive) onPick(i);
            }}
          />
        );
      })}
    </div>
  );
}

// Palette hex per palette id, for painting the preview grid.
function colorOf(id: number): string {
  return paletteHex[id] ?? "#888";
}

// High-luminance beads need an inner frame to stay visible against white paper.
function isPaleColor(hex: string): boolean {
  if (!hex || hex.length < 7) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 >= 235;
}
