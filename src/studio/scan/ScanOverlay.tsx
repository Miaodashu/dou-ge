import {
  useMemo,
  useRef,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import { buildDualHierarchyGridPaths } from "../OrthoGridCalibrator";
import type { Region } from "./scan-geometry";
import type { PickMode } from "./ScanReviewGrid";

export function ScanOverlay({
  children,
  cols,
  rows,
  warpedUrl,
  overlayOpacity,
  setOverlayOpacity,
  holdOriginal,
  setHoldOriginal,
  showGridLines,
  setShowGridLines,
  pickMode,
  manualInpaintRegions,
  draftInpaintBox,
  setDraftInpaintBox,
  onRegion,
}: {
  children: ReactNode;
  cols: number;
  rows: number;
  warpedUrl: string;
  overlayOpacity: number;
  setOverlayOpacity: (value: number) => void;
  holdOriginal: boolean;
  setHoldOriginal: (value: boolean) => void;
  showGridLines: boolean;
  setShowGridLines: Dispatch<SetStateAction<boolean>>;
  pickMode: PickMode;
  manualInpaintRegions: Region[];
  draftInpaintBox: Region | null;
  setDraftInpaintBox: (box: Region | null) => void;
  onRegion: (region: Region) => void;
}) {
  const inpaintDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const overlayGridPaths = useMemo(
    () => buildDualHierarchyGridPaths(cols, rows),
    [cols, rows],
  );

  function beginInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    if (pickMode !== "inpaint") return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    inpaintDragRef.current = { pointerId: e.pointerId, startX: nx, startY: ny };
    setDraftInpaintBox([nx, ny, nx, ny]);
  }

  function moveInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    const dragState = inpaintDragRef.current;
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDraftInpaintBox([
      Math.min(dragState.startX, nx),
      Math.min(dragState.startY, ny),
      Math.max(dragState.startX, nx),
      Math.max(dragState.startY, ny),
    ]);
  }

  function endInpaintDrag(e: React.PointerEvent<SVGSVGElement>) {
    const dragState = inpaintDragRef.current;
    if (!dragState || dragState.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = rect.width
      ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      : dragState.startX;
    const ny = rect.height
      ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
      : dragState.startY;
    const box: readonly [number, number, number, number] = [
      Math.min(dragState.startX, nx),
      Math.min(dragState.startY, ny),
      Math.max(dragState.startX, nx),
      Math.max(dragState.startY, ny),
    ];
    inpaintDragRef.current = null;
    setDraftInpaintBox(null);
    if (box[2] - box[0] >= 0.01 && box[3] - box[1] >= 0.01) {
      onRegion(box);
    }
  }
  return (
    <div className="scan-overlay">
      <div
        className="scan-overlay-stack"
        style={
          {
            aspectRatio: `${cols} / ${rows}`,
            "--scan-cols": cols,
            "--scan-rows": rows,
          } as CSSProperties
        }
      >
        <img src={warpedUrl} alt="正交拉直后的实拍图" />
        <div
          className="scan-overlay-layer"
          style={{ opacity: holdOriginal ? 0 : overlayOpacity / 100 }}
        >
          {children}
        </div>
        {showGridLines && !holdOriginal && (
          <svg
            className="scan-overlay-gridlines"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {overlayGridPaths.minorPath && (
              <>
                <path
                  d={overlayGridPaths.minorPath}
                  className="grid-line-halo"
                />
                <path
                  d={overlayGridPaths.minorPath}
                  className="grid-line-minor"
                />
              </>
            )}
            {overlayGridPaths.major5Path && (
              <>
                <path
                  d={overlayGridPaths.major5Path}
                  className="grid-line-halo"
                />
                <path
                  d={overlayGridPaths.major5Path}
                  className="grid-line-major5"
                />
              </>
            )}
            {overlayGridPaths.major10Path && (
              <>
                <path
                  d={overlayGridPaths.major10Path}
                  className="grid-line-halo-strong"
                />
                <path
                  d={overlayGridPaths.major10Path}
                  className="grid-line-major10"
                />
              </>
            )}
          </svg>
        )}
        {(pickMode === "inpaint" ||
          manualInpaintRegions.length > 0 ||
          draftInpaintBox) && (
          <svg
            className="scan-inpaint-layer"
            data-active={pickMode === "inpaint" ? "true" : "false"}
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-label="手动去水印反光选区层"
            onPointerDown={beginInpaintDrag}
            onPointerMove={moveInpaintDrag}
            onPointerUp={endInpaintDrag}
            onPointerCancel={endInpaintDrag}
          >
            {manualInpaintRegions.map((r, idx) => (
              <rect
                key={idx}
                x={r[0] * 100}
                y={r[1] * 100}
                width={Math.max(0.5, (r[2] - r[0]) * 100)}
                height={Math.max(0.5, (r[3] - r[1]) * 100)}
                className="scan-inpaint-box"
              />
            ))}
            {draftInpaintBox && (
              <rect
                x={draftInpaintBox[0] * 100}
                y={draftInpaintBox[1] * 100}
                width={Math.max(
                  0.2,
                  (draftInpaintBox[2] - draftInpaintBox[0]) * 100,
                )}
                height={Math.max(
                  0.2,
                  (draftInpaintBox[3] - draftInpaintBox[1]) * 100,
                )}
                className="scan-inpaint-draft"
              />
            )}
          </svg>
        )}
      </div>
      <div className="scan-row scan-overlay-controls">
        <span>叠图透明度</span>
        <input
          aria-label="叠图透明度"
          type="range"
          min={0}
          max={100}
          value={overlayOpacity}
          onChange={(e) => setOverlayOpacity(Number(e.target.value))}
        />
        <span>{overlayOpacity}%</span>
        <button
          type="button"
          className="line5"
          aria-pressed={showGridLines}
          onClick={() => setShowGridLines((v) => !v)}
        >
          网格线
        </button>
        <button
          type="button"
          className="line5"
          onPointerDown={() => setHoldOriginal(true)}
          onPointerUp={() => setHoldOriginal(false)}
          onPointerLeave={() => setHoldOriginal(false)}
          onPointerCancel={() => setHoldOriginal(false)}
          onBlur={() => setHoldOriginal(false)}
        >
          按住看原图
        </button>
      </div>
    </div>
  );
}
