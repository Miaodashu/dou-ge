import { useEffect, useState, useRef } from "react";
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
import { modes, stats, full, colors } from "../render/render";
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
export type Draft = {
  fromAI?: boolean;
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
    [cfg, C] = useState<Config>(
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
    [busy, B] = useState(false);
  const [result, R] = useState<{
    src: string;
    cfg: Config;
    grids: number[][];
    time: number;
    image: string;
    hash: string;
    aspect: number;
  }>();
  const { w, h, frame, mini } = cfg;
  const valid = !mini || (Math.min(w, h) >= 16 && Math.max(w, h) <= 36);
  const pitchMm = (old?.spec ?? specs[0]) === specs[1] ? 5 : 2.6;
  const current =
    src === result?.src && result.cfg === cfg ? result : undefined;
  function set(change: Partial<Config>) {
    C({ ...cfg, ...change });
  }
  const request = useRef(0);
  const runnerRef = useRef<Runner | null>(null);
  function upload() {
    pickFile(async (file) => {
      const id = ++request.current;
      const url = await imageFile(file);
      if (id !== request.current) return;
      setSrc(url);
      N(file.name.replace(/\.[^.]+$/, ""));
      E("");
      canRetry(false);
      C((v) => ({ ...v, frame: full }));
    }, E);
  }
  useEffect(
    () => () => {
      runnerRef.current?.dispose();
      runnerRef.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!src || !valid) return;
    let live = true;
    const runner = convert
      ? (runnerRef.current ??= new Runner())
      : null;
    E("");
    canRetry(false);
    const timer = setTimeout(async () => {
      try {
        const img = await load(src);
        if (!live) return;
        const [image, hash, res] = await Promise.all([
          reference(src, cfg, img),
          digest(src),
          runner?.run(src, cfg),
        ]);
        if (live)
          R({
            src,
            cfg,
            image,
            hash,
            grids: res?.grids || [],
            time: res?.time || 0,
            aspect: img.naturalWidth / img.naturalHeight,
          });
      } catch {
        if (live) {
          E("图像生成失败，可以用当前图片重试");
          canRetry(true);
        }
      }
    }, 65);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [src, cfg, valid, convert, retry]);
  const raw = current?.grids[mode],
    g = convert
      ? raw && mode === 9 && join
        ? connectShort(raw, w, [])
        : raw
      : Array(w * h).fill(-1);
  const check = mini && g ? structure(g, w) : null;
  const rawPendant = mini ? current?.grids[9] : undefined;
  const printPair =
    rawPendant && current?.grids[7]
      ? {
          base: current.grids[7],
          candidate: join ? connectShort(rawPendant, w, []) : rawPendant,
        }
      : null;
  const possible = valid && (blank || !!current) && !!g && !busy;
  async function autoTrim() {
    if (!src || !valid) return;
    try {
      const img = await load(src);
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
      set({ frame: trim.frame });
    } catch {
      E("自动裁边失败，请手动调整取景");
    }
  }
  function apply(replace = false) {
    if (!possible || !g) return;
    B(true);
    const n = createWork(name.trim() || "未命名作品", cfg, g, kind);
    Object.assign(n, {
      join,
      layer: { ...layer(), visible: trace },
      source: src || undefined,
      ref: current?.image,
      mode,
      keep,
      ms: current?.time || 0,
      fingerprint: current?.hash || n.fingerprint,
    });
    if (replace && old) {
      if (!confirm("将用新方案替换当前稿，旧稿可从历史版本恢复。")) {
        B(false);
        return;
      }
      const r = revise(old, g);
      create({
        ...r,
        cfg,
        mode,
        join,
        keep,
        origin:
          old.origin === "AI 创作" ? old.origin : mini ? "小挂件" : "图片转图",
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
              <Preview g={g} w={w} grid={blank} />
            ) : (
              <span>{valid ? "正在生成…" : "请调整挂件尺寸"}</span>
            )}
          </div>
          {g && (
            <p>
              {w} × {h} 格　约 {((w * pitchMm) / 10).toFixed(1)} ×{" "}
              {((h * pitchMm) / 10).toFixed(1)} cm　{stats(g).length} 色 ·{" "}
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
                    w,
                    h,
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
                {(mini ? [7, 9] : [6, 7, 8]).map((i) => (
                  <button
                    key={i}
                    aria-pressed={mode === i}
                    onClick={() => M(i)}
                  >
                    <Preview
                      g={
                        i === 9 && join
                          ? connectShort(current.grids[i], w, [])
                          : current.grids[i]
                      }
                      w={w}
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
                <label>
                  <input
                    type="checkbox"
                    checked={join}
                    onChange={() => J(!join)}
                  />{" "}
                  连接短间隙并加固
                </label>
              )}
              <Range
                label="颜色上限"
                unit=" 色"
                min={2}
                max={64}
                v={cfg.max}
                on={(max) => set({ max })}
              />
              <label>
                <input
                  type="checkbox"
                  checked={cfg.remove}
                  onChange={() => set({ remove: !cfg.remove })}
                />{" "}
                去白底
              </label>
              {(() => {
                const stocked = db
                  ? stockedPaletteIds(db.stock, old?.spec ?? specs[0])
                  : [];
                return stocked.length >= 2 ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={!!cfg.allowed?.length}
                      onChange={(e) =>
                        set({ allowed: e.target.checked ? stocked : undefined })
                      }
                    />{" "}
                    仅用豆仓有货色号（已盘点 {stocked.length} 色）
                  </label>
                ) : null;
              })()}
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
                  {src && current && (
                    <div className="flow5">
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const est = await inspectPixelGrid(
                              src,
                              frame,
                              current.aspect,
                            );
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
                            set({ w: nw, h: nh, snap: true });
                          } catch {
                            E("像素网格检测失败，请手动设置宽高");
                          }
                        }}
                      >
                        识别像素画格数
                      </button>
                    </div>
                  )}
                  {cfg.remove && (
                    <Range
                      label="背景容差"
                      min={0}
                      max={100}
                      v={cfg.bgTolerance || 0}
                      on={(bgTolerance) => set({ bgTolerance })}
                    />
                  )}
                  <Range
                    label="最少单色豆数"
                    unit=" 颗"
                    min={1}
                    max={12}
                    v={cfg.minBeads && cfg.minBeads >= 2 ? cfg.minBeads : 1}
                    on={(v) => set({ minBeads: v <= 1 ? 0 : v })}
                  />
                  <Range
                    label="渐变抖动"
                    min={0}
                    max={100}
                    v={cfg.dither || 0}
                    on={(dither) => set({ dither })}
                  />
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
                    {mini && current && frame.zoom === 1 && (
                      <button
                        onClick={() =>
                          set({
                            frame: focusFrame(
                              current.grids[7],
                              w,
                              h,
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
          <button
            disabled={!possible}
            className="solid5"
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
    </Popup>
  );
}
