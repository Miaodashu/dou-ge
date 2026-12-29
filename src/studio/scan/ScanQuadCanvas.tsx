import { useEffect, useRef, useState, useCallback } from "react";
import {
  computeHomography,
  projectGridLines,
  projectPoint,
  type QuadCorners,
} from "../../algorithm/homography";
import type { OrthoCalibration } from "../OrthoGridCalibrator";
import type { ScanPixels } from "./scan-geometry";

export function ScanQuadCanvas({
  pixels,
  corners,
  cols,
  rows,
  calibration,
  validQuad,
  sizeValid,
  setProjectionFailed,
  onMove,
  evidence,
}: {
  evidence?: readonly { center: { x: number; y: number } }[];
  pixels: ScanPixels;
  corners: QuadCorners | null;
  cols: number;
  rows: number;
  calibration: OrthoCalibration;
  validQuad: boolean;
  sizeValid: boolean;
  setProjectionFailed: (failed: boolean) => void;
  onMove: (index: number, position: { x: number; y: number }) => void;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  const [loupe, setLoupe] = useState<{ x: number; y: number } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const loupeSource = useRef<{
    src: ScanPixels;
    buf: HTMLCanvasElement;
  } | null>(null);
  // --- step 2: draw the photo, the quad and the magnifier ------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width, height, rgba } = pixels;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    image.data.set(rgba);
    ctx.putImageData(image, 0, 0);
    setProjectionFailed(false);
    if (!corners) return;
    const drawHandles = () => {
      ctx.save();
      ctx.fillStyle = "#00ffd6";
      ctx.strokeStyle = "#12453b";
      ctx.lineWidth = Math.max(1, width / 400);
      for (const { x, y } of corners) {
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(4, width / 64), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    };
    if (!validQuad || !sizeValid) return drawHandles();

    // Perspective grid preview: draw every cell line + 5-cell major lines +
    // batched sampling centres up to 128×128 so 78×78 spliced boards align
    // per-bead in real time without vanishing above 4000 cells.
    ctx.save();
    try {
      const H = computeHomography(cols, rows, corners);
      const u0 = (calibration.left / 100) * cols;
      const u1 = ((100 - calibration.right) / 100) * cols;
      const v0 = (calibration.top / 100) * rows;
      const v1 = ((100 - calibration.bottom) / 100) * rows;
      const bounds = { u0, u1, v0, v1 };
      const spanU = Math.max(0.01, u1 - u0);
      const spanV = Math.max(0.01, v1 - v0);

      const quadSpanX = Math.max(
        Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y),
        Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y),
      );
      const quadSpanY = Math.max(
        Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y),
        Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y),
      );
      const cellPxX = quadSpanX / Math.max(1, cols);
      const cellPxY = quadSpanY / Math.max(1, rows);
      const stepX = cellPxX >= 4 ? 1 : Math.max(1, Math.ceil(cols / 64));
      const stepY = cellPxY >= 4 ? 1 : Math.max(1, Math.ceil(rows / 64));

      const strokeGrid = (dx: number, dy: number, skipEvery?: number) => {
        ctx.beginPath();
        for (const [a, b] of projectGridLines(H, cols, rows, {
          bounds,
          stepX: dx,
          stepY: dy,
          skipEvery,
        })) {
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
        }
        ctx.stroke();
      };
      ctx.strokeStyle = "rgba(0, 255, 214, 0.24)";
      ctx.lineWidth = Math.max(1, Math.round(width / 1500));
      strokeGrid(stepX, stepY, 5);

      ctx.strokeStyle = "rgba(0, 255, 214, 0.56)";
      ctx.lineWidth = Math.max(1.2, Math.round(width / 1000));
      strokeGrid(5, 5);

      if (cols * rows <= 16384 && Math.min(cellPxX, cellPxY) >= 4.2) {
        ctx.fillStyle = "rgba(0, 255, 214, 0.78)";
        const dotR = Math.max(1, Math.round(width / 960));
        const dotD = dotR * 2;
        ctx.beginPath();
        for (let j = 0; j < rows; j++) {
          const v = v0 + (spanV * (j + 0.5)) / rows;
          for (let i = 0; i < cols; i++) {
            const u = u0 + (spanU * (i + 0.5)) / cols;
            const c = evidence?.[j * cols + i]?.center ?? projectPoint(H, u, v);
            ctx.rect(c.x - dotR, c.y - dotR, dotD, dotD);
          }
        }
        ctx.fill();
      }
    } catch {
      ctx.putImageData(image, 0, 0);
      setProjectionFailed(true);
      return drawHandles();
    } finally {
      ctx.restore();
    }

    // Quad outline and corner handles.
    ctx.save();
    ctx.strokeStyle = "#00ffd6";
    ctx.lineWidth = Math.max(2, Math.round(width / 400));
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
    drawHandles();
  }, [
    pixels,
    corners,
    cols,
    rows,
    calibration,
    validQuad,
    sizeValid,
    setProjectionFailed,
    evidence,
  ]);

  // Hero art: bead centred on the hole ring, so the magnifier shows the same
  // structure the classifier keys on.
  function paintLoupe(ctx: CanvasRenderingContext2D, size: number) {
    if (!loupe) return;
    const zoom = 6;
    const half = size / (2 * zoom);
    ctx.save();
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = false;
    const src = pixels;
    const sx = loupe.x - half;
    const sy = loupe.y - half;

    // Reuse the unmarked photo while dragging a corner.
    if (loupeSource.current?.src !== src) {
      const buf = document.createElement("canvas");
      buf.width = src.width;
      buf.height = src.height;
      const bctx = buf.getContext("2d");
      if (bctx) {
        const img = bctx.createImageData(src.width, src.height);
        img.data.set(src.rgba);
        bctx.putImageData(img, 0, 0);
        loupeSource.current = { src, buf };
      }
    }
    if (loupeSource.current?.src === src) {
      const { buf } = loupeSource.current;
      ctx.drawImage(
        buf,
        Math.max(0, sx),
        Math.max(0, sy),
        half * 2,
        half * 2,
        0,
        0,
        size,
        size,
      );
    }
    // Crosshair
    ctx.strokeStyle = "rgba(0,255,214,0.9)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();
    ctx.restore();
  }

  const loupeRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = loupeRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (ctx) paintLoupe(ctx, c.width);
    // paintLoupe reads the latest pixels/loupe from closure on each render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loupe, pixels]);

  // Pointer -> image coordinates.
  const toImage = useCallback(
    (e: React.PointerEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / rect.width) * pixels.width,
        y: ((e.clientY - rect.top) / rect.height) * pixels.height,
      };
    },
    [pixels],
  );

  function onPointerDown(e: React.PointerEvent) {
    if (!corners) return;
    const p = toImage(e);
    // Pick the nearest corner within a generous radius: touch targets have to stay
    // usable at phone size, where the canvas is far smaller than the source image.
    const reach = Math.max(pixels.width, pixels.height) * 0.09;
    let best = -1;
    let bestD = reach;
    corners.forEach((c, i) => {
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best >= 0) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(best);
      setLoupe(p);
    }
  }

  function onPointerMove(e: React.PointerEvent) {
    const p = toImage(e);
    if (dragging === null || !Number.isFinite(p.x) || !Number.isFinite(p.y))
      return;

    onMove(dragging, p);
    setLoupe(p);
  }

  function onPointerUp() {
    loupeSource.current = null;
    setDragging(null);
    setLoupe(null);
  }

  return (
    <div className="scan-stage" ref={stageRef}>
      <canvas
        ref={canvasRef}
        className="scan-photo"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      {loupe && dragging !== null && (
        <canvas
          ref={loupeRef}
          className="scan-loupe"
          width={112}
          height={112}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
