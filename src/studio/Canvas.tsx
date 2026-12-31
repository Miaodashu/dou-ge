import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Pencil,
  Eraser,
  Pipette,
  PaintBucket,
  Replace,
  Minus,
  RectangleHorizontal,
  Circle,
  Scan,
  Hand,
  Undo2,
  Redo2,
  Maximize,
  Plus,
  PanelRight,
  PanelLeft,
  Eye,
  Layers,
  Palette,
  History,
  Settings2,
  Sparkles,
} from "lucide-react";
import {
  colors,
  codes,
  colorNamesZh,
  colorCalibrated,
  stats,
} from "../render/render";
import { paintBeads, paintGrid } from "./canvas-layers";
import {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CORE_PALETTE_COUNT,
  isSpecialOpticalPaletteId,
  paletteIdsForCatalog,
} from "../algorithm/color";
import {
  matchReferenceColorToPalette,
  sampleRefCellRgb,
} from "../algorithm/ref-picker";
import { loadImage } from "./image-io";
import { structure } from "../algorithm/structure";
import { pairs } from "../algorithm/smart";
import {
  CATEGORIES,
  candidate,
  changed as countChanged,
  type Category,
} from "../algorithm/quality";
import { retouch } from "../algorithm/retouch";
import {
  type Work,
  imageFile,
  layer,
  revise,
  bulkReplace,
  stockKey,
  stockedPaletteIds,
  pitch,
  beadCount,
} from "./model";
import { pickFile, Range, Chip, Preview, Popup, type Desk } from "./common";
import { box, draw, move } from "./draw";
import {
  RefQuadWarp,
  forgetRefWarp,
  hasRefWarpBackup,
  recallRefWarp,
} from "./RefQuadWarp";
import "./workbench-ux.css";
const tools = [
  ["画笔", Pencil],
  ["橡皮", Eraser],
  ["吸管", Pipette],
  ["填充", PaintBucket],
  ["换色", Replace],
  ["直线", Minus],
  ["矩形", RectangleHorizontal],
  ["椭圆", Circle],
  ["框选", Scan],
  ["平移", Hand],
] as const;
const panels = [
  ["色板", Palette],
  ["垫图", Layers],
  ["精修", Sparkles],
  ["历史", History],
  ["显示", Settings2],
] as const;
type Pt = { x: number; y: number };
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const center = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const fit = { x: 0, y: 0, z: 1 };

export function rulerStep(cellPx: number) {
  if (!(cellPx > 0) || !Number.isFinite(cellPx)) return 10;
  if (cellPx >= 22) return 1;
  if (cellPx >= 5.6) return 5;
  let step = 10;
  while (step * cellPx < 28) step += 10;
  return step;
}

export function rulerLabels(count: number, cellPx: number) {
  if (count <= 0) return [];
  const step = rulerStep(cellPx);
  if (step === 1) return Array.from({ length: count }, (_, i) => i);
  const out: number[] = [];
  for (let i = 0; i < count; i += step) out.push(i);
  const last = count - 1,
    prev = out[out.length - 1];
  if (last > prev && (last - prev) * cellPx >= 22) out.push(last);
  return out;
}

function drawRulerAxis(
  ctx: CanvasRenderingContext2D,
  axis: "x" | "y",
  cw: number,
  ch: number,
  origin: number,
  length: number,
  count: number,
  active: number,
) {
  const cellPx = length / count;
  if (!(cellPx > 0)) return;
  const span = axis === "x" ? cw : ch,
    thickness = axis === "x" ? ch : cw;
  if (active >= 0 && active < count) {
    const a0 = origin + active * cellPx;
    ctx.fillStyle = "rgba(34,92,204,0.16)";
    if (axis === "x") ctx.fillRect(a0, 0, cellPx, thickness);
    else ctx.fillRect(0, a0, thickness, cellPx);
  }
  for (let i = 0; i <= count; i++) {
    const p = origin + i * cellPx;
    if (p < -2 || p > span + 2) continue;
    const major = i % 5 === 0,
      tick = Math.min(thickness, major ? 8 : 4);
    ctx.fillStyle = major ? "#52627a" : "#9aa8b6";
    if (axis === "x") ctx.fillRect(p - 0.5, thickness - tick, 1, tick);
    else ctx.fillRect(thickness - tick, p - 0.5, tick, 1);
  }
  const labels = rulerLabels(count, cellPx);
  ctx.font = (thickness < 20 ? 9 : 10) + "px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#42516b";
  for (const i of labels) {
    const mid = origin + (i + 0.5) * cellPx;
    if (mid < 4 || mid > span - 4) continue;
    const text = String(i + 1);
    if (axis === "x") ctx.fillText(text, mid, thickness / 2 - 2);
    else ctx.fillText(text, thickness / 2, mid);
  }
}
type Session = {
  a: number;
  last: number;
  value: number[];
  start: Pt;
  view: typeof fit;
  pinch?: number;
  cancel?: boolean;
};
export function Canvas({
  db,
  p,
  update,
  notify,
  retake,
  beforeRescan,
}: Desk & { retake: () => void; beforeRescan?: Work }) {
  const { w, h } = p.cfg,
    l = p.layer;
  const [tool, T] = useState("画笔"),
    [panel, P] = useState(() =>
      window.innerWidth <= 710
        ? ""
        : p.origin === "垫图描绘" || p.origin === "实拍还原"
          ? "垫图"
          : "色板",
    ),
    [hide, H] = useState(false);
  const [color, C] = useState(codes.indexOf("H7")),
    [recent, U] = useState<number[]>([]),
    [query, Q] = useState(""),
    [view, V] = useState(fit),
    [lines, L] = useState(true),
    [labels, A] = useState(false),
    [original, O] = useState(false),
    [peek, E] = useState(false),
    [compare, B] = useState(false),
    [marks, M] = useState(false),
    [tuneCat, setTuneCat] = useState<Category>("动漫"),
    [cleanStrength, setCleanStrength] = useState(55),
    [offset, setOffset] = useState({ dx: "1", dy: "0" }),
    [rulers, setRulers] = useState(true),
    [hoverCell, setHoverCell] = useState<Pt | null>(null),
    [warpOpen, setWarpOpen] = useState(false),
    [pipetteMode, setPipetteMode] = useState<"smart" | "ref" | "grid">("smart"),
    [refStockOnly, setRefStockOnly] = useState(false),
    [refSample, setRefSample] = useState<{
      cellIndex: number;
      rgb: [number, number, number];
      hex: string;
    } | null>(null),
    [refPixels, setRefPixels] = useState<{
      rgba: Uint8ClampedArray;
      width: number;
      height: number;
    } | null>(null);
  const [draft, D] = useState<number[]>(),
    [selection, S] = useState<ReturnType<typeof box>>(),
    [pending, F] = useState<ReturnType<typeof move>>();
  type EditFrame = Pick<
    Work,
    | "grid"
    | "scanLimit"
    | "catalogVersion"
    | "scanLocks"
    | "scanFlags"
    | "scanAppearance"
    | "scanOcclusion"
  > & { rescan?: Work };
  const frameOf = ({
    grid,
    scanLimit,
    catalogVersion,
    scanLocks,
    scanFlags,
    scanAppearance,
    scanOcclusion,
  }: EditFrame) => ({
    grid,
    scanLimit,
    catalogVersion,
    scanLocks,
    scanFlags,
    scanAppearance,
    scanOcclusion,
  });
  const undo = useRef<EditFrame[]>(
      beforeRescan ? [{ ...frameOf(beforeRescan), rescan: beforeRescan }] : [],
    ),
    redo = useRef<EditFrame[]>([]);
  const live = useRef<Work | null>(p);
  live.current = p;
  const refRequest = useRef(0);
  useEffect(
    () => () => {
      live.current = null;
    },
    [],
  );
  const board = useRef<HTMLDivElement>(null),
    viewport = useRef<HTMLDivElement>(null),
    beadLayer = useRef<HTMLCanvasElement>(null),
    gridLayer = useRef<HTMLCanvasElement>(null),
    rulerTop = useRef<HTMLCanvasElement>(null),
    rulerLeft = useRef<HTMLCanvasElement>(null),
    drawRulersRef = useRef<() => void>(() => {}),
    points = useRef(new Map<number, Pt>()),
    gesture = useRef<Session>(undefined);
  const [simulate, setSimulate] = useState(true);
  const source =
    p.scanOriginal?.w === w && p.scanOriginal.h === h
      ? p.scanOriginal
      : undefined;
  const g = original ? (source?.grid ?? p.original) : draft || p.grid;
  const usage = useMemo(() => stats(g), [g]),
    risk = useMemo(
      () => (p.cfg.mini ? structure(g, w) : null),
      [p.cfg.mini, g, w],
    ),
    visibleRisk = marks ? risk : null;

  useEffect(() => {
    setRefSample(null);
    if (!p.ref) {
      setRefPixels(null);
      return;
    }
    setRefPixels(null);
    let cancelled = false;
    loadImage(p.ref)
      .then((img) => {
        if (cancelled) return;
        const maxEdge = 1536;
        const s = Math.min(1, maxEdge / Math.max(1, img.width, img.height));
        const iw = Math.max(1, Math.round(img.width * s));
        const ih = Math.max(1, Math.round(img.height * s));
        const c = document.createElement("canvas");
        c.width = iw;
        c.height = ih;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, iw, ih);
        setRefPixels({
          rgba: new Uint8ClampedArray(ctx.getImageData(0, 0, iw, ih).data),
          width: iw,
          height: ih,
        });
      })
      .catch(() => {
        if (!cancelled) setRefPixels(null);
      });
    return () => {
      cancelled = true;
    };
  }, [p.ref]);
  const stockedIds = useMemo(
    () => stockedPaletteIds(db.stock, p.spec),
    [db.stock, p.spec],
  );
  // The reference image uses CSS transforms. Only the rulers track hover.
  useEffect(() => {
    const a = original ? source?.scanAppearance : p.scanAppearance;
    const fills =
      simulate && a
        ? a.groups.map((v, i) =>
            original || g[i] === p.grid[i] ? (a.swatches[v] ?? "") : "",
          )
        : undefined;
    if (beadLayer.current)
      paintBeads(beadLayer.current, w, h, g, labels, fills);
  }, [w, h, g, labels, p.scanAppearance, p.grid, simulate, original, source]);
  useEffect(() => {
    if (gridLayer.current)
      paintGrid(gridLayer.current, w, h, lines, selection, visibleRisk);
  }, [w, h, lines, selection, visibleRisk]);

  const base = !!p.ref && !l.locked && l.visible;
  function paint(next: number[]) {
    if (
      !p.history.some((h) => h.grid === next) &&
      next.every((id, i) => id === p.grid[i])
    )
      return;
    const needs291 =
      (p.catalogVersion === CATALOG_MARD_221 ||
        p.catalogVersion === CATALOG_MARD_249) &&
      next.some((id) => isSpecialOpticalPaletteId(id));
    const needs249 =
      !needs291 &&
      p.catalogVersion === CATALOG_MARD_221 &&
      next.some((id) => id >= CORE_PALETTE_COUNT);
    if (needs291 && !confirm("本次操作需要切换到 291 色卡，确认切换？")) return;
    if (needs249 && !confirm("本次操作需要切换到 249 实色卡，确认切换？"))
      return;
    const changedLocks = p.scanLocks?.filter((f) => next[f.i] !== f.id).length;
    if (
      changedLocks &&
      !confirm(`将改写并解除 ${changedLocks} 格校准锁，确认继续？`)
    )
      return;
    undo.current = [...undo.current.slice(-49), frameOf(p)];
    redo.current = [];
    update(revise(p, next));
    O(false);
  }
  function history(back: boolean) {
    const from = back ? undo : redo,
      to = back ? redo : undo,
      next = from.current.pop();
    if (next) {
      if (next.rescan) {
        if (next.rescan.id !== p.id || next.rescan.batch !== p.batch) return;
        to.current.push({ ...frameOf(p), rescan: p });
        update({ ...next.rescan, fingerprint: p.fingerprint });
      } else {
        to.current.push(frameOf(p));
        update({ ...revise(p, next.grid), ...next });
      }
      O(false);
    }
  }
  function changeLayer(a: Partial<typeof l>) {
    if ("x" in a || "y" in a || "scale" in a || "angle" in a) {
      setRefSample(null);
    }
    update({ ...p, layer: { ...l, ...a } });
  }
  function pick(id: number) {
    if (window.innerWidth <= 710) P("");
    C(id);
    U([id, ...recent.filter((i) => i !== id)].slice(0, 10));
    if (["吸管", "橡皮", "平移"].includes(tool)) T("画笔");
    O(false);
  }
  function cell(e: React.PointerEvent) {
    const r = board.current!.getBoundingClientRect();
    const x = Math.min(
      w - 1,
      Math.max(0, Math.floor(((e.clientX - r.left) * w) / r.width)),
    );
    const y = Math.min(
      h - 1,
      Math.max(0, Math.floor(((e.clientY - r.top) * h) / r.height)),
    );
    return y * w + x;
  }
  function pointerCell(e: React.PointerEvent): Pt | null {
    const bd = board.current;
    if (!bd) return null;
    const r = bd.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const fx = ((e.clientX - r.left) / r.width) * w,
      fy = ((e.clientY - r.top) / r.height) * h;
    if (fx < 0 || fy < 0 || fx >= w || fy >= h) return null;
    return { x: Math.floor(fx), y: Math.floor(fy) };
  }
  function updateHover(next: Pt | null) {
    setHoverCell((prev) =>
      prev?.x === next?.x && prev?.y === next?.y ? prev : next,
    );
  }
  function drawRulers() {
    if (!rulers) return;
    const vp = viewport.current,
      bd = board.current;
    if (!vp || !bd) return;
    const br = bd.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const top = rulerTop.current;
    if (top) {
      const tr = top.getBoundingClientRect();
      const cw = Math.max(1, Math.round(tr.width)),
        ch = Math.max(1, Math.round(tr.height));
      if (
        top.width !== Math.round(cw * dpr) ||
        top.height !== Math.round(ch * dpr)
      ) {
        top.width = Math.round(cw * dpr);
        top.height = Math.round(ch * dpr);
      }
      const ctx = top.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cw, ch);
        drawRulerAxis(
          ctx,
          "x",
          cw,
          ch,
          br.left - tr.left,
          br.width,
          w,
          hoverCell ? hoverCell.x : -1,
        );
      }
    }
    const left = rulerLeft.current;
    if (left) {
      const lr = left.getBoundingClientRect();
      const cw = Math.max(1, Math.round(lr.width)),
        ch = Math.max(1, Math.round(lr.height));
      if (
        left.width !== Math.round(cw * dpr) ||
        left.height !== Math.round(ch * dpr)
      ) {
        left.width = Math.round(cw * dpr);
        left.height = Math.round(ch * dpr);
      }
      const ctx = left.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cw, ch);
        drawRulerAxis(
          ctx,
          "y",
          cw,
          ch,
          br.top - lr.top,
          br.height,
          h,
          hoverCell ? hoverCell.y : -1,
        );
      }
    }
  }
  drawRulersRef.current = drawRulers;
  useEffect(() => {
    drawRulers();
  });
  useEffect(() => {
    if (!rulers) return;
    const redraw = () => drawRulersRef.current();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(redraw);
      if (viewport.current) ro.observe(viewport.current);
      if (board.current) ro.observe(board.current);
    }
    window.addEventListener("resize", redraw);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", redraw);
    };
  }, [rulers]);
  function start(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = { x: e.clientX, y: e.clientY },
      ps = points.current;
    ps.set(e.pointerId, pt);
    const a = cell(e),
      [one, two] = [...ps.values()];
    const hover = pointerCell(e);
    if (hover) updateHover(hover);
    gesture.current = { a, last: a, start: pt, view, value: p.grid };
    if (ps.size > 1) {
      const s = gesture.current;
      s.start = center(one, two);
      s.pinch = Math.max(1, dist(one, two));
      D(undefined);
      S(undefined);
      return;
    }
    if (
      !e.nativeEvent.composedPath().includes(board.current!) ||
      (tool === "平移" && !base) ||
      original
    ) {
      gesture.current.cancel = true;
      return;
    }
    if (!base) drag(e);
  }
  function drag(e: React.PointerEvent) {
    const s = gesture.current,
      ps = points.current;
    if (!s) {
      if (e.pointerType === "mouse") updateHover(pointerCell(e));
      return;
    }
    if (!ps.has(e.pointerId)) return;
    const hover = pointerCell(e);
    if (hover) updateHover(hover);
    const pt = { x: e.clientX, y: e.clientY };
    ps.set(e.pointerId, pt);
    const [one, two] = [...ps.values()];
    if (s.pinch && !two) return;
    const mid = two ? center(one, two) : pt,
      dx = mid.x - s.start.x,
      dy = mid.y - s.start.y;
    if (s.pinch || s.cancel) {
      const z = s.pinch
        ? Math.min(12, Math.max(0.5, (s.view.z * dist(one, two)) / s.pinch))
        : s.view.z;
      const rect = e.currentTarget.getBoundingClientRect();
      V({
        z,
        x:
          s.view.x +
          dx +
          (1 - z / s.view.z) *
            (s.start.x - rect.left - rect.width / 2 - s.view.x),
        y:
          s.view.y +
          dy +
          (1 - z / s.view.z) *
            (s.start.y - rect.top - rect.height / 2 - s.view.y),
      });
      return;
    }
    if (base) {
      const r = board.current!.getBoundingClientRect();
      D(undefined);
      const el = board.current!.querySelector("img")!;
      el.style.translate =
        l.x + (dx / r.width) * 100 + "% " + (l.y + (dy / r.height) * 100) + "%";
      return;
    }
    const b = cell(e);
    if (tool === "框选") S(box(w, s.a, b));
    else if (tool !== "吸管") {
      const free = tool === "画笔" || tool === "橡皮";
      s.value = draw(
        free ? s.value : p.grid,
        w,
        free ? s.last : s.a,
        b,
        color,
        tool,
      );
      D(s.value);
    }
    s.last = b;
  }
  function end(e: React.PointerEvent, cancel = false) {
    const s = gesture.current;
    if (!points.current.delete(e.pointerId) || !s) return;
    if (points.current.size) {
      s.cancel = true;
      return;
    }
    gesture.current = undefined;
    D(undefined);
    if (s.pinch || s.cancel || cancel) {
      const im = board.current?.querySelector("img");
      if (im) im.style.translate = l.x + "% " + l.y + "%";
      return;
    }
    if (base) {
      const r = board.current!.getBoundingClientRect();
      changeLayer({
        x: l.x + ((e.clientX - s.start.x) / r.width) * 100,
        y: l.y + ((e.clientY - s.start.y) / r.height) * 100,
      });
      return;
    }
    if (tool === "吸管") {
      const sampleFromRef =
        !!p.ref &&
        !!refPixels &&
        (pipetteMode === "ref" ||
          (pipetteMode === "smart" && (e.altKey || g[s.a] < 0)));
      if (sampleFromRef && refPixels) {
        const sampled = sampleRefCellRgb({
          rgba: refPixels.rgba,
          imgWidth: refPixels.width,
          imgHeight: refPixels.height,
          cols: w,
          rows: h,
          cellX: s.a % w,
          cellY: Math.floor(s.a / w),
          layer: l,
        });
        if (sampled) {
          setRefSample({
            cellIndex: s.a,
            rgb: sampled.rgb,
            hex: sampled.hex,
          });
          const matched = matchReferenceColorToPalette({
            rgb: sampled.rgb,
            topK: 5,
            includeExtended: p.catalogVersion !== CATALOG_MARD_221,
            allowedIds:
              p.catalogVersion === CATALOG_MARD_249
                ? paletteIdsForCatalog(CATALOG_MARD_249)
                : undefined,
            stockOnly: refStockOnly && stockedIds.length > 0,
            stock: db.stock,
            spec: p.spec,
          });
          if (matched.best) {
            const nextId = matched.best.id;
            C(nextId);
            U([nextId, ...recent.filter((i) => i !== nextId)].slice(0, 10));
            if (pipetteMode === "smart" && !e.altKey) T("画笔");
          }
        }
        return;
      }
      if (g[s.a] >= 0) pick(g[s.a]);
      return;
    }
    if (tool !== "框选") paint(s.value);
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        (e.target as HTMLElement)?.matches("input,textarea,select") ||
        document.querySelector("dialog[open]")
      )
        return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        history(!e.shiftKey);
      }
      if (e.key === "0") V(fit);
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !points.current.size) {
        const hotkey: Record<string, string> = {
          b: "画笔",
          e: "橡皮",
          i: "吸管",
          g: "填充",
          h: "平移",
          l: "直线",
          m: "框选",
        };
        const action = hotkey[e.key.toLowerCase()];
        if (action) {
          T(action);
          S(undefined);
          O(false);
          if (base) changeLayer({ locked: true });
        }
        if (e.key === "+" || e.key === "=") step(view.z * 1.3);
        if (e.key === "-") step(view.z / 1.3);
      }
      if (e.key === "Escape") {
        S(undefined);
        B(false);
        if (window.innerWidth <= 710 && panel) {
          P("");
          document
            .querySelector<HTMLButtonElement>(
              '[aria-controls="canvas-inspector5"]',
            )
            ?.focus();
        }
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const step = (z: number) => V({ ...view, z: Math.min(12, Math.max(0.5, z)) });
  const swatches = (ids: number[]) => (
    <div className="colors5">
      {ids.map((id) => (
        <button
          title={
            codes[id] +
            " " +
            colorNamesZh[id] +
            (!colorCalibrated[id] ? "（社区参考色值）" : "") +
            " · 库存 " +
            (db.stock[stockKey(p.spec, id)] ?? "未盘点")
          }
          key={id}
          aria-pressed={color === id}
          onClick={() => pick(id)}
        >
          <span style={{ background: colors[id] }} />
          {codes[id]}
        </button>
      ))}
    </div>
  );
  const refWarpBackup = hasRefWarpBackup(p.id, p.ref);
  const warpSource = refWarpBackup
    ? p.ref!
    : p.origin === "垫图描绘" && p.source
      ? p.source
      : p.ref;
  const refPanel = (
    <>
      <button
        className="line5"
        onClick={() =>
          pickFile(async (f) => {
            const seq = ++refRequest.current,
              url = await imageFile(f);
            const v = live.current;
            if (
              !v ||
              v.id !== p.id ||
              seq !== refRequest.current ||
              v.ref !== p.ref
            )
              return;
            forgetRefWarp(v.id);
            update({
              ...v,
              ref: url,
              source: v.origin === "垫图描绘" ? undefined : v.source,
              keep: false,
              layer: v.ref
                ? layer()
                : { ...v.layer, locked: true, visible: true },
            });
          }, notify)
        }
      >
        {p.ref ? "更换垫图" : "关联垫图"}
      </button>
      {p.ref && (
        <button
          type="button"
          className="line5"
          onClick={() => setWarpOpen(true)}
        >
          四角透视拉正
        </button>
      )}
      {refWarpBackup && (
        <button
          type="button"
          className="line5"
          onClick={() => {
            const entry = recallRefWarp(p.id);
            if (!entry) return;
            const v = live.current ?? p;
            update({
              ...v,
              ref: entry.rawUrl,
              layer: { ...layer(), visible: true, locked: true },
            });
          }}
        >
          还原未拉正原图
        </button>
      )}
      {!p.ref && (
        <Range
          label="豆稿不透明度"
          v={l.beads}
          on={(beads) => changeLayer({ beads })}
        />
      )}
      {p.ref && (
        <>
          <div className="flow5">
            <button
              aria-pressed={l.visible}
              onClick={() => changeLayer({ visible: !l.visible })}
            >
              {l.visible ? "显示中" : "已隐藏"}
            </button>
            <button
              aria-pressed={l.locked}
              onClick={() => changeLayer({ locked: !l.locked })}
            >
              {l.locked ? "底图已锁定" : "拖动定位中"}
            </button>
          </div>
          <Range
            label="底图不透明度"
            v={l.alpha}
            on={(alpha) => changeLayer({ alpha })}
          />
          <Range
            label="豆稿不透明度"
            v={l.beads}
            on={(beads) => changeLayer({ beads })}
          />
          <Range
            label="缩放"
            min={10}
            max={400}
            v={Math.round(l.scale * 100)}
            on={(v) => changeLayer({ scale: v / 100 })}
          />
          <Range
            label="旋转"
            unit="°"
            min={-180}
            max={180}
            v={l.angle}
            on={(angle) => changeLayer({ angle })}
          />
          <div className="flow5">
            <button onClick={() => changeLayer({ x: 0, y: 0 })}>居中</button>
            <button onClick={() => changeLayer(layer())}>复位</button>
          </div>
          <label>
            <input
              type="checkbox"
              checked={p.keep}
              onChange={() => update({ ...p, keep: !p.keep })}
            />{" "}
            本机保留原图与垫图
          </label>
          <small>
            解锁后可拖动定位。参考层不计入导出。
            {!p.keep && "关闭或刷新后需重新关联。"}
          </small>
        </>
      )}
    </>
  );
  return (
    <div className="canvas5">
      <div className="tools5">
        <button aria-label="折叠工具" onClick={() => H(!hide)}>
          <PanelLeft />
        </button>
        {!hide &&
          tools.map(([name, Icon]) => (
            <button
              aria-label={name}
              key={name}
              title={name}
              aria-pressed={tool === name}
              onClick={() => {
                if (window.innerWidth <= 710) P("");
                T(name);
                O(false);
                S(undefined);
                if (base) changeLayer({ locked: true });
              }}
            >
              <Icon />
            </button>
          ))}
      </div>
      <div className="middle5">
        <div className="strip5">
          <button
            aria-label="撤销"
            disabled={!undo.current.length}
            onClick={() => history(true)}
          >
            <Undo2 />
          </button>
          <button
            aria-label="重做"
            disabled={!redo.current.length}
            onClick={() => history(false)}
          >
            <Redo2 />
          </button>
          <button
            onClick={() => {
              S(undefined);
              O(!original);
            }}
            aria-pressed={original}
          >
            {original
              ? "返回修图"
              : p.scanOriginal && !source
                ? "采纳稿"
                : "原稿"}
          </button>
          {p.ref && (
            <>
              <button
                aria-label="按住看底图"
                onKeyDown={(e) => {
                  if (e.key === " " || e.key === "Enter") E(true);
                }}
                onKeyUp={() => E(false)}
                onBlur={() => E(false)}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  E(true);
                }}
                onLostPointerCapture={() => E(false)}
              >
                <Eye />
                底图
              </button>
              <button aria-pressed={compare} onClick={() => B(!compare)}>
                对照
              </button>
            </>
          )}
          <button aria-pressed={lines} onClick={() => L(!lines)}>
            网格
          </button>
          <button
            onClick={() => P(panel ? "" : "色板")}
            aria-label="切换侧栏"
            aria-expanded={!!panel}
            aria-controls={panel ? "canvas-inspector5" : undefined}
          >
            <PanelRight />
          </button>
        </div>
        <div className="workspace5">
          {compare && p.ref && <img className="compare5" src={p.ref} />}
          <div
            ref={viewport}
            className={"viewport5" + (rulers ? " uxRulersOn5" : "")}
            onPointerDown={start}
            onPointerMove={drag}
            onPointerUp={(e) => end(e)}
            onPointerCancel={(e) => end(e, true)}
            onLostPointerCapture={(e) => end(e, true)}
            onPointerLeave={(e) => {
              if (e.pointerType === "mouse" && !points.current.size)
                updateHover(null);
            }}
            onWheel={(e) => step(view.z * (e.deltaY < 0 ? 1.12 : 0.9))}
          >
            {rulers && (
              <>
                <span className="uxRulerCorner5" aria-hidden="true" />
                <canvas
                  ref={rulerTop}
                  className="uxRuler5 uxRulerTop5"
                  aria-label="列坐标标尺"
                />
                <canvas
                  ref={rulerLeft}
                  className="uxRuler5 uxRulerLeft5"
                  aria-label="行坐标标尺"
                />
              </>
            )}
            <div
              ref={board}
              className="paint5 check5"
              style={{
                width: "min(92cqw, " + (92 * w) / h + "cqh)",
                aspectRatio: w + "/" + h,
                transform:
                  "translate(" +
                  view.x +
                  "px," +
                  view.y +
                  "px) scale(" +
                  view.z +
                  ")",
              }}
            >
              {p.ref && (
                <img
                  draggable={false}
                  src={p.ref}
                  style={{
                    opacity: peek ? 1 : l.visible ? l.alpha / 100 : 0,
                    translate: l.x + "% " + l.y + "%",
                    transform:
                      "rotate(" + l.angle + "deg) scale(" + l.scale + ")",
                  }}
                />
              )}
              <canvas
                aria-label="绘制豆稿"
                style={{ opacity: peek ? 0 : l.beads / 100 }}
                ref={beadLayer}
              />
              <canvas style={{ opacity: peek ? 0 : 1 }} ref={gridLayer} />
            </div>
          </div>
        </div>
        {selection && (
          <div className="strip5">
            <label>
              水平
              <input
                aria-label="水平偏移"
                type="number"
                step={1}
                value={offset.dx}
                onChange={(e) =>
                  setOffset((v) => ({ ...v, dx: e.target.value }))
                }
                style={{ width: 52 }}
              />
            </label>
            <label>
              垂直
              <input
                aria-label="垂直偏移"
                type="number"
                step={1}
                value={offset.dy}
                onChange={(e) =>
                  setOffset((v) => ({ ...v, dy: e.target.value }))
                }
                style={{ width: 52 }}
              />
            </label>
            {["移动选区", "复制", "水平翻转", "垂直翻转"].map((t) => (
              <button
                key={t}
                onClick={() => {
                  let dx = 0,
                    dy = 0;
                  if (t === "移动选区" || t === "复制") {
                    if (!offset.dx.trim() || !offset.dy.trim())
                      return notify("请输入两个整数");
                    dx = Number(offset.dx);
                    dy = Number(offset.dy);
                    if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy))
                      return notify("请输入两个整数");
                  }
                  F(move(g, w, selection, dx, dy, t));
                }}
              >
                {t}
              </button>
            ))}
            <button
              onClick={() => {
                const area = {
                  x: selection.x,
                  y: selection.y,
                  width: selection.r - selection.x + 1,
                  height: selection.d - selection.y + 1,
                };
                const next = retouch(p.grid, w, area, {
                  kind: "净化杂色",
                  strength: cleanStrength,
                });
                const n = countChanged(p.grid, next);
                if (!n) return notify("选区内没有需要净化的孤立杂色");
                paint(next);
                notify(`已净化选区 ${n} 颗孤立杂色`);
              }}
            >
              净化杂色
            </button>
            <button onClick={() => S(undefined)}>取消框选</button>
          </div>
        )}
        {pending && (
          <Popup
            title={pending.clipped ? "选区超出画布，将被裁切" : "确认选区变换"}
            close={() => F(undefined)}
          >
            <Preview g={pending.next} w={w} />
            <button
              className="solid5"
              onClick={() => {
                paint(pending.next);
                F(undefined);
                S(undefined);
              }}
            >
              应用
            </button>
          </Popup>
        )}
        {p.ref && (tool === "吸管" || refSample) && (
          <div
            className="strip5 uxRefPicker5"
            role="region"
            aria-label="参考图取色匹配"
          >
            <div className="uxRefModes5" role="group" aria-label="吸管取色源">
              {(
                [
                  ["smart", "智能"],
                  ["ref", "吸参考图"],
                  ["grid", "吸豆稿"],
                ] as const
              ).map(([mKey, mLabel]) => (
                <button
                  key={mKey}
                  type="button"
                  aria-pressed={pipetteMode === mKey}
                  onClick={() => setPipetteMode(mKey)}
                >
                  {mLabel}
                </button>
              ))}
            </div>
            {stockedIds.length > 0 && (
              <label className="uxRefStockToggle5">
                <input
                  type="checkbox"
                  checked={refStockOnly}
                  onChange={(e) => {
                    const nextOnly = e.target.checked;
                    setRefStockOnly(nextOnly);
                    if (refSample) {
                      const matched = matchReferenceColorToPalette({
                        rgb: refSample.rgb,
                        topK: 5,
                        includeExtended: p.catalogVersion !== CATALOG_MARD_221,
                        allowedIds:
                          p.catalogVersion === CATALOG_MARD_249
                            ? paletteIdsForCatalog(CATALOG_MARD_249)
                            : undefined,
                        stockOnly: nextOnly && stockedIds.length > 0,
                        stock: db.stock,
                        spec: p.spec,
                      });
                      if (matched.best) C(matched.best.id);
                    }
                  }}
                />{" "}
                仅配豆仓有货
              </label>
            )}
            {refSample ? (
              (() => {
                const matched = matchReferenceColorToPalette({
                  rgb: refSample.rgb,
                  topK: 5,
                  includeExtended: p.catalogVersion !== CATALOG_MARD_221,
                  allowedIds:
                    p.catalogVersion === CATALOG_MARD_249
                      ? paletteIdsForCatalog(CATALOG_MARD_249)
                      : undefined,
                  stockOnly: refStockOnly && stockedIds.length > 0,
                  stock: db.stock,
                  spec: p.spec,
                });
                return (
                  <>
                    <span className="uxRefSwatchMeta5">
                      原色{" "}
                      <i
                        aria-hidden="true"
                        className="uxRefDot5"
                        style={{ backgroundColor: refSample.hex }}
                      />{" "}
                      {refSample.hex}
                    </span>
                    <div
                      className="uxRefMatches5"
                      role="group"
                      aria-label="相近豆色候选"
                    >
                      {matched.topMatches.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          aria-pressed={color === m.id}
                          onClick={() => pick(m.id)}
                        >
                          <i
                            aria-hidden="true"
                            className="uxRefDot5"
                            style={{ backgroundColor: m.hex }}
                          />
                          {m.code} {m.nameZh} · ΔE {m.deltaE00}
                          {m.inStock ? " 有货" : ""}
                        </button>
                      ))}
                    </div>
                    {!refStockOnly &&
                      matched.best &&
                      !matched.best.inStock &&
                      matched.bestInStock && (
                        <span className="uxRefStockSub5">
                          有货平替：{matched.bestInStock.code}{" "}
                          {matched.bestInStock.nameZh}（ΔE{" "}
                          {matched.bestInStock.deltaE00}）
                        </span>
                      )}
                    <button type="button" onClick={() => setRefSample(null)}>
                      关闭取色条
                    </button>
                  </>
                );
              })()
            ) : (
              <small>
                点击空白格或切到「吸参考图」即可采集底图颜色匹配豆色
              </small>
            )}
          </div>
        )}
        <div className="strip5">
          <b>{original ? "原稿只读" : base ? "定位底图" : tool}</b>
          {hoverCell && (
            <span className="uxCoord5">
              行 {hoverCell.y + 1} · 列 {hoverCell.x + 1}
            </span>
          )}
          <button onClick={() => P("色板")}>
            <Chip id={color} />
          </button>
          <button aria-label="缩小" onClick={() => step(view.z / 1.3)}>
            <Minus />
          </button>
          <button onClick={() => V(fit)}>
            <Maximize />
            {Math.round(view.z * 100)}%
          </button>
          <button aria-label="放大" onClick={() => step(view.z * 1.3)}>
            <Plus />
          </button>
          {risk && (
            <button aria-pressed={marks} onClick={() => M(!marks)}>
              {risk.parts.length} 块 · {risk.weak.length} 细连接
            </button>
          )}
        </div>
      </div>
      {panel && (
        <div
          role="complementary"
          className="inspector5"
          id="canvas-inspector5"
          aria-label="画布工具面板"
        >
          <div className="strip5">
            {panels.map(([n, I]) => (
              <button
                key={n}
                aria-label={n}
                title={n}
                aria-pressed={panel === n}
                onClick={() => {
                  P(n === panel && window.innerWidth <= 710 ? "" : n);
                  if (n === "垫图" && panel !== n && p.ref && !l.visible)
                    changeLayer({ visible: true });
                }}
              >
                <I />
              </button>
            ))}
          </div>
          <div className="stack5">
            <b>
              {panel}　{w} × {h} · {beadCount(p)} 颗
            </b>
            {panel === "垫图" ? (
              refPanel
            ) : panel === "精修" ? (
              <>
                <small>
                  本地算法整理近色碎点或补齐细线，保护高光与轮廓，修改后可随时撤销。
                </small>
                <div className="flow5" role="group" aria-label="题材精修">
                  {CATEGORIES.map((c) => (
                    <button
                      key={c}
                      aria-pressed={tuneCat === c}
                      onClick={() => setTuneCat(c)}
                    >
                      {c}
                    </button>
                  ))}
                </div>
                {(() => {
                  const lockedIndices = selection
                    ? p.grid.flatMap((_, idx) => {
                        const x = idx % w,
                          y = Math.floor(idx / w);
                        const inside =
                          x >= selection.x &&
                          x <= selection.r &&
                          y >= selection.y &&
                          y <= selection.d;
                        return inside ? [] : [idx];
                      })
                    : undefined;
                  const cand = candidate(
                    p.grid,
                    w,
                    h,
                    tuneCat,
                    p.original,
                    lockedIndices,
                  );
                  const area = selection
                    ? {
                        x: selection.x,
                        y: selection.y,
                        width: selection.r - selection.x + 1,
                        height: selection.d - selection.y + 1,
                      }
                    : { x: 0, y: 0, width: w, height: h };
                  const denoised = retouch(p.grid, w, area, {
                    kind: "净化杂色",
                    strength: cleanStrength,
                  });
                  const denoiseCount = countChanged(p.grid, denoised);
                  return (
                    <>
                      <button
                        className="solid5"
                        disabled={!cand.changed}
                        onClick={() => {
                          paint(cand.grid);
                          notify(
                            `已应用「${tuneCat}」精修（优化 ${cand.changed} 格）`,
                          );
                        }}
                      >
                        {cand.changed
                          ? `应用「${tuneCat}」精修 · ${cand.changed} 格`
                          : `「${tuneCat}」当前无需调整`}
                      </button>
                      <Range
                        label="净化杂色强度"
                        min={10}
                        max={100}
                        v={cleanStrength}
                        on={setCleanStrength}
                      />
                      <button
                        className="line5"
                        disabled={!denoiseCount}
                        onClick={() => {
                          paint(denoised);
                          notify(
                            `已净化${selection ? "选区" : "全图"} ${denoiseCount} 颗孤立杂色`,
                          );
                        }}
                      >
                        {denoiseCount
                          ? `净化${selection ? "选区" : "全图"}杂色 · ${denoiseCount} 格`
                          : `${selection ? "选区" : "全图"}无孤立杂色`}
                      </button>
                      {(() => {
                        const mergePairs = pairs(p.grid, w);
                        if (!mergePairs.length) return null;
                        return (
                          <div
                            className="stack5"
                            role="group"
                            aria-label="相近杂色合并建议"
                          >
                            <small>
                              相近杂色一键合并（跳过锁格，可撤销）：
                            </small>
                            {mergePairs.map(({ from, to }) => {
                              const next = bulkReplace(p, from, to);
                              const changed = countChanged(p.grid, next);
                              return (
                                <button
                                  key={from + "-" + to}
                                  type="button"
                                  className="line5"
                                  disabled={!changed}
                                  onClick={() => {
                                    if (!changed) return;
                                    paint(next);
                                    notify(
                                      `已将 ${codes[from]} 合并到 ${codes[to]}（${changed} 格）`,
                                    );
                                  }}
                                >
                                  <Chip id={from} /> → <Chip id={to} /> 合并{" "}
                                  {changed} 格
                                </button>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </>
                  );
                })()}
              </>
            ) : panel === "历史" ? (
              <>
                <small>恢复后保留当前版本，最近 12 次修改可回看。</small>
                {p.scanOriginal && !source && (
                  <small>
                    本机原稿为 {p.scanOriginal.w} × {p.scanOriginal.h}
                    ，请在导出中切换到原稿查看。
                  </small>
                )}
                {p.history.map((item, i) => (
                  <button
                    className="version5"
                    key={i}
                    onClick={() => {
                      if (confirm("恢复到这个版本？")) paint(item.grid);
                    }}
                  >
                    <Preview w={w} g={item.grid} />
                    {new Date(item.time).toLocaleTimeString()}{" "}
                    {item.scanLimit ? `· ${item.scanLimit} 色上限` : ""}{" "}
                    {item.scanLocks?.length
                      ? `· ${item.scanLocks.length} 格校准`
                      : ""}{" "}
                    · 恢复
                  </button>
                ))}
              </>
            ) : panel === "显示" ? (
              <>
                {p.scanAppearance && (
                  <label>
                    <input
                      type="checkbox"
                      checked={simulate}
                      onChange={(e) => setSimulate(e.target.checked)}
                    />{" "}
                    模拟照片填色
                  </label>
                )}
                <label>
                  <input
                    type="checkbox"
                    checked={labels}
                    onChange={() => A(!labels)}
                  />{" "}
                  显示色号
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={rulers}
                    onChange={() => setRulers(!rulers)}
                  />{" "}
                  显示坐标标尺
                </label>
                <p>
                  约 {((w * pitch(p)) / 10).toFixed(1)} ×{" "}
                  {((h * pitch(p)) / 10).toFixed(1)} cm
                </p>
                <button className="line5" onClick={retake}>
                  {p.origin === "实拍还原"
                    ? "重新框选实拍照片"
                    : "重新取景与转图"}
                </button>
                {risk && (
                  <p>红框为分离区域，黄点为细连接。实际牢度需实拼确认。</p>
                )}
              </>
            ) : (
              <>
                <input
                  aria-label="搜索色号"
                  value={query}
                  onChange={(e) => Q(e.target.value)}
                  placeholder="搜索色号或色名，如 H7 / 青绿"
                />
                <div>
                  <Chip id={color} /> {colorNamesZh[color]}
                  　库存 {db.stock[stockKey(p.spec, color)] ?? "未盘点"}
                </div>
                {!query && (
                  <>
                    {!!recent.length && <>最近使用{swatches(recent)}</>}已用{" "}
                    {usage.length} 色{swatches(usage.map(([i]) => i))}
                  </>
                )}
                全部色卡
                {swatches(
                  codes.flatMap((c, i) => {
                    const q = query.trim();
                    if (!q) return [i];
                    return c.includes(q.toUpperCase()) ||
                      colorNamesZh[i]?.includes(q)
                      ? [i]
                      : [];
                  }),
                )}
              </>
            )}
          </div>
        </div>
      )}
      {warpOpen && p.ref && warpSource && (
        <RefQuadWarp
          src={warpSource}
          w={w}
          h={h}
          memoryKey={p.id}
          close={() => setWarpOpen(false)}
          onApply={(url) => {
            const v = live.current ?? p;
            update({
              ...v,
              ref: url,
              keep: v.keep,
              layer: {
                ...v.layer,
                x: 0,
                y: 0,
                scale: 1,
                angle: 0,
                alpha: v.layer.alpha || 65,
                visible: true,
                locked: true,
              },
            });
            setWarpOpen(false);
          }}
        />
      )}
    </div>
  );
}
