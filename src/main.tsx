import { connect, migration } from "./storage/records";
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Upload,
  Download,
  Expand,
  Grid3X3,
  FlaskConical,
  Sparkles,
  SlidersHorizontal,
  RotateCcw,
  RotateCw,
  X,
  Check,
  Palette,
  ImagePlus,
  Info,
} from "lucide-react";

import "./styles/style.css";
import {
  codes,
  colors,
  modes,
  stats,
  paint,
  type Frame,
  full,
  drawFrame,
} from "./render/render";
import { Runner, type Config } from "./algorithm/runner";
import { Center } from "./ui/Center";
import { focusFrame } from "./algorithm/pendant";
import { Quality } from "./ui/Quality";
import type { Category } from "./algorithm/quality";

const descriptions = [
  "直接取格子中心的颜色",
  "混合每格内的颜色",
  "选用每格占比最高的豆色",
  "合并深色笔画，保留浅色区域和轮廓",
  "根据邻近区域的颜色差异，增强小面积的对比细节",
  "沿四个方向检测细线，保留深色轮廓和主体色块",
  "保留原图明暗与构图，按区域平均配色。",
  "结合细线和轮廓，清理相近杂色。",
  "本地算法简化色块、重画外轮廓，不使用 AI。",
];
const sample = new URL("./assets/cat.svg", import.meta.url).href;
function Crop({
  src,
  w,
  h,
  initial,
  apply,
  close,
}: {
  src: string;
  w: number;
  h: number;
  initial: Frame;
  apply: (v: Frame) => void;
  close: () => void;
}) {
  const [frame, set] = useState(initial),
    canvas = useRef<HTMLCanvasElement>(null),
    drag = useRef<number[]>([]),
    overflow = useRef([0, 0]);
  const [image, setImage] = useState<HTMLImageElement>();
  useEffect(() => {
    const img = new Image();
    img.onload = () => setImage(img);
    img.src = src;
  }, [src]);
  useEffect(() => {
    if (canvas.current && image)
      overflow.current = drawFrame(canvas.current, image, frame);
  }, [frame, image]);
  const angle = frame.angle ?? 0;
  function rotate(degrees: number) {
    set({
      ...full,
      angle:
        degrees > 180
          ? degrees - 360
          : degrees < -180
            ? degrees + 360
            : degrees,
    });
  }
  const scale = 720 / Math.max(w, h);
  return (
    <div className="overlay" onClick={close}>
      <div
        className="modal crop"
        role="dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="row">
          <h3>
            调整取景 · {w} × {h}
          </h3>
          <button onClick={close}>
            <X />
          </button>
        </div>
        <p>旋转后自动显示全图，放大后可拖动取景。</p>
        <canvas
          className="checker"
          ref={canvas}
          width={Math.round(w * scale)}
          height={Math.round(h * scale)}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = [e.clientX, e.clientY, frame.x, frame.y];
          }}
          onPointerMove={(e) => {
            const c = e.currentTarget;
            if (!c.hasPointerCapture(e.pointerId)) return;
            const [x, y, u, v] = drag.current,
              [a, b] = overflow.current;
            const clamp = (n: number) => Math.min(1, Math.max(0, n));
            set({
              ...frame,
              x:
                a > 0
                  ? clamp(u - ((e.clientX - x) * c.width) / c.clientWidth / a)
                  : 0.5,
              y:
                b > 0
                  ? clamp(v - ((e.clientY - y) * c.height) / c.clientHeight / b)
                  : 0.5,
            });
          }}
        />
        <div className="rotate-tools">
          <button onClick={() => rotate(angle - 90)}>
            <RotateCcw />
            左转 90°
          </button>
          <button onClick={() => rotate(0)}>回正</button>
          <button onClick={() => rotate(angle + 90)}>
            <RotateCw />
            右转 90°
          </button>
        </div>
        <label className="angle">
          旋转{" "}
          <input
            aria-label="旋转角度"
            type="range"
            min="-180"
            max="180"
            step="1"
            value={angle}
            onChange={(e) => rotate(+e.target.value)}
          />
          <b>{angle}°</b>
        </label>
        <label className="angle">
          缩放 <b>{frame.zoom.toFixed(2)} ×</b>
          <input
            type="range"
            min="1"
            max="5"
            step=".05"
            value={frame.zoom}
            onChange={(e) => set({ ...frame, zoom: +e.target.value })}
          />
        </label>
        <div className="row">
          <button onClick={() => set({ ...full, angle })}>恢复全图</button>
          <button onClick={() => set({ zoom: 2, x: 0.5, y: 0, angle })}>
            上方特写
          </button>
          <button className="primary" onClick={() => apply(frame)}>
            应用取景
          </button>
        </div>
      </div>
    </div>
  );
}
function App() {
  const [storageLabel, storageStatus] = useState("连接本机数据库…");
  const [sourceFile, setFile] = useState<File>();
  useEffect(() => {
    void connect().then(() =>
      storageStatus(
        migration.online ? "本机数据库已连接" : "仅浏览器存储 · 请检查本机服务",
      ),
    );
  }, []);
  const [pendant, setPendant] = useState(false),
    [join, setJoin] = useState(true);
  const beforeMini = useRef<
    { w: number; h: number; frame: Frame; src: string } | undefined
  >(undefined);
  function leaveMini() {
    const prev = beforeMini.current;
    if (prev) {
      W(prev.w);
      H(prev.h);
      F(prev.src === src ? prev.frame : full);
      beforeMini.current = undefined;
    }
    setPendant(false);
  }
  const sourceImage = useRef<HTMLImageElement>(null);
  const [frame, F] = useState(full),
    [remove, B] = useState(true);

  const [src, setSrc] = useState(sample),
    [w, W] = useState(30),
    [h, H] = useState(30),
    [max, M] = useState(12),
    [ink, I] = useState(65),
    [outline, setOutline] = useState(true),
    [local, setLocal] = useState(false),
    [shadows, setShadows] = useState(true),
    [grid, G] = useState(false),
    [mode, setMode] = useState(7),
    [algo, setAlgo] = useState(5),
    [lab, setLab] = useState(false),
    [compare, setCompare] = useState(true),
    [dialog, D] = useState(-1),
    [error, E] = useState(""),
    [fileError, setFileError] = useState(""),
    [quality, setQuality] = useState(params.has("quality")),
    [category, setCategory] = useState<Category>("人像"),
    [results, R] = useState<number[][]>([]);
  const file = useRef<HTMLInputElement>(null);
  const selected = lab ? algo : mode,
    S = lab ? setAlgo : setMode;
  const cards = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = cards.current,
      card = box?.querySelector<HTMLElement>("article.active");
    if (box && card && compare && !lab && box.scrollWidth > box.clientWidth) {
      box.scrollLeft +=
        card.getBoundingClientRect().left -
        box.getBoundingClientRect().left -
        (box.clientWidth - card.clientWidth) / 2;
    }
  }, [mode, compare, lab]);
  const current = results[selected] || [],
    list = stats(current);
  const uploadSeq = useRef(0);
  function upload(f?: File) {
    if (!f) return;
    const ticket = ++uploadSeq.current;
    const url = URL.createObjectURL(f),
      im = new Image();
    im.onload = () => {
      if (ticket !== uploadSeq.current) return URL.revokeObjectURL(url);
      setSrc(url);
      setFile(f);
      setFileError("");
      F(full);

      E("");
    };
    im.onerror = () => {
      URL.revokeObjectURL(url);
      if (ticket !== uploadSeq.current) return;
      setFileError("图片读取失败，请换一张 PNG、JPG 或 WebP 图片。");
    };
    im.src = url;
  }
  useEffect(
    () => () => {
      if (src.startsWith("blob:")) URL.revokeObjectURL(src);
    },
    [src],
  );
  const runner = useRef<Runner | null>(null);
  const [updating, up] = useState(true);
  const lastSource = useRef("");
  const [ms, setMs] = useState(0),
    [center, open] = useState<"history" | "vote" | "edit" | "tune" | null>(
      null,
    );
  const enterSmart = useRef(
    new URLSearchParams(window.location.search).get("smart") === "1",
  );
  useEffect(() => {
    if (enterSmart.current && !updating && current.length) {
      enterSmart.current = false;
      open("tune");
    }
  }, [updating, current.length]);
  const mini =
    quality && pendant && Math.min(w, h) >= 16 && Math.max(w, h) <= 36;
  const config: Config = {
    ...(mini ? { mini: true } : {}),
    w,
    h,
    frame,
    max,
    ink,
    remove,
    outline,
    shadows,
    local,
  };
  useEffect(() => {
    runner.current = new Runner();
    return () => runner.current?.dispose();
  }, []);
  useEffect(() => {
    let active = true;
    up(true);
    const source = JSON.stringify([src, w, h, frame, remove]);
    const quick = lastSource.current === source;
    if (!quick) R([]);
    const timer = setTimeout(
      () => {
        runner
          .current!.run(src, config)
          .then(({ grids, time }) => {
            if (active) {
              lastSource.current = source;
              up(false);
              R(grids);
              setMs(time);
              E("");
            }
          })
          .catch(() => {
            if (active) {
              up(false);
              R([]);
              E("转换失败，请重试");
            }
          });
      },
      quick ? 12 : 50,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [src, w, h, max, ink, frame, remove, outline, shadows, local, mini]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") D(-1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  function save() {
    if (!current.length) return;

    const c = document.createElement("canvas");
    paint(c, current, w, h, true, true);
    const link = document.createElement("a");
    link.download = "豆格-" + modes[selected] + "-" + w + "x" + h + ".png";
    link.href = c.toDataURL();
    link.click();
  }
  const exportBtn = (
    <button
      className="primary"
      disabled={updating || !list.length}
      onClick={save}
    >
      <Download />
      导出图纸
    </button>
  );
  const dim = (n: number, set: (x: number) => void, label: string) => (
    <input
      type="number"
      aria-label={label}
      min="1"
      max="128"
      key={label + n}
      defaultValue={n}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      onBlur={(e) => {
        const v = Math.max(1, Math.min(128, Math.round(+e.target.value) || n));
        set(v);
        e.target.value = String(v);
      }}
    />
  );
  return (
    <>
      <header>
        <div className="bar">
          <a href="/#数据实验室" title="回到数据实验室"><b className="logo">
            <i />
            豆格
          </b></a>
          <button
            aria-label={lab ? "返回生成器" : "算法实验室"}
            className="nav"
            onClick={() => {
              setQuality(false);
              leaveMini();
              setLab(!lab);
            }}
          >
            <FlaskConical />
            {lab ? "返回生成器" : "算法实验室"}
          </button>
          <button className="plain" onClick={() => D(9)}>
            <Palette />
            MARD 色卡
          </button>
          <button
            className="smartEntry"
            hidden={quality}
            disabled={updating || !current.length}
            onClick={() => open("tune")}
          >
            <Sparkles />
            智能精修
          </button>
          {!quality && exportBtn}
        </div>
      </header>
      <main
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          upload(e.dataTransfer.files[0]);
        }}
      >
        <aside>
          <div className="row">
            <h3>
              <SlidersHorizontal />
              转换设置
            </h3>
            <button
              title="重置参数"
              onClick={() => {
                W(30);
                H(30);
                M(12);
                I(65);
                G(false);
                F(full);
                B(true);
                setOutline(true);
                setShadows(true);
                setLocal(false);
              }}
            >
              <RotateCcw />
            </button>
          </div>
          <button
            className="source checker"
            title="调整取景"
            onClick={() => D(-2)}
          >
            <img ref={sourceImage} src={src} />
            <small>{src === sample ? "示例原图" : "原图"}</small>
            <ImagePlus />
          </button>
          <input
            hidden
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              upload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <button className="upload" onClick={() => file.current?.click()}>
            <Upload />
            上传图片
          </button>
          <p>
            {quality
              ? "试验记录仅保存图纸与评测数据"
              : "保存评分或修图时同步保存原图"}
          </p>
          {(fileError || error) && (
            <strong role="alert">{fileError || error}</strong>
          )}
          <hr />
          <div className="row">
            画布尺寸<small>宽 × 高（颗）</small>
          </div>
          <div className="dims">
            {dim(w, W, "宽")} × {dim(h, H, "高")}
          </div>
          <div className="presets">
            {(pendant ? [16, 20, 24, 29, 30, 36] : [16, 20, 24, 30]).map(
              (n) => (
                <button
                  key={n}
                  className={w === n && h === n ? "on" : ""}
                  onClick={() => {
                    W(n);
                    H(n);
                  }}
                >
                  {n}²
                </button>
              ),
            )}
          </div>
          <button
            className="portrait"
            onClick={() => {
              W(53);
              H(61);
              F({ ...full, angle: frame.angle });
            }}
          >
            53 × 61 · 参考图尺寸
          </button>
          <p>等比居中 · 最长边 128 颗</p>
          <hr />
          <label>
            颜色上限 <b>{max} 色</b>
            <input
              type="range"
              min="2"
              max="64"
              value={max}
              onChange={(e) => M(+e.target.value)}
            />
          </label>
          <label>
            线条保护 {lab ? "· D / F" : "· 精细与重绘"} <b>{ink}%</b>
            <input
              type="range"
              value={ink}
              onChange={(e) => I(+e.target.value)}
            />
          </label>
          <div className="controls">
            <label>
              <input
                type="checkbox"
                checked={remove}
                onChange={(e) => B(e.target.checked)}
              />{" "}
              去白底 {lab ? "· D / E / F" : ""}
            </label>
            <button onClick={() => D(-2)}>
              调整取景 · {frame.zoom.toFixed(2)}×
              {frame.angle ? " · " + frame.angle + "°" : ""}
            </button>
          </div>
          {!lab && (
            <div className="refine">
              <small>精细像素化与重绘</small>
              <label>
                <input
                  type="checkbox"
                  checked={outline}
                  onChange={(e) => setOutline(e.target.checked)}
                />{" "}
                整理外轮廓
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={shadows}
                  onChange={(e) => setShadows(e.target.checked)}
                />{" "}
                简化阴影
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={local}
                  onChange={(e) => setLocal(e.target.checked)}
                />
                邻域选色（仅精细像素化 · 实验）
              </label>
              <button
                onClick={() => {
                  const enable = !outline && !shadows && !local;
                  setLocal(false);
                  setOutline(enable);
                  setShadows(enable);
                }}
              >
                {outline || shadows || local
                  ? "关闭优化看原版"
                  : "开启基础优化"}
              </button>
            </div>
          )}
          <hr />
          <div className="row">
            MARD · 2.6 mm<small>221 色</small>
          </div>
        </aside>
        <section>
          <div className="actions">
            <button
              className={quality && !pendant ? "on" : ""}
              aria-pressed={quality && !pendant}
              onClick={() => {
                setQuality(pendant || !quality);
                leaveMini();
                setLab(false);
              }}
            >
              {quality && !pendant ? "关闭试验" : "质量试验"}
            </button>
            <button
              aria-pressed={pendant}
              className={pendant ? "on" : ""}
              onClick={() => {
                if (!pendant) beforeMini.current = { w, h, frame, src };
                if (!pendant && (Math.min(w, h) < 16 || Math.max(w, h) > 36)) {
                  W(24);
                  H(24);
                }
                setLab(false);
                setQuality(!pendant);
                if (pendant) leaveMini();
                else setPendant(true);
              }}
            >
              {pendant ? "退出小挂件" : "小挂件"}
            </button>
            {quality ? (
              <small>本机试验 · 不影响实验室原稿</small>
            ) : (
              <>
                <button className="on" onClick={() => open("history")}>
                  测试中心
                </button>
                <button
                  disabled={updating || !results.length}
                  onClick={() => open("vote")}
                >
                  盲选评分
                </button>
                <button
                  disabled={updating || !current.length}
                  onClick={() => open("edit")}
                >
                  逐颗修图
                </button>
                <button
                  className="on"
                  disabled={updating || !current.length}
                  onClick={() => open("tune")}
                >
                  智能精修
                </button>
                <small>
                  {updating
                    ? "生成中…"
                    : results.length
                      ? ms + " ms"
                      : "暂无结果"}
                </small>
              </>
            )}
          </div>
          <div className="storageLabel" role="status">
            {storageLabel}
          </div>
          {pendant && (
            <div className="miniTools">
              <button aria-pressed={frame.zoom === 1} onClick={() => F(full)}>
                完整构图
              </button>
              <button
                disabled={
                  !results[7] ||
                  updating ||
                  !mini ||
                  frame.zoom !== 1 ||
                  !!frame.angle
                }
                onClick={() => {
                  const im = sourceImage.current!;
                  if (im.naturalHeight)
                    F(
                      focusFrame(
                        results[7],
                        w,
                        h,
                        im.naturalWidth / im.naturalHeight,
                      ),
                    );
                }}
              >
                主体特写
              </button>
              <button aria-pressed={join} onClick={() => setJoin(!join)}>
                连接短间隙 {join ? "开" : "关"}
              </button>
              <small>
                特写可能裁掉人物。开启连接会补 1–2 格短间隙，并尝试加固细连接。
              </small>
            </div>
          )}
          {quality ? (
            pendant && !mini ? (
              <p>
                小挂件支持宽高各 16–36
                格。请选择左侧尺寸，或退出小挂件继续使用当前尺寸。
              </p>
            ) : updating || !results[7] || (mini && !results[9]) ? (
              <p>{error || "生成中…"}</p>
            ) : (
              <Quality
                key={JSON.stringify([src, config, category, join])}
                join={join}
                file={sourceFile}
                onEdit={() => {
                  uploadSeq.current++;
                }}
                category={category}
                setCategory={setCategory}
                config={config}
                results={results}
                src={src}
                ms={ms}
              />
            )
          ) : (
            <>
              <div className="row top">
                <h2>
                  {lab ? "算法对比" : "生成模式"}{" "}
                  <small>{lab ? "6 种方案" : w + " × " + h}</small>
                </h2>
                {!lab && (
                  <button
                    style={{ marginLeft: "auto" }}
                    aria-pressed={compare}
                    className={compare ? "on" : ""}
                    onClick={() => setCompare(!compare)}
                  >
                    {compare ? "单图查看" : "并排对比"}
                  </button>
                )}
                <button
                  className={grid ? "on" : ""}
                  aria-pressed={grid}
                  onClick={() => G(!grid)}
                >
                  <Grid3X3 />
                  网格
                </button>
              </div>
              {!lab && (
                <div className="tabs">
                  {[6, 7, 8].map((i) => (
                    <button
                      key={i}
                      aria-pressed={mode === i}
                      onClick={() => setMode(i)}
                    >
                      {modes[i]}
                    </button>
                  ))}
                </div>
              )}
              <div
                ref={cards}
                className={
                  lab ? "cards" : compare ? "cards triple" : "cards solo"
                }
              >
                {(lab ? [5, 3, 4, 2, 0, 1] : compare ? [6, 7, 8] : [mode]).map(
                  (i) => {
                    const name = modes[i];
                    const g = results[i] || [],
                      st = stats(g);
                    return (
                      <article
                        key={i}
                        className={selected === i ? "active" : ""}
                        onClick={() => S(i)}
                      >
                        <div className="row">
                          <button
                            className="name"
                            aria-pressed={selected === i}
                          >
                            {lab && <em>{"ABCDEF"[i]}</em>}
                            {name}
                            {selected === i && <Check />}
                          </button>
                          <button
                            aria-label={"放大" + name}
                            onClick={() => {
                              S(i);
                              D(i);
                            }}
                          >
                            <Expand />
                          </button>
                        </div>
                        <button
                          className="preview checker"
                          title={descriptions[i]}
                          onDoubleClick={() => D(i)}
                        >
                          {g.length ? (
                            <canvas
                              style={{ aspectRatio: w + "/" + h }}
                              ref={(c) => {
                                if (c) paint(c, g, w, h, grid);
                              }}
                            />
                          ) : (
                            "正在转换…"
                          )}
                        </button>
                        {!lab && (
                          <div className="caption">{descriptions[i]}</div>
                        )}
                        <div className="row foot">
                          <span>
                            {st.length} 色 · {g.filter((x) => x >= 0).length} 颗
                          </span>
                          <div>
                            {st.slice(0, 8).map(([id]) => (
                              <i key={id} style={{ background: colors[id] }} />
                            ))}
                            {st.length > 8 ? "+" + (st.length - 8) : ""}
                          </div>
                        </div>
                      </article>
                    );
                  },
                )}
              </div>
              <div className="hint">
                <Info />
                当前导出「{modes[selected]}」 · 放大可查看每种豆子的用量。
              </div>
            </>
          )}
        </section>
      </main>
      {center && (
        <Center
          start={center}
          sourceFile={sourceFile}
          src={src}
          config={config}
          results={results}
          selected={selected}
          ms={ms}
          close={() => open(null)}
        />
      )}
      {dialog === -2 && (
        <Crop
          src={src}
          w={w}
          h={h}
          initial={frame}
          apply={(f) => {
            F(f);
            D(-1);
          }}
          close={() => D(-1)}
        />
      )}
      {dialog >= 0 && (
        <div className="overlay" onClick={() => D(-1)}>
          <div
            className="modal"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row">
              <h3>
                {dialog === 9
                  ? "MARD · 221 色"
                  : modes[selected] + " · " + w + " × " + h}
              </h3>
              <button onClick={() => D(-1)}>
                <X />
              </button>
            </div>
            {dialog === 9 ? (
              <p>
                色值来自{" "}
                <a
                  href="https://www.doudougongfang.com/kb/beads/mard-palette"
                  target="_blank"
                  rel="noreferrer"
                >
                  豆豆工坊公开色卡
                </a>
                ，未经实物校色，请以手中豆子为准。
              </p>
            ) : (
              <>
                <p>{descriptions[selected]}</p>
                <div className="large checker">
                  <canvas
                    ref={(c) => {
                      if (c) paint(c, current, w, h, true);
                    }}
                  />
                </div>
                {exportBtn}
              </>
            )}
            <div className="swatches">
              {(dialog === 9 ? colors.map((_, i) => [i, 0]) : list).map(
                ([id, n]) => (
                  <span key={id}>
                    <i style={{ background: colors[id] }} />
                    {codes[id]} <small>{n ? n + " 颗" : colors[id]}</small>
                  </span>
                ),
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
import { Studio } from "./studio/Studio";
const params = new URLSearchParams(window.location.search);
createRoot(document.getElementById("root")!).render(params.has("lab") || params.has("smart") ? <App /> : <Studio />);
