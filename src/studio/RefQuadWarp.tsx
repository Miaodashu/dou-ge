import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  computeHomography,
  isConvexClockwiseQuad,
  warpBoardImage,
  type Point2D,
  type QuadCorners,
} from "../algorithm/board-scan";
import { rotateRgba90Clockwise } from "../algorithm/image-rotate";
import { Popup } from "./common";

export type WarpQuad = [Point2D, Point2D, Point2D, Point2D];

export type RefWarpEntry = {
  rawUrl: string;
  warpedUrl: string;
  corners: WarpQuad;
  rotationSteps: number;
};

// The raw, unrectified reference stays in JS memory only. It is never attached
// to a Work, written to IndexedDB, or included in an exported .douge.json.
const refWarpMemory = new Map<string, RefWarpEntry>();
const MAX_REF_WARP_ENTRIES = 8;

export function rememberRefWarp(key: string, entry: RefWarpEntry) {
  if (!key) return;
  refWarpMemory.delete(key);
  refWarpMemory.set(key, entry);
  while (refWarpMemory.size > MAX_REF_WARP_ENTRIES) {
    const oldest = refWarpMemory.keys().next().value;
    if (oldest === undefined) break;
    refWarpMemory.delete(oldest);
  }
}

export function recallRefWarp(key: string | undefined): RefWarpEntry | undefined {
  if (!key) return undefined;
  const entry = refWarpMemory.get(key);
  if (!entry) return undefined;
  refWarpMemory.delete(key);
  refWarpMemory.set(key, entry);
  return entry;
}

export function forgetRefWarp(key: string | undefined) {
  if (!key) return;
  refWarpMemory.delete(key);
}

export function hasRefWarpBackup(
  key: string | undefined,
  currentRef: string | undefined,
) {
  if (!key || !currentRef) return false;
  const entry = refWarpMemory.get(key);
  return !!entry && entry.warpedUrl === currentRef;
}

export function refWarpMemorySize() {
  return refWarpMemory.size;
}

export function resetRefWarpMemory() {
  refWarpMemory.clear();
}

export function refWarpCellPx(w: number, h: number) {
  return Math.max(8, Math.min(24, Math.round(1024 / Math.max(w, h))));
}

export function refWarpOutputSize(w: number, h: number) {
  const cellPx = refWarpCellPx(w, h);
  return { width: w * cellPx, height: h * cellPx, cellPx };
}

export function defaultQuadCorners(width: number, height: number): WarpQuad {
  const ix = width * 0.04,
    iy = height * 0.04;
  return [
    { x: ix, y: iy },
    { x: width - ix, y: iy },
    { x: width - ix, y: height - iy },
    { x: ix, y: height - iy },
  ];
}

export function rectifyQuadRgba(
  rgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  w: number,
  h: number,
  corners: QuadCorners | WarpQuad,
) {
  const cellPx = refWarpCellPx(w, h);
  const homography = computeHomography(w, h, corners as QuadCorners);
  const warped = warpBoardImage(
    rgba,
    srcWidth,
    srcHeight,
    w,
    h,
    homography,
    cellPx,
  );
  return {
    rgba: warped.rgba,
    width: warped.width,
    height: warped.height,
    cellPx,
  };
}

type LoadedImage = {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
};

function decodeImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(Error("图片读取失败，请重试"));
    img.src = src;
  });
}

export function rotateQuadClockwise(
  corners: WarpQuad,
  oldHeight: number,
): WarpQuad {
  const m = corners.map((p) => ({
    x: oldHeight - 1 - p.y,
    y: p.x,
  }));
  // A clockwise pixel turn sends TL->TR, TR->BR, BR->BL, BL->TL, so rotate the
  // array too; otherwise corners[0] would map to the new top-right.
  return [m[3], m[0], m[1], m[2]] as WarpQuad;
}

export function RefQuadWarp({
  src,
  w,
  h,
  memoryKey,
  onApply,
  close,
}: {
  src: string;
  w: number;
  h: number;
  memoryKey?: string;
  onApply: (warpedUrl: string) => void;
  close: () => void;
}) {
  const [boot] = useState<RefWarpEntry | undefined>(() => {
    const entry = recallRefWarp(memoryKey);
    return entry && entry.warpedUrl === src ? entry : undefined;
  });
  const [baseUrl] = useState(() => boot?.rawUrl ?? src);
  const [rotationSteps, setRotationSteps] = useState(
    boot?.rotationSteps ?? 0,
  );
  const [corners, setCorners] = useState<WarpQuad | null>(() =>
    boot ? ([...boot.corners] as WarpQuad) : null,
  );
  const [source, setSource] = useState<LoadedImage>();
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [loupeAt, setLoupeAt] = useState<"TL" | "BR">("BR");
  const displayRef = useRef<HTMLCanvasElement>(null);
  const loupeRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<number | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const img = await decodeImage(baseUrl);
        if (!live) return;
        const nw = img.naturalWidth || img.width || 1,
          nh = img.naturalHeight || img.height || 1;
        const scale = Math.min(1, 2048 / Math.max(nw, nh));
        const iw = Math.max(1, Math.round(nw * scale)),
          ih = Math.max(1, Math.round(nh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = iw;
        canvas.height = ih;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw Error("canvas");
        ctx.drawImage(img, 0, 0, iw, ih);
        const data = ctx.getImageData(0, 0, iw, ih).data;
        if (live) setSource({ rgba: data, width: iw, height: ih });
      } catch {
        if (live) setError("图片读取失败，请重试");
      }
    })();
    return () => {
      live = false;
    };
  }, [baseUrl]);

  const rotated = useMemo(() => {
    if (!source) return undefined;
    let cur: LoadedImage = {
      rgba: source.rgba,
      width: source.width,
      height: source.height,
    };
    const steps = ((rotationSteps % 4) + 4) % 4;
    for (let i = 0; i < steps; i++) {
      cur = rotateRgba90Clockwise(cur.rgba, cur.width, cur.height);
    }
    return cur;
  }, [source, rotationSteps]);

  useEffect(() => {
    if (rotated && !corners) {
      setCorners(defaultQuadCorners(rotated.width, rotated.height));
    }
  }, [rotated, corners]);

  const valid = !!corners && isConvexClockwiseQuad(corners as QuadCorners);

  useEffect(() => {
    const c = displayRef.current;
    if (!c || !rotated) return;
    c.width = rotated.width;
    c.height = rotated.height;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.putImageData(
      new ImageData(
        new Uint8ClampedArray(rotated.rgba),
        rotated.width,
        rotated.height,
      ),
      0,
      0,
    );
    if (!corners) return;
    const displayWidth = c.clientWidth || rotated.width;
    const scale = rotated.width / Math.max(1, displayWidth);
    const lineWidth = Math.max(2, 2.2 * scale);
    if (valid) {
      try {
        const H = computeHomography(w, h, corners as QuadCorners);
        const project = (u: number, v: number): Point2D => {
          const denom = H[6] * u + H[7] * v + H[8];
          return {
            x: (H[0] * u + H[1] * v + H[2]) / denom,
            y: (H[3] * u + H[4] * v + H[5]) / denom,
          };
        };
        const step = w > 32 || h > 32 ? 5 : 1;
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,0.55)";
        ctx.lineWidth = Math.max(1, scale);
        ctx.beginPath();
        for (let u = 0; u <= w; u += step) {
          const a = project(u, 0),
            b = project(u, h);
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
        }
        for (let v = 0; v <= h; v += step) {
          const a = project(0, v),
            b = project(w, v);
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
        }
        ctx.stroke();
        ctx.restore();
      } catch {
        // A degenerate quad is reported by the validity check instead.
      }
    }
    ctx.save();
    ctx.strokeStyle = valid ? "#225ccc" : "#fe3063";
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.stroke();
    const handleR = 11 * scale;
    corners.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, handleR, 0, Math.PI * 2);
      ctx.fillStyle = dragIndex === i ? "#225ccc" : "#ffffff";
      ctx.fill();
      ctx.strokeStyle = valid ? "#225ccc" : "#fe3063";
      ctx.lineWidth = Math.max(2, 2 * scale);
      ctx.stroke();
    });
    ctx.restore();
  }, [rotated, corners, valid, w, h, dragIndex]);

  useEffect(() => {
    if (dragIndex === null || !rotated || !corners) return;
    const c = loupeRef.current;
    if (!c) return;
    const size = 112,
      zoom = 6,
      span = size / zoom;
    c.width = size;
    c.height = size;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(size, size);
    const corner = corners[dragIndex];
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const sx = Math.round(corner.x - span / 2 + px / zoom);
        const sy = Math.round(corner.y - span / 2 + py / zoom);
        const o = (py * size + px) * 4;
        if (sx < 0 || sy < 0 || sx >= rotated.width || sy >= rotated.height) {
          image.data[o] = 240;
          image.data[o + 1] = 243;
          image.data[o + 2] = 242;
          image.data[o + 3] = 255;
          continue;
        }
        const si = (sy * rotated.width + sx) * 4;
        image.data[o] = rotated.rgba[si];
        image.data[o + 1] = rotated.rgba[si + 1];
        image.data[o + 2] = rotated.rgba[si + 2];
        image.data[o + 3] = rotated.rgba[si + 3];
      }
    }
    ctx.putImageData(image, 0, 0);
    ctx.strokeStyle = "#fe3063";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();
  }, [dragIndex, rotated, corners]);

  function canvasPoint(e: React.PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    const img = rotated!;
    return {
      x: Math.max(
        0,
        Math.min(img.width - 1, ((e.clientX - r.left) / r.width) * img.width),
      ),
      y: Math.max(
        0,
        Math.min(img.height - 1, ((e.clientY - r.top) / r.height) * img.height),
      ),
      rightBottom:
        e.clientX > r.left + r.width / 2 &&
        e.clientY > r.top + r.height / 2,
      rect: r,
    };
  }

  function pointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!rotated || !corners || e.button !== 0) return;
    const { x, y, rightBottom, rect } = canvasPoint(e);
    const scale = rotated.width / Math.max(1, rect.width);
    const hit = 26 * scale;
    let best = -1,
      bestD = Infinity;
    corners.forEach((p, i) => {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0 || bestD > hit) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = best;
    setDragIndex(best);
    setLoupeAt(rightBottom ? "TL" : "BR");
  }

  function pointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (dragRef.current === null || !rotated || !corners) return;
    const { x, y, rightBottom } = canvasPoint(e);
    const index = dragRef.current;
    setCorners((prev) => {
      if (!prev) return prev;
      const next = [...prev] as WarpQuad;
      next[index] = { x, y };
      return next;
    });
    setLoupeAt(rightBottom ? "TL" : "BR");
  }

  function pointerUp() {
    dragRef.current = null;
    setDragIndex(null);
  }

  function rotate() {
    if (!rotated || !corners) return;
    setCorners(rotateQuadClockwise(corners, rotated.height));
    setRotationSteps((v) => (v + 1) % 4);
  }

  function reset() {
    if (!rotated) return;
    setCorners(defaultQuadCorners(rotated.width, rotated.height));
  }

  function confirm() {
    if (!valid || !rotated || !corners || working) return;
    setWorking(true);
    setError("");
    setTimeout(() => {
      try {
        const out = rectifyQuadRgba(
          rotated.rgba,
          rotated.width,
          rotated.height,
          w,
          h,
          corners as QuadCorners,
        );
        const canvas = document.createElement("canvas");
        canvas.width = out.width;
        canvas.height = out.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw Error("canvas");
        ctx.putImageData(
          new ImageData(
            new Uint8ClampedArray(out.rgba),
            out.width,
            out.height,
          ),
          0,
          0,
        );
        const url = canvas.toDataURL("image/png");
        if (memoryKey)
          rememberRefWarp(memoryKey, {
            rawUrl: baseUrl,
            warpedUrl: url,
            corners: [...corners] as WarpQuad,
            rotationSteps,
          });
        onApply(url);
      } catch (e) {
        setError((e as Error).message || "拉正失败，请调整四角后重试");
        setWorking(false);
      }
    }, 0);
  }

  return (
    <Popup title="四角透视拉正" close={close}>
      <div className="uxWarp5">
        <p>
          拖动四个角点贴合垫图的豆阵边缘；参考网格会按当前 {w} × {h}{" "}
          格显示，确认后生成与画布同比例的正交底图。
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="uxWarpStage5">
          {rotated ? (
            <>
              <canvas
                ref={displayRef}
                className="uxWarpCanvas5"
                aria-label="四角透视拉正画布"
                onPointerDown={pointerDown}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerUp}
                onLostPointerCapture={pointerUp}
              />
              {dragIndex !== null && (
                <canvas
                  ref={loupeRef}
                  className={
                    "uxWarpLoupe5 " +
                    (loupeAt === "TL" ? "uxWarpLoupeTL5" : "uxWarpLoupeBR5")
                  }
                  aria-label="6 倍放大镜"
                />
              )}
            </>
          ) : (
            <span>{error ? "图片读取失败" : "正在读取图片…"}</span>
          )}
        </div>
        {corners && !valid && (
          <p role="alert">
            四个角点顺序有误或发生交叉，请按左上、右上、右下、左下展开为凸四边形
          </p>
        )}
        <div className="flow5">
          <button type="button" onClick={rotate} disabled={!rotated}>
            顺时针旋转 90°
          </button>
          <button type="button" onClick={reset} disabled={!rotated}>
            重置四角
          </button>
          <button
            type="button"
            className="solid5"
            disabled={!valid || working}
            onClick={confirm}
          >
            {working ? "正在拉正…" : "确认拉正"}
          </button>
        </div>
        <small>
          原始未拉正图片仅保存在当前会话内存中，不会写入本机数据库或导出文件。
        </small>
      </div>
    </Popup>
  );
}
