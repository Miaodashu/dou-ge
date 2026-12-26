import { useEffect, useMemo, useState, useRef } from "react";
import {
  Runner,
  reference,
  inspectPixelGrid,
  load,
  type Config,
} from "../algorithm/runner";
import { connectShort, focusFrame } from "../algorithm/pendant";
import { structure } from "../algorithm/structure";
import { autoTrimSubjectFrame } from "../algorithm/craft-harness";
import { pendantPrint } from "../algorithm/pendant-print";
import { modes, stats, full, colors, drawFrame } from "../render/render";
import {
  config,
  createWork,
  digest,
  download,
  imageFile,
  layer,
  revise,
  specs,
  stockedPaletteIds,
  type DB,
  type Work,
} from "./model";
import { Popup, NumberBox, Preview, Range, pickFile } from "./common";
import { SizeAdvice } from "./SizeAdvice";
import {
  RefQuadWarp,
  forgetRefWarp,
  recallRefWarp,
  rememberRefWarp,
} from "./RefQuadWarp";
import { BeamAction, PixelMosaicStageLoader } from "./fx";
import "./workbench-ux.css";

export function frameEquals(a: Config["frame"], b: Config["frame"]) {
  return (
    (a.zoom ?? 1) === (b.zoom ?? 1) &&
    (a.x ?? 0.5) === (b.x ?? 0.5) &&
    (a.y ?? 0.5) === (b.y ?? 0.5) &&
    (a.angle ?? 0) === (b.angle ?? 0)
  );
}

function sameAllowed(a: number[] | undefined, b: number[] | undefined) {
  const x = a ?? [],
    y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function cfgEquals(a: Config, b: Config) {
  return (
    a.w === b.w &&
    a.h === b.h &&
    a.max === b.max &&
    a.ink === b.ink &&
    a.remove === b.remove &&
    (a.bgTolerance ?? 0) === (b.bgTolerance ?? 0) &&
    !!a.snap === !!b.snap &&
    (a.minBeads ?? 0) === (b.minBeads ?? 0) &&
    (a.dither ?? 0) === (b.dither ?? 0) &&
    !!a.outline === !!b.outline &&
    !!a.shadows === !!b.shadows &&
    !!a.local === !!b.local &&
    !!a.mini === !!b.mini &&
    sameAllowed(a.allowed, b.allowed) &&
    frameEquals(a.frame, b.frame)
  );
}

function FramePreview({
  img,
  frame,
  w,
  h,
}: {
  img: HTMLImageElement;
  frame: Config["frame"];
  w: number;
  h: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const max = 512;
    const ratio = w / h;
    const cw = ratio >= 1 ? max : Math.max(32, Math.round(max * ratio));
    const ch = ratio >= 1 ? Math.max(32, Math.round(max / ratio)) : max;
    c.width = cw;
    c.height = ch;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    drawFrame(c, img, frame);
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 1; x < w; x++) {
      const px = (x / w) * cw;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, ch);
    }
    for (let y = 1; y < h; y++) {
      const py = (y / h) * ch;
      ctx.moveTo(0, py);
      ctx.lineTo(cw, py);
    }
    ctx.stroke();
    ctx.strokeStyle = "rgba(34,92,204,0.75)";
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, cw - 2, ch - 2);
    ctx.restore();
  }, [img, frame, w, h]);
  return (
    <canvas
      ref={ref}
      className="uxFramePreview5"
      aria-label="实时取景预览"
    />
  );
}
export type Draft = {
  kind: string;
  url?: string;
  name?: string;
  old?: Work;
};
export function NewWork({
  draft,
  db,
  close,
  create,
}: {
  draft: Draft;
  db?: DB;
  close: () => void;
  create: (p: Work) => void;
}) {
  const { old, kind } = draft,
    blank = kind === "自由绘制",
    trace = kind === "垫图描绘",
    convert = !blank && !trace;
  const [src, setSrc] = useState(draft.url || ""),
    [name, N] = useState(draft.name || kind),
    [settings, C] = useState<Config>(
      old?.cfg ??
        (kind === "小挂件"
          ? { ...config(24), mini: true }
          : blank || trace
            ? config()
            : { ...config(64), max: 24 }),
    );
  const [mode, M] = useState(
      (old && old.mode >= 6 ? old.mode : undefined) ??
        (kind === "小挂件" ? 9 : 7),
    ),
    [join, J] = useState(old?.join ?? true),
    [keep, K] = useState(!!old?.keep),
    [error, E] = useState(""),
    [retryable, canRetry] = useState(false),
    [retry, bumpRetry] = useState(0),
    [runToken, bumpRunToken] = useState(0),
    [running, setRunning] = useState(false),
    [decoded, setDecoded] = useState<HTMLImageElement>(),
    [frameView, setFrameView] = useState<"live" | "draft">("live"),
    [warpOpen, setWarpOpen] = useState(false),
    [busy, B] = useState(false);
  const warpKey = useRef("new:" + (draft.old?.id ?? "draft"));
  const initialStartedSrc = useRef("");
  const [result, R] = useState<{
    src: string;
    cfg: Config;
    grids: number[][];
    time: number;
    image: string;
    hash: string;
    aspect: number;
  }>();
  const spec = old?.spec ?? specs[0];
  const stocked = useMemo(() => stockedPaletteIds(db?.stock ?? {}, spec), [db?.stock, spec]);
  const [stockOnly, setStockOnly] = useState(false);
  const snapshot = settings.allowed;
  const enough = stocked.length >= 2;
  const cfg = useMemo<Config>(() => ({
    ...settings,
    allowed: enough ? (stockOnly ? stocked : snapshot) : undefined,
  }), [settings, enough, stockOnly, stocked, snapshot]);
  const { w, h, frame, mini } = cfg;
  const valid = !mini || (Math.min(w, h) >= 16 && Math.max(w, h) <= 36);
  const pitchMm = spec === specs[1] ? 5 : 2.6;
  const current = src === result?.src ? result : undefined;
  const dirty = convert && !!current && !cfgEquals(current.cfg, cfg);
  const frameDirty =
    dirty && !!current && !frameEquals(current.cfg.frame, cfg.frame);
  const showLive =
    frameDirty && frameView === "live" && !!decoded;
  const trimVersion = useRef(0);
  const gridVersion = useRef(0);
  function set(change: Partial<Config>) {
    if (change.frame) trimVersion.current++;
    if ("w" in change || "h" in change) gridVersion.current++;
    C((prev) => ({ ...prev, ...change }));
  }
  const request = useRef(0);
  const runnerRef = useRef<Runner | null>(null);
  function upload() {
    pickFile(async (file) => {
      const id = ++request.current;
      const url = await imageFile(file);
      if (id !== request.current) return;
      forgetRefWarp(warpKey.current);
      initialStartedSrc.current = "";
      request.current++;
      setSrc(url);
      N(file.name.replace(/\.[^.]+$/, ""));
      E("");
      canRetry(false);
      setFrameView("live");
      C((v) => ({ ...v, frame: full }));
      bumpRunToken((x) => x + 1);
    }, E);
  }
  useEffect(
    () => () => {
      request.current++;
      runnerRef.current?.dispose();
      runnerRef.current = null;
      forgetRefWarp(warpKey.current);
    },
    [],
  );
  const traceKey = trace ? JSON.stringify(cfg) : "";
  useEffect(() => {
    if (!src || !valid || blank) {
      setRunning(false);
      return;
    }
    initialStartedSrc.current = src;
    let live = true;
    const requestCfg = cfg;
    const runner = convert ? (runnerRef.current ??= new Runner()) : null;
    E("");
    canRetry(false);
    setRunning(true);
    const timer = setTimeout(async () => {
      try {
        const img = await load(src);
        if (!live) return;
        setDecoded(img);
        const [image, hash, res] = await Promise.all([
          reference(src, requestCfg, img),
          digest(src),
          runner?.run(src, requestCfg),
        ]);
        if (live) {
          R({
            src,
            cfg: requestCfg,
            image,
            hash,
            grids: res?.grids || [],
            time: res?.time || 0,
            aspect: img.naturalWidth / img.naturalHeight,
          });
          setRunning(false);
        }
      } catch {
        if (live) {
          E("图像生成失败，可以用当前图片重试");
          canRetry(true);
          setRunning(false);
        }
      }
    }, 65);
    return () => {
      live = false;
      clearTimeout(timer);
      setRunning(false);
    };
  }, [src, convert, blank, retry, runToken, traceKey]);
  useEffect(() => {
    if (
      src &&
      valid &&
      !blank &&
      !current &&
      !running &&
      !retryable &&
      initialStartedSrc.current !== src
    ) {
      bumpRunToken((x) => x + 1);
    }
  }, [src, valid, blank, current, running, retryable]);
  const activeCfg = current?.cfg ?? cfg;
  const aw = activeCfg.w,
    ah = activeCfg.h,
    activeMini = !!activeCfg.mini;
  const activeMode = current && current.grids[mode] ? mode : 7;
  const raw = current?.grids[activeMode],
    g = convert
      ? raw && activeMode === 9 && join
        ? connectShort(raw, aw, [])
        : raw
      : Array(cfg.w * cfg.h).fill(-1);
  const check = activeMini && g ? structure(g, aw) : null;
  const rawPendant = activeMini ? current?.grids[9] : undefined;
  const printPair =
    rawPendant && current?.grids[7]
      ? {
          base: current.grids[7],
          candidate: join ? connectShort(rawPendant, aw, []) : rawPendant,
        }
      : null;
  const canRegenerate =
    convert && valid && !running && (dirty || !current || retryable);
  const possible =
    valid && (blank || !!current) && !!g && !busy && !dirty && !running;
  async function autoTrim() {
    if (!src || !valid) return;
    const source = request.current;
    const version = ++trimVersion.current;
    const live = () => source === request.current && version === trimVersion.current;
    try {
      const img = await load(src);
      if (!live()) return;
      const scale = Math.min(
        1,
        512 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1),
      );
      const pw = Math.max(1, Math.round(img.naturalWidth * scale));
      const ph = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = pw;
      canvas.height = ph;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw Error("canvas");
      ctx.drawImage(img, 0, 0, pw, ph);
      const rgba = ctx.getImageData(0, 0, pw, ph).data;
      const trim = autoTrimSubjectFrame(rgba, pw, ph, w, h);
      E("");
      C((prev) => live() && frameEquals(prev.frame, frame)
        ? { ...prev, frame: trim.frame } : prev);
    } catch {
      if (live()) E("自动裁边失败，请手动调整取景");
    }
  }
  function apply(replace = false) {
    if (!possible || !g) return;
    B(true);
    const useCfg = current?.cfg ?? cfg;
    const n = createWork(name.trim() || "未命名作品", useCfg, g, kind);
    Object.assign(n, {
      spec,
      join,
      layer: { ...layer(), visible: trace },
      source: src || undefined,
      ref: current?.image,
      mode,
      keep,
      ms: current?.time || 0,
      fingerprint: current?.hash || n.fingerprint,
    });
    if (trace) {
      const warp = recallRefWarp(warpKey.current);
      if (warp && warp.warpedUrl === src) {
        n.source = warp.rawUrl;
        if (n.ref) {
          rememberRefWarp(replace && old ? old.id : n.id, {
            ...warp,
            warpedUrl: n.ref,
          });
        }
      }
    }
    if (replace && old) {
      if (!confirm("将用新方案替换当前稿，旧稿可从历史版本恢复。")) {
        B(false);
        return;
      }
      const r = revise(old, g);
      create({
        ...r,
        cfg: useCfg,
        mode,
        join,
        keep,
        origin:
          old.origin === "AI 创作" ? old.origin : useCfg.mini ? "小挂件" : "图片转图",
        baseline: g,
        ref: n.ref,
        source: n.source,
        fingerprint: n.fingerprint,
        layer: n.layer,
        ms: n.ms,
        stage: "创作",
      });
    } else create(n);
  }
  return (
    <Popup title={old ? "重新生成方案" : kind} close={close} wide>
      <div className="new5">
        <div className="preview5">
          <div className="sample5 check5">
            {!src && !blank ? (
              <button className="solid5" onClick={upload}>
                选择本机图片
              </button>
            ) : trace && current ? (
              <img src={current.image} />
            ) : g ? (
              showLive ? (
                <FramePreview
                  img={decoded!}
                  frame={cfg.frame}
                  w={cfg.w}
                  h={cfg.h}
                />
              ) : (
                <Preview g={g} w={aw} grid={blank} />
              )
            ) : (
              <span>
                {valid
                  ? running
                    ? "正在生成…"
                    : "请点击「重新生成图纸」"
                  : "请调整挂件尺寸"}
              </span>
            )}
            {dirty && (
              <span className="uxDirtyBadge5">参数已改 · 待重新生成</span>
            )}
            {frameDirty && decoded && (
              <button
                type="button"
                className="uxFrameToggle5"
                onClick={() =>
                  setFrameView((v) => (v === "live" ? "draft" : "live"))
                }
              >
                {showLive ? "查看上次豆稿" : "查看实时取景"}
              </button>
            )}
            <PixelMosaicStageLoader
              active={running && valid && !blank}
              label="正在生成豆稿…"
              orbState="weaving"
            />
          </div>
          {g && (
            <p>
              {aw} × {ah} 格　约 {((aw * pitchMm) / 10).toFixed(1)} ×{" "}
              {((ah * pitchMm) / 10).toFixed(1)} cm　{stats(g).length} 色 ·{" "}
              {g.filter((v) => v >= 0).length} 颗
            </p>
          )}
          {check && (
            <p>
              共 {check.parts.length} 块 · {check.weak.length}{" "}
              处细连接，请检查后再制作
            </p>
          )}
          {printPair && (
            <button
              className="line5"
              onClick={() =>
                download(
                  "挂件试拼检查单.html",
                  pendantPrint(
                    printPair.base,
                    printPair.candidate,
                    aw,
                    ah,
                    colors,
                  ),
                  "text/html;charset=utf-8",
                )
              }
            >
              下载挂件试拼检查单
            </button>
          )}
          {convert && current && (
            <details>
              <summary>比较其他方案</summary>
              <div className="flow5">
                {(activeMini ? [7, 9] : [6, 7, 8]).map((i) => (
                  <button
                    key={i}
                    aria-pressed={mode === i}
                    onClick={() => M(i)}
                  >
                    <Preview
                      g={
                        i === 9 && join
                          ? connectShort(current.grids[i], aw, [])
                          : current.grids[i]
                      }
                      w={aw}
                    />
                    {modes[i] || "挂件候选"}
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
        <div className="stack5">
          <input
            aria-label="作品名"
            value={name}
            maxLength={80}
            placeholder="作品名称"
            onChange={(e) => N(e.target.value)}
          />
          {!blank && (
            <button className="line5" onClick={upload}>
              {src ? "更换图片" : "选择图片"}
            </button>
          )}
          {trace && src && (
            <button
              type="button"
              className="line5"
              onClick={() => setWarpOpen(true)}
            >
              四角透视拉正
            </button>
          )}
          <div className="flow5">
            <NumberBox label="宽" value={w} on={(w) => set({ w })} />
            <NumberBox label="高" value={h} on={(h) => set({ h })} />
          </div>
          <div className="flow5">
            {(mini ? [16, 20, 24, 29, 36] : [24, 29, 48, 64, 96]).map((n) => (
              <button
                key={n}
                aria-pressed={w === n && h === n}
                onClick={() => set({ w: n, h: n })}
              >
                {n}²
              </button>
            ))}
          </div>
          {convert && src && valid && (
            <SizeAdvice
              src={src}
              cfg={cfg}
              mode={mode}
              join={join}
              apply={set}
            />
          )}
          {convert && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={!!mini}
                  onChange={(e) => {
                    const v = e.target.checked;
                    set({ mini: v, ...(v ? { w: 24, h: 24 } : {}) });
                    M(v ? 9 : 7);
                  }}
                />{" "}
                小挂件 · 16–36 格
              </label>
              {mini && (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={join}
                      onChange={() => J(!join)}
                    />{" "}
                    连接短间隙并加固
                  </label>
                  <small className="uxFieldHint5">
                    自动补齐单颗悬空豆与脆弱细颈，避免熨烫取板时挂件折断。
                  </small>
                </>
              )}
              <Range
                label="颜色上限"
                unit=" 色"
                min={2}
                max={64}
                v={cfg.max}
                on={(max) => set({ max })}
              />
              <small className="uxFieldHint5">
                限制整幅图纸最多用到的豆色种类；色越少越好备豆，人像建议 16–32 色、简笔卡通 8–16 色。
              </small>
              <label>
                <input
                  type="checkbox"
                  checked={cfg.remove}
                  onChange={() => set({ remove: !cfg.remove })}
                />{" "}
                去白底
              </label>
              <small className="uxFieldHint5">
                自动抠除外圈纯白或透明背景（空格不放豆），保留角色眼白与内部浅色区域。
              </small>
              {(enough || stockOnly || snapshot?.length) ? (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={stockOnly}
                      disabled={!enough && !stockOnly}
                      onChange={(e) => {
                        setStockOnly(e.target.checked);
                        set({ allowed: undefined });
                      }}
                    />{" "}
                    仅用豆仓有货色号（已盘点 {stocked.length} 色）
                  </label>
                  {!enough && <small role="status">当前规格有货不足 2 色，已暂停色表限制。</small>}
                  {snapshot?.length ? (
                    <div>
                      {enough && <small>沿用旧稿的 {snapshot.length} 色快照</small>}
                      <button type="button" onClick={() => set({ allowed: undefined })}>
                        清除旧色表限制
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
              <details>
                <summary>像素对齐与细节精控</summary>
                <div className="stack5">
                  <label>
                    <input
                      type="checkbox"
                      checked={!!cfg.snap}
                      onChange={(e) => set({ snap: e.target.checked })}
                    />{" "}
                    像素网格对齐（适合 AI 像素画 / 现成像素图）
                  </label>
                  <small className="uxFieldHint5">
                    原图本身是方块像素画时开启，自动贴合原始色块边界，消除双线糊边。
                  </small>
                  {src && current && (
                    <div className="flow5">
                      <button
                        type="button"
                        onClick={async () => {
                          const source = request.current;
                          const version = ++gridVersion.current;
                          const live = () => source === request.current && version === gridVersion.current;
                          try {
                            const est = await inspectPixelGrid(
                              src,
                              frame,
                              current.aspect,
                            );
                            if (!live()) return;
                            if (!est.detected) {
                              E("未识别到明显的规则像素网格，已保留当前格数");
                              return;
                            }
                            const nw = mini
                              ? Math.max(16, Math.min(36, est.cols))
                              : Math.max(8, Math.min(128, est.cols));
                            const nh = mini
                              ? Math.max(16, Math.min(36, est.rows))
                              : Math.max(8, Math.min(128, est.rows));
                            E("");
                            C((prev) => live() && prev.w === w && prev.h === h
                              ? { ...prev, w: nw, h: nh, snap: true } : prev);
                          } catch {
                            if (live()) E("像素网格检测失败，请手动设置宽高");
                          }
                        }}
                      >
                        识别像素画格数
                      </button>
                    </div>
                  )}
                  {cfg.remove && (
                    <>
                      <Range
                        label="背景容差"
                        min={0}
                        max={100}
                        v={cfg.bgTolerance || 0}
                        on={(bgTolerance) => set({ bgTolerance })}
                      />
                      <small className="uxFieldHint5">
                        实拍白纸发灰、偏黄或浅色背景抠不干净时调高；过高可能吃掉主体浅色边缘。
                      </small>
                    </>
                  )}
                  <Range
                    label="最少单色豆数"
                    unit=" 颗"
                    min={1}
                    max={12}
                    v={cfg.minBeads && cfg.minBeads >= 2 ? cfg.minBeads : 1}
                    on={(v) => set({ minBeads: v <= 1 ? 0 : v })}
                  />
                  <small className="uxFieldHint5">
                    自动把全图仅出现几颗的零星杂色并入相近色，省去为一两颗豆翻找色号（眼神高光自动保留）。
                  </small>
                  <Range
                    label="渐变抖动"
                    min={0}
                    max={100}
                    v={cfg.dither || 0}
                    on={(dither) => set({ dither })}
                  />
                  <small className="uxFieldHint5">
                    用相近色交错排布模拟脸颊、天空的柔和过渡；喜欢干净纯色块请保持 0%。
                  </small>
                </div>
              </details>
              <details>
                <summary>取景与线条</summary>
                <div className="stack5">
                  <div className="flow5">
                    <button
                      type="button"
                      disabled={!src || !valid}
                      onClick={() => void autoTrim()}
                    >
                      自动裁边满框
                    </button>
                    <button onClick={() => set({ frame: full })}>
                      完整构图
                    </button>
                    {activeMini && current && frame.zoom === 1 && (
                      <button
                        onClick={() =>
                          set({
                            frame: focusFrame(
                              current.grids[7],
                              aw,
                              ah,
                              current.aspect,
                            ),
                          })
                        }
                      >
                        主体特写
                      </button>
                    )}
                  </div>
                  <Range
                    label="放大"
                    min={100}
                    max={500}
                    v={Math.round(frame.zoom * 100)}
                    on={(v) => set({ frame: { ...frame, zoom: v / 100 } })}
                  />
                  {(["x", "y"] as const).map((k) => (
                    <Range
                      key={k}
                      label={k === "x" ? "水平" : "垂直"}
                      v={Math.round(frame[k] * 100)}
                      on={(v) => set({ frame: { ...frame, [k]: v / 100 } })}
                    />
                  ))}
                  <Range
                    label="旋转"
                    min={-180}
                    max={180}
                    unit="°"
                    v={frame.angle || 0}
                    on={(angle) => set({ frame: { ...frame, angle } })}
                  />
                  <Range
                    label="线条保护"
                    v={cfg.ink}
                    on={(ink) => set({ ink })}
                  />
                  <small className="uxFieldHint5">
                    防止缩成小格数后五官与细黑描边断线消失；动漫线稿建议 60%–85%，写实照片可调低。
                  </small>
                </div>
              </details>
            </>
          )}
          {!blank && (
            <label>
              <input type="checkbox" checked={keep} onChange={() => K(!keep)} />{" "}
              本机保留原图与垫图
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          {retryable && (
            <button type="button" onClick={() => bumpRetry((x) => x + 1)}>
              重试当前图片
            </button>
          )}
          {convert && (
            <>
              <BeamAction
                active={Boolean(canRegenerate && dirty && !running)}
                fullWidth
              >
                <button
                  type="button"
                  className={canRegenerate ? "solid5" : "line5"}
                  disabled={!canRegenerate}
                  onClick={() => {
                    if (!canRegenerate) return;
                    setFrameView("live");
                    bumpRunToken((x) => x + 1);
                  }}
                >
                  {running ? "正在重新生成…" : "重新生成图纸"}
                </button>
              </BeamAction>
              {!canRegenerate && !running && !!current && !dirty && (
                <small className="uxFieldHint5">图纸已是最新</small>
              )}
              {!valid ? (
                <p className="uxDirtyHint5" role="status">
                  小挂件宽高需在 16–36 格之间，请调整尺寸后再生成图纸
                </p>
              ) : (
                dirty && (
                  <p className="uxDirtyHint5" role="status">
                    参数已调整，请先点击「重新生成图纸」预览确认后再进入创作台
                  </p>
                )
              )}
            </>
          )}
          <button
            disabled={!possible}
            className={dirty ? "" : "solid5"}
            onClick={() => apply()}
          >
            {old ? "另存新作品" : "进入创作台"}
          </button>
          {old &&
            (old.cfg.w === w && old.cfg.h === h ? (
              <button disabled={!possible} onClick={() => apply(true)}>
                替换当前稿
              </button>
            ) : (
              <small>尺寸已变更，将另存作品</small>
            ))}
        </div>
      </div>
      {warpOpen && src && (
        <RefQuadWarp
          src={src}
          w={w}
          h={h}
          memoryKey={warpKey.current}
          close={() => setWarpOpen(false)}
          onApply={(url) => {
            request.current++;
            setSrc(url);
            setWarpOpen(false);
          }}
        />
      )}
    </Popup>
  );
}
