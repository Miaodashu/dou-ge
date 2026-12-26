import { useEffect, useMemo, useRef, useState } from "react";
import type { AlignedLattice } from "../algorithm/board-scan";

export type OrthoCalibration = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export const ZERO_CALIBRATION: OrthoCalibration = {
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
};

const MAX_MARGIN_PCT = 35;
const MIN_SPAN_PCT = 30;

function round01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 10) / 10;
}

export function isZeroCalibration(cal: OrthoCalibration): boolean {
  return (
    cal.left === 0 && cal.right === 0 && cal.top === 0 && cal.bottom === 0
  );
}

export function clampBoundary(
  cal: OrthoCalibration,
  key: keyof OrthoCalibration,
  value: number,
): OrthoCalibration {
  const opposite =
    key === "left"
      ? cal.right
      : key === "right"
        ? cal.left
        : key === "top"
          ? cal.bottom
          : cal.top;
  const maxAllowed = Math.max(
    0,
    Math.min(MAX_MARGIN_PCT, 100 - MIN_SPAN_PCT - opposite),
  );
  const clamped = round01(Math.max(0, Math.min(maxAllowed, value)));
  return { ...cal, [key]: clamped };
}

export function panCalibration(
  cal: OrthoCalibration,
  deltaXPct: number,
  deltaYPct: number,
): OrthoCalibration {
  const rawSpanW = 100 - cal.left - cal.right;
  const rawSpanH = 100 - cal.top - cal.bottom;
  let nextLeft = cal.left;
  let nextRight = cal.right;
  if (rawSpanW < 99.95) {
    const spanW = Math.max(MIN_SPAN_PCT, rawSpanW);
    nextLeft = round01(
      Math.max(0, Math.min(MAX_MARGIN_PCT, cal.left + deltaXPct)),
    );
    nextRight = round01(
      Math.max(0, Math.min(MAX_MARGIN_PCT, 100 - spanW - nextLeft)),
    );
  }
  let nextTop = cal.top;
  let nextBottom = cal.bottom;
  if (rawSpanH < 99.95) {
    const spanH = Math.max(MIN_SPAN_PCT, rawSpanH);
    nextTop = round01(
      Math.max(0, Math.min(MAX_MARGIN_PCT, cal.top + deltaYPct)),
    );
    nextBottom = round01(
      Math.max(0, Math.min(MAX_MARGIN_PCT, 100 - spanH - nextTop)),
    );
  }
  return {
    left: nextLeft,
    right: nextRight,
    top: nextTop,
    bottom: nextBottom,
  };
}

export function calibrationCropPixels(
  cal: OrthoCalibration,
  width: number,
  height: number,
): { x0: number; y0: number; rw: number; rh: number } {
  const x0 = (cal.left / 100) * width;
  const y0 = (cal.top / 100) * height;
  const rw = Math.max(1, ((100 - cal.left - cal.right) / 100) * width);
  const rh = Math.max(1, ((100 - cal.top - cal.bottom) / 100) * height);
  return { x0, y0, rw, rh };
}

export function latticeToCalibration(
  lattice: AlignedLattice,
  width: number,
  height: number,
): OrthoCalibration {
  if (
    !(width > 0) ||
    !(height > 0) ||
    lattice.cols <= 0 ||
    lattice.rows <= 0 ||
    !(lattice.pitchX > 0) ||
    !(lattice.pitchY > 0)
  ) {
    return ZERO_CALIBRATION;
  }
  const left = (lattice.phaseX / width) * 100;
  const top = (lattice.phaseY / height) * 100;
  const right =
    ((width - (lattice.phaseX + lattice.cols * lattice.pitchX)) / width) * 100;
  const bottom =
    ((height - (lattice.phaseY + lattice.rows * lattice.pitchY)) / height) *
    100;
  let cal = ZERO_CALIBRATION;
  cal = clampBoundary(cal, "left", left);
  cal = clampBoundary(cal, "right", right);
  cal = clampBoundary(cal, "top", top);
  cal = clampBoundary(cal, "bottom", bottom);
  return cal;
}

export function cornerLoupeWindow(
  cols: number,
  rows: number,
  corner: "tl" | "br",
  span = 5,
): { startCol: number; startRow: number; countCols: number; countRows: number } {
  const safeCols = Math.max(1, Math.floor(cols));
  const safeRows = Math.max(1, Math.floor(rows));
  const countCols = Math.max(1, Math.min(span, safeCols));
  const countRows = Math.max(1, Math.min(span, safeRows));
  const startCol = corner === "tl" ? 0 : Math.max(0, safeCols - countCols);
  const startRow = corner === "tl" ? 0 : Math.max(0, safeRows - countRows);
  return { startCol, startRow, countCols, countRows };
}

export function buildDualHierarchyGridPaths(
  cols: number,
  rows: number,
  cal: OrthoCalibration = ZERO_CALIBRATION,
): { minorPath: string; major5Path: string; major10Path: string } {
  const xStart = cal.left;
  const xEnd = 100 - cal.right;
  const yStart = cal.top;
  const yEnd = 100 - cal.bottom;
  const spanX = Math.max(0, xEnd - xStart);
  const spanY = Math.max(0, yEnd - yStart);
  const minor: string[] = [];
  const major5: string[] = [];
  const major10: string[] = [];
  const fmt = (n: number) => n.toFixed(3);

  for (let i = 1; i < cols; i++) {
    const x = fmt(xStart + (spanX * i) / cols);
    const seg = `M${x} ${fmt(yStart)}L${x} ${fmt(yEnd)}`;
    if (i % 10 === 0) major10.push(seg);
    else if (i % 5 === 0) major5.push(seg);
    else minor.push(seg);
  }
  for (let j = 1; j < rows; j++) {
    const y = fmt(yStart + (spanY * j) / rows);
    const seg = `M${fmt(xStart)} ${y}L${fmt(xEnd)} ${y}`;
    if (j % 10 === 0) major10.push(seg);
    else if (j % 5 === 0) major5.push(seg);
    else minor.push(seg);
  }

  return {
    minorPath: minor.join(""),
    major5Path: major5.join(""),
    major10Path: major10.join(""),
  };
}

type DragState =
  | {
      kind: "edge";
      key: keyof OrthoCalibration;
      pointerId: number;
    }
  | {
      kind: "pan";
      pointerId: number;
      startX: number;
      startY: number;
      origin: OrthoCalibration;
    };

const LOUPE_SIZE = 168;

export function OrthoGridCalibrator({
  orthoUrl,
  orthoPixels,
  cols,
  rows,
  calibration,
  onChange,
  onCommit,
  onSnapLattice,
}: {
  orthoUrl: string;
  orthoPixels: { rgba: Uint8ClampedArray; width: number; height: number } | null;
  cols: number;
  rows: number;
  calibration: OrthoCalibration;
  onChange: (next: OrthoCalibration) => void;
  onCommit?: (next: OrthoCalibration) => void;
  onSnapLattice?: () => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const tlCanvasRef = useRef<HTMLCanvasElement>(null);
  const brCanvasRef = useRef<HTMLCanvasElement>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [showLoupes, setShowLoupes] = useState(true);
  const latestCalRef = useRef(calibration);
  latestCalRef.current = calibration;

  const paths = useMemo(
    () => buildDualHierarchyGridPaths(cols, rows, calibration),
    [cols, rows, calibration],
  );

  const tlWin = useMemo(() => cornerLoupeWindow(cols, rows, "tl", 5), [cols, rows]);
  const brWin = useMemo(() => cornerLoupeWindow(cols, rows, "br", 5), [cols, rows]);

  useEffect(() => {
    if (!orthoPixels) {
      offscreenRef.current = null;
      return;
    }
    const buf = document.createElement("canvas");
    buf.width = orthoPixels.width;
    buf.height = orthoPixels.height;
    const ctx = buf.getContext("2d");
    if (ctx) {
      const img = ctx.createImageData(orthoPixels.width, orthoPixels.height);
      img.data.set(orthoPixels.rgba);
      ctx.putImageData(img, 0, 0);
      offscreenRef.current = buf;
    }
  }, [orthoPixels]);

  useEffect(() => {
    if (!showLoupes || !orthoPixels || !offscreenRef.current) return;
    const buf = offscreenRef.current;
    const crop = calibrationCropPixels(
      calibration,
      orthoPixels.width,
      orthoPixels.height,
    );
    const cellW = crop.rw / Math.max(1, cols);
    const cellH = crop.rh / Math.max(1, rows);

    const drawLoupe = (
      canvas: HTMLCanvasElement | null,
      win: {
        startCol: number;
        startRow: number;
        countCols: number;
        countRows: number;
      },
    ) => {
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const sx = crop.x0 + win.startCol * cellW;
      const sy = crop.y0 + win.startRow * cellH;
      const sw = Math.max(1, win.countCols * cellW);
      const sh = Math.max(1, win.countRows * cellH);
      ctx.save();
      ctx.fillStyle = "#10131a";
      ctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(buf, sx, sy, sw, sh, 0, 0, LOUPE_SIZE, LOUPE_SIZE);

      // High-contrast cell lines + center dots
      const stepX = LOUPE_SIZE / win.countCols;
      const stepY = LOUPE_SIZE / win.countRows;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.65)";
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      for (let i = 0; i <= win.countCols; i++) {
        const px = Math.round(i * stepX) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, LOUPE_SIZE);
      }
      for (let j = 0; j <= win.countRows; j++) {
        const py = Math.round(j * stepY) + 0.5;
        ctx.moveTo(0, py);
        ctx.lineTo(LOUPE_SIZE, py);
      }
      ctx.stroke();

      ctx.strokeStyle = "#0e8ad6";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      for (let j = 0; j < win.countRows; j++) {
        for (let i = 0; i < win.countCols; i++) {
          const cx = (i + 0.5) * stepX;
          const cy = (j + 0.5) * stepY;
          ctx.beginPath();
          ctx.arc(cx, cy, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = "#00ffd6";
          ctx.fill();
          ctx.strokeStyle = "#0b2e28";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      ctx.restore();
    };

    drawLoupe(tlCanvasRef.current, tlWin);
    drawLoupe(brCanvasRef.current, brWin);
  }, [showLoupes, orthoPixels, calibration, cols, rows, tlWin, brWin]);

  function pointerPct(e: React.PointerEvent): { x: number; y: number } | null {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((e.clientX - rect.left) / rect.width) * 100,
      y: ((e.clientY - rect.top) / rect.height) * 100,
    };
  }

  function applyEdgePointer(key: keyof OrthoCalibration, e: React.PointerEvent) {
    const pt = pointerPct(e);
    if (!pt) return null;
    const raw =
      key === "left"
        ? pt.x
        : key === "right"
          ? 100 - pt.x
          : key === "top"
            ? pt.y
            : 100 - pt.y;
    const next = clampBoundary(latestCalRef.current, key, raw);
    latestCalRef.current = next;
    onChange(next);
    return next;
  }

  function beginEdgeDrag(key: keyof OrthoCalibration, e: React.PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    svgRef.current?.setPointerCapture(e.pointerId);
    setDrag({ kind: "edge", key, pointerId: e.pointerId });
    applyEdgePointer(key, e);
  }

  function beginPanDrag(e: React.PointerEvent) {
    const pt = pointerPct(e);
    if (!pt) return;
    e.preventDefault();
    svgRef.current?.setPointerCapture(e.pointerId);
    setDrag({
      kind: "pan",
      pointerId: e.pointerId,
      startX: pt.x,
      startY: pt.y,
      origin: latestCalRef.current,
    });
  }

  function onSvgPointerMove(e: React.PointerEvent) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.kind === "edge") {
      applyEdgePointer(drag.key, e);
      return;
    }
    const pt = pointerPct(e);
    if (!pt) return;
    const next = panCalibration(
      drag.origin,
      pt.x - drag.startX,
      pt.y - drag.startY,
    );
    latestCalRef.current = next;
    onChange(next);
  }

  function endSvgDrag(e: React.PointerEvent) {
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (svgRef.current?.hasPointerCapture(e.pointerId)) {
      svgRef.current.releasePointerCapture(e.pointerId);
    }
    setDrag(null);
    onCommit?.(latestCalRef.current);
  }

  function handleSliderChange(key: keyof OrthoCalibration, raw: number) {
    const next = clampBoundary(latestCalRef.current, key, raw);
    latestCalRef.current = next;
    onChange(next);
    onCommit?.(next);
  }

  const areaW = Math.max(0, 100 - calibration.left - calibration.right);
  const areaH = Math.max(0, 100 - calibration.top - calibration.bottom);

  return (
    <div className="ortho-calibrator">
      <div className="calibration-dock">
        <div className="calibration-dock-head">
          <span className="calibration-help">
            <strong>直接拖动蓝色四边伸缩或拖框内平移网格</strong>
            ，也可拉动 0.1% 滑块微调；红棕粗线为每 5/10 格主刻度。
          </span>
          <div className="scan-chips">
            <button
              type="button"
              aria-pressed={showLoupes}
              onClick={() => setShowLoupes((v) => !v)}
            >
              首尾放大镜
            </button>
            {onSnapLattice && (
              <button type="button" onClick={onSnapLattice}>
                自动贴合豆阵
              </button>
            )}
            <button
              type="button"
              disabled={isZeroCalibration(calibration)}
              onClick={() => {
                latestCalRef.current = ZERO_CALIBRATION;
                onChange(ZERO_CALIBRATION);
                onCommit?.(ZERO_CALIBRATION);
              }}
            >
              重置边界
            </button>
          </div>
        </div>

        <div className="boundary-controls">
          {(
            [
              ["left", "左边界"],
              ["right", "右边界"],
              ["top", "上边界"],
              ["bottom", "下边界"],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              <span>
                {label} {calibration[key].toFixed(1)}%
              </span>
              <input
                aria-label={label}
                type="range"
                min={0}
                max={MAX_MARGIN_PCT}
                step={0.1}
                value={calibration[key]}
                onChange={(e) =>
                  handleSliderChange(key, Number(e.target.value))
                }
              />
            </label>
          ))}
        </div>
      </div>

      {showLoupes && orthoPixels && (
        <div
          className="calibration-loupe-pair"
          role="group"
          aria-label="首尾对角校格放大镜"
        >
          <div className="calibration-loupe-card">
            <span>
              左上前 {tlWin.countCols}×{tlWin.countRows} 格（1..{tlWin.countCols}）
            </span>
            <canvas
              ref={tlCanvasRef}
              width={LOUPE_SIZE}
              height={LOUPE_SIZE}
              aria-label="左上角校格放大镜"
            />
          </div>
          <div className="calibration-loupe-card">
            <span>
              右下后 {brWin.countCols}×{brWin.countRows} 格（{brWin.startCol + 1}..{cols}）
            </span>
            <canvas
              ref={brCanvasRef}
              width={LOUPE_SIZE}
              height={LOUPE_SIZE}
              aria-label="右下角校格放大镜"
            />
          </div>
        </div>
      )}

      <div
        className={"calibration-stage" + (drag ? " is-dragging" : "")}
        role="group"
        aria-label="正视角网格校准预览"
      >
        <img src={orthoUrl} alt="正视角拉平底图" />
        <svg
          ref={svgRef}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden="true"
          onPointerMove={onSvgPointerMove}
          onPointerUp={endSvgDrag}
          onPointerCancel={endSvgDrag}
        >
          <rect
            x={calibration.left}
            y={calibration.top}
            width={areaW}
            height={areaH}
            className="grid-pan-surface"
            data-boundary="pan"
            onPointerDown={beginPanDrag}
          />
          {paths.minorPath && (
            <>
              <path d={paths.minorPath} className="grid-line-halo" />
              <path d={paths.minorPath} className="grid-line-minor" />
            </>
          )}
          {paths.major5Path && (
            <>
              <path d={paths.major5Path} className="grid-line-halo" />
              <path d={paths.major5Path} className="grid-line-major5" />
            </>
          )}
          {paths.major10Path && (
            <>
              <path d={paths.major10Path} className="grid-line-halo-strong" />
              <path d={paths.major10Path} className="grid-line-major10" />
            </>
          )}
          <g className="drag-boundaries">
            <line
              className="boundary-hit vertical"
              data-boundary="left"
              x1={calibration.left}
              x2={calibration.left}
              y1={calibration.top}
              y2={100 - calibration.bottom}
              onPointerDown={(e) => beginEdgeDrag("left", e)}
            />
            <line
              className="boundary-hit vertical"
              data-boundary="right"
              x1={100 - calibration.right}
              x2={100 - calibration.right}
              y1={calibration.top}
              y2={100 - calibration.bottom}
              onPointerDown={(e) => beginEdgeDrag("right", e)}
            />
            <line
              className="boundary-hit horizontal"
              data-boundary="top"
              x1={calibration.left}
              x2={100 - calibration.right}
              y1={calibration.top}
              y2={calibration.top}
              onPointerDown={(e) => beginEdgeDrag("top", e)}
            />
            <line
              className="boundary-hit horizontal"
              data-boundary="bottom"
              x1={calibration.left}
              x2={100 - calibration.right}
              y1={100 - calibration.bottom}
              y2={100 - calibration.bottom}
              onPointerDown={(e) => beginEdgeDrag("bottom", e)}
            />
            <rect
              x={calibration.left}
              y={calibration.top}
              width={areaW}
              height={areaH}
              className="draggable-outline"
            />
          </g>
        </svg>
      </div>
    </div>
  );
}
