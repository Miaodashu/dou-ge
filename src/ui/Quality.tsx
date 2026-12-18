import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileText, LockKeyhole, ZoomIn, ZoomOut } from "lucide-react";
import { codes, colors, paint, stats, modes } from "../render/render";
import { type Config, reference } from "../algorithm/runner";
import {
  CATEGORIES,
  boxCells,
  candidate,
  changed,
  hashGrid,
  type Category,
} from "../algorithm/quality";
import {
  KEY,
  createEntry,
  anonymousRows,
  validSample,
  load,
  report,
  save,
  type Entry,
  type Decision,
} from "../storage/eval";
import { version, type Trial } from "../storage/records";
import { structure } from "../algorithm/structure";
import { pendantPrint } from "../algorithm/pendant-print";
import { connectShort } from "../algorithm/pendant";
import { Editor } from "./Editor";
import "../styles/quality.css";

const tags = [
  "五官变形",
  "碎色太多",
  "细节缺失",
  "线条断裂",
  "偏色",
  "个人改编",
];
const reasons = {
  人像: "整理平坦区域的近色杂点，保留明暗边界。",
  宠物: "合并毛发区孤立近色，保留高光和明显斑纹。",
  动漫: "参考动漫线稿补短缺口，保留空格与白色高光。",
};
const paletteId = hashGrid(
  colors.flatMap((hex, i) => [...(codes[i] + hex)].map((c) => c.charCodeAt(0))),
);
const meta = { version, palette: codes.length };
function download(url: string, name: string) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "豆格-" + name;
  a.click();
}
function png(grid: number[], w: number, h: number, title: string) {
  const c = document.createElement("canvas");
  paint(c, grid, w, h, true, true);
  download(c.toDataURL(), title + "-" + w + "x" + h + ".png");
}
// Original bytes never leave this browser. File names and crop settings do not affect identity.
const sampleCodes = new WeakMap<File, Promise<string>>();
function sampleCode(file: File) {
  let code = sampleCodes.get(file);
  if (!code) {
    code = file
      .arrayBuffer()
      .then((bytes) => crypto.subtle.digest("SHA-256", bytes))
      .then(
        (hash) =>
          "S" +
          Array.from(new Uint8Array(hash, 0, 10), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join(""),
      );
    sampleCodes.set(file, code);
  }
  return code;
}

export function Quality({
  experiment,
  join,
  file,
  onEdit,
  category,
  setCategory,
  config,
  results,
  src,
  ms,
}: {
  experiment?: {
    source: string;
    rows: Entry[];
    save: (entry: Entry) => Promise<Entry>;
  };
  join: boolean;
  file?: File;
  onEdit: () => void;
  category: Category;
  setCategory: (c: Category) => void;
  config: Config;
  results: number[][];
  src: string;
  ms: number;
}) {
  const { w, h, max, ink, remove } = config;
  const [box, setBox] = useState<number[]>([]),
    [zoom, Z] = useState(1),
    [showDiff, show] = useState(false);
  const [issues, tag] = useState<string[]>([]),
    [message, M] = useState(""),
    [history, refresh] = useState(() => load());
  const [record, setRecord] = useState<Entry>(),
    [edit, open] = useState<Entry>();
  const [other, setOther] = useState(false);
  const [selected, pick] = useState(0),
    [flip] = useState(() => Math.random() < 0.5);
  const [tie, tieVote] = useState(false);
  const [image, setImage] = useState("");
  const ref = useRef<(HTMLDivElement | null)[]>([]),
    start = useRef<number[]>([]);
  const began = useRef(0);
  const [sample, setSample] = useState(
    experiment?.source ?? (file ? "" : "demo-cat"),
  );
  const [rater, setRater] = useState("");
  useEffect(() => {
    if (!file) return;
    let live = true;
    sampleCode(file).then(
      (s) => {
        if (live) setSample(s);
      },
      () => {
        if (live) M("无法生成样本编号，请重新选择文件或先导出");
      },
    );
    return () => {
      live = false;
    };
  }, [file]);
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!edit || !modal.current) return;
    const dialog = modal.current;
    dialog.showModal();
    return () => dialog.close();
  }, [edit]);
  useEffect(() => {
    let live = true;
    reference(src, config).then(
      (v) => {
        if (live) setImage(v);
      },
      () => {
        if (live) M("参考图读取失败，仍可手修");
      },
    );
    return () => {
      live = false;
    };
  }, [src, config]);
  const base = results[7];
  const lock = useMemo(
    () => (box.length ? boxCells(box, w, h) : []),
    [box, w, h],
  );
  const [marks, mark] = useState(false);
  const mini = !!config.mini;
  const proposal = useMemo(() => {
    if (!mini) return candidate(base, w, h, category, results[3], lock);
    const raw = results[9].slice();
    for (const k of lock) raw[k] = base[k];
    const grid = join ? connectShort(raw, w, lock) : raw;
    return { grid, changed: changed(base, grid) };
  }, [base, w, h, category, results, lock, join, mini]);
  const proposed = proposal.grid;
  const choices = flip ? [proposed, base] : [base, proposed];
  const selectedGrid = choices[selected];
  const current = record?.snapshot?.final ?? selectedGrid;
  const active = selectedGrid === base ? "基线" : "候选";
  const writing = useRef(false);
  useEffect(() => {
    if (experiment) return;
    const sync = (e: StorageEvent) => {
      if (e.key === KEY || e.key === null) refresh(load());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  async function store(entry: Entry) {
    if (writing.current) return;
    writing.current = true;
    try {
      if (experiment) {
        const stored = await experiment.save(entry);
        M("已保存到样本");
        return stored;
      }
      // Serialize read/modify/write across tabs. A stale editor must re-open.
      if (!navigator.locks) throw Error("当前环境不支持安全保存");
      const { entries } = await navigator.locks.request(KEY, () => save(entry));
      refresh(entries);
      M("已保存到本机 · " + entry.sample);
      return entries[0];
    } catch (error) {
      M(
        error instanceof Error && error.message.startsWith("记录已更新")
          ? error.message
          : "保存失败，请导出当前稿另存",
      );
    } finally {
      writing.current = false;
    }
  }
  function begin(entry: Entry, compare = false) {
    setOther(compare);
    onEdit();
    began.current = performance.now();
    open(entry);
  }
  async function decide(decision?: Decision) {
    if (!sample) {
      M("暂未取得样本编号，请稍后重试");
      return;
    }
    if (rater && !validSample(rater)) {
      M("评价者代号请输入 2–24 位字母、数字、下划线或连字符");
      return;
    }
    const choice = !decision
      ? undefined
      : decision === "都不满意"
        ? "双拒"
        : !proposal.changed || tie
          ? "平手"
          : active;
    const entry = createEntry({
      ...meta,
      category,
      w,
      h,
      max,
      ink,
      remove,
      decision,
      issues,
      ms,
      sample,
      rater,
      algo: mini ? (join ? "mini/1+join" : "mini/1") : "quality/1",
      baseline: hashGrid(base),
      candidate: hashGrid(proposed),
      choice,
      selected: active,
      complete: decision === "直接用",
      snapshot: {
        config,
        base,
        proposed,
        final: selectedGrid,
        lock,
        references: [results[6], results[8]],
        paletteId,
      },
    });
    const stored = await store(entry);
    if (stored) {
      setRecord(stored);
      if (decision === "还要修") begin(stored);
    }
  }
  function reset() {
    setRecord(undefined);
    M("");
    tag([]);
    tieVote(false);
    setBox([]);
    pick(0);
  }
  function exportReport() {
    const url = URL.createObjectURL(
      new Blob([report(history, meta)], { type: "text/html;charset=utf-8" }),
    );
    download(url, "质量报告.html");
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const snap = edit?.snapshot;
  if (edit && snap) {
    const original =
      (edit.selected === "候选") !== other ? snap.proposed : snap.base;
    const grids: number[][] = [];
    grids[6] = snap.references[0];
    grids[7] = original;
    grids[8] = snap.references[1];
    const row: Trial = {
      name: edit.sample,
      version: edit.version,
      created: edit.created,
      id: edit.id,
      config: snap.config,
      image: record?.id === edit.id ? image : "",
      time: edit.ms,
      grids,
      order: [6, 7, 8],
      issues: [],
      edits: { 7: other ? (snap.peer ?? original) : snap.final },
    };
    return (
      <dialog
        className="center qualityEdit"
        ref={modal}
        aria-label="试验修图"
        onCancel={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <div className="sheet">
          <Editor
            paired={other}
            row={row}
            index={7}
            locked={new Set(snap.lock)}
            back={() => open(undefined)}
            save={async (final) => {
              const next: Entry = other
                ? {
                    ...edit,
                    peerChanged: changed(original, final),
                    peerMs:
                      (edit.peerMs ?? 0) +
                      Math.round(performance.now() - began.current),
                    snapshot: { ...snap, peer: final },
                  }
                : {
                    ...edit,
                    decision: edit.decision ?? "还要修",
                    complete: true,
                    changed: changed(original, final),
                    editMs:
                      (edit.editMs ?? 0) +
                      Math.round(performance.now() - began.current),
                    snapshot: { ...snap, final },
                  };
              const stored = await store(next);
              if (!stored) throw Error("保存失败");
              if (edit.id === record?.id) setRecord(stored);
              open(undefined);
            }}
          />
        </div>
      </dialog>
    );
  }
  return (
    <div className="quality">
      <div className="qHead">
        <h2>{mini ? "小挂件盲选" : "同图盲选"}</h2>
        <span>
          {w} × {h} · 最多 {max} 色
        </span>
        <div className="qTabs" title={mini ? "分类只用于分组统计" : undefined}>
          {CATEGORIES.map((c) => (
            <button
              key={c}
              aria-pressed={category === c}
              disabled={!!experiment && category !== c}
              onClick={() => setCategory(c)}
            >
              {c}
            </button>
          ))}
        </div>
      </div>
      <div className="actions">
        <button
          aria-label="缩小对照"
          disabled={zoom === 1}
          onClick={() => Z(zoom - 1)}
        >
          <ZoomOut />
        </button>
        {zoom}×
        <button
          aria-label="放大对照"
          disabled={zoom >= 5}
          onClick={() => Z(zoom + 1)}
        >
          <ZoomIn />
        </button>
        {mini && (
          <button
            aria-pressed={marks}
            onClick={() => {
              mark(!marks);
              show(false);
            }}
          >
            标出结构风险
          </button>
        )}
        {mini && record?.snapshot && record.decision && (
          <button
            onClick={() => {
              const snapshot = record.snapshot!;
              const html = pendantPrint(
                snapshot.base,
                snapshot.proposed,
                record.w,
                record.h,
                colors,
              );
              const url = URL.createObjectURL(
                new Blob([html], { type: "text/html;charset=utf-8" }),
              );
              download(url, "挂件试拼检查单.html");
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}
          >
            下载挂件试拼检查单
          </button>
        )}
        <button
          aria-pressed={showDiff}
          onClick={() => {
            show(!showDiff);
            mark(false);
          }}
        >
          标出差异 · {proposal.changed} 格
        </button>
        <button disabled={!!record || !lock.length} onClick={() => setBox([])}>
          <LockKeyhole />
          清除保留区 · {lock.length} 格
        </button>
      </div>
      <div className="qCards">
        {choices.map((g, i) => {
          const grid = record && selected === i ? current : g;
          const check = mini ? structure(grid, w) : null;
          const title = "方案 " + "AB"[i];
          return (
            <article key={i} className={selected === i ? "active" : ""}>
              <button
                className="qTitle"
                aria-pressed={i === selected}
                disabled={!!record}
                onClick={() => pick(i)}
              >
                {title}
                {record
                  ? g === base
                    ? " · 精细像素化"
                    : mini
                      ? " · 挂件候选"
                      : " · 分类候选"
                  : ""}
                {selected === i ? " ✓" : ""}
              </button>
              <div
                className="qViewport checker"
                ref={(el) => {
                  ref.current[i] = el;
                }}
                onScroll={(e) => {
                  const other = ref.current[1 - i];
                  if (other) {
                    other.scrollLeft = e.currentTarget.scrollLeft;
                    other.scrollTop = e.currentTarget.scrollTop;
                  }
                }}
              >
                <canvas
                  aria-label={title + "预览"}
                  style={{
                    width: zoom * 100 + "%",
                    touchAction: zoom > 1 || record ? "auto" : "none",
                  }}
                  ref={(c) => {
                    if (!c) return;
                    paint(c, grid, w, h, zoom > 1);
                    const ctx = c.getContext("2d")!,
                      s = c.width / w;
                    if (showDiff) {
                      ctx.lineWidth = Math.max(1, s / 7);
                      ctx.strokeStyle = "#ff3469";
                      base.forEach((id, k) => {
                        if (id !== proposed[k])
                          ctx.strokeRect(
                            ((k % w) + 0.1) * s,
                            (Math.floor(k / w) + 0.1) * s,
                            s * 0.8,
                            s * 0.8,
                          );
                      });
                    }
                    if (check && marks) {
                      ctx.lineWidth = s * 0.15;
                      ctx.strokeStyle = "#fb1b64";
                      for (const k of check.parts.slice(1).flat())
                        ctx.strokeRect(
                          ((k % w) + 0.12) * s,
                          (Math.floor(k / w) + 0.12) * s,
                          s * 0.76,
                          s * 0.76,
                        );
                      for (const k of check.weak) {
                        ctx.beginPath();
                        ctx.arc(
                          ((k % w) + 0.5) * s,
                          (Math.floor(k / w) + 0.5) * s,
                          s * 0.22,
                          0,
                          Math.PI * 2,
                        );
                        ctx.fillStyle = "#ffb733";
                        ctx.fill();
                        ctx.strokeStyle = "#713a08";
                        ctx.lineWidth = s * 0.055;
                        ctx.stroke();
                      }
                    }
                    ctx.fillStyle = "#138d9170";
                    for (const k of lock)
                      ctx.fillRect((k % w) * s, Math.floor(k / w) * s, s, s);
                  }}
                  onPointerDown={(e) => {
                    if (record || zoom > 1 || !e.isPrimary) return;
                    const el = e.currentTarget,
                      r = el.getBoundingClientRect();
                    el.setPointerCapture(e.pointerId);
                    const x = Math.floor(((e.clientX - r.left) * w) / r.width),
                      y = Math.floor(((e.clientY - r.top) * h) / r.height);
                    start.current = [x, y];
                    setBox([x, y, x, y]);
                  }}
                  onPointerMove={(e) => {
                    const el = e.currentTarget;
                    if (!el.hasPointerCapture(e.pointerId)) return;
                    const r = el.getBoundingClientRect();
                    setBox([
                      ...start.current,
                      Math.floor(((e.clientX - r.left) * w) / r.width),
                      Math.floor(((e.clientY - r.top) * h) / r.height),
                    ]);
                  }}
                />
              </div>
              <div className="qFoot">
                {stats(grid).length} 色 · {grid.filter((x) => x >= 0).length} 颗{" "}
                {record && selected === i ? " · 当前稿" : ""}
                {check && (
                  <strong
                    className={
                      check.parts.length !== 1 || check.weak.length
                        ? "miniWarn"
                        : "miniGood"
                    }
                  >
                    {check.parts.length === 0
                      ? "空图"
                      : check.parts.length === 1
                        ? "连成一体"
                        : check.parts.length +
                          " 块 · 主体外 " +
                          check.parts.slice(1).flat().length +
                          " 颗"}{" "}
                    · {check.weak.length} 处细连接
                  </strong>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {mini && (
        <p className="miniInfo">
          红框标出分离区域，黄点标出单格细连接。按上下左右相连检查，制作前请复核挂点和强度。类别仅用于统计。
        </p>
      )}
      <p>
        {record
          ? mini
            ? "挂件候选比较了九种采样位置，保留小面积深色特征。"
            : reasons[category]
          : zoom === 1
            ? "点方案标题选稿，拖动框选保留区。放大后可同步平移。"
            : "拖动查看相同位置，回到 1× 可框选保留区。"}
        {proposal.changed === 0 && " 两稿一致，记为平手。"}
        {category === "宠物" && remove && " 白毛贴白底时，建议关闭去白底对照。"}
      </p>
      {!record ? (
        <>
          <div className="actions">
            {tags.map((t) => (
              <button
                key={t}
                aria-pressed={issues.includes(t)}
                onClick={() =>
                  tag(
                    issues.includes(t)
                      ? issues.filter((x) => x !== t)
                      : [...issues, t],
                  )
                }
              >
                {t}
              </button>
            ))}
          </div>
          <div className="actions">
            <label>
              评价者代号{" "}
              <input
                value={rater}
                onChange={(e) => setRater(e.target.value.trim())}
                placeholder={mini ? "配对评测必填" : "选填，如 P01"}
                maxLength={24}
              />
            </label>
            <button aria-pressed={tie} onClick={() => tieVote(!tie)}>
              平手
            </button>
            <button className="primary" onClick={() => decide("直接用")}>
              直接用
            </button>
            <button onClick={() => decide("还要修")}>还要修</button>
            <button onClick={() => decide("都不满意")}>都不满意</button>
            <button onClick={() => decide()}>暂存未完成</button>
          </div>
        </>
      ) : (
        <div className="actions">
          <b>
            {record.decision ?? "暂存"} · {record.choice}
          </b>
          {record.choice !== "双拒" && (
            <button onClick={() => begin(record)}>继续修图</button>
          )}
          {(mini || experiment) &&
            record.complete &&
            record.rater &&
            record.choice !== "双拒" &&
            proposal.changed > 0 && (
              <button onClick={() => begin(record, true)}>
                {record.peerChanged === undefined
                  ? "配对修另一稿"
                  : "另一稿已修 · " + record.peerChanged + " 格"}
              </button>
            )}
          <button onClick={reset}>再评一次</button>
        </div>
      )}
      {record && (
        <details>
          <summary>对比旧版三稿 · 可选偏好</summary>
          <div className="qOriginals">
            {[6, 7, 8].map((i) => (
              <button
                key={i}
                aria-pressed={record.bestOriginal === i}
                onClick={async () => {
                  const stored = await store({ ...record, bestOriginal: i });
                  if (stored) setRecord(stored);
                }}
              >
                <canvas
                  ref={(c) => {
                    if (c) paint(c, results[i], w, h, false);
                  }}
                />
                {modes[i]}
                {record.bestOriginal === i ? " ✓" : ""}
              </button>
            ))}
          </div>
        </details>
      )}
      <div className="actions">
        <button
          className="primary"
          onClick={() => png(current, w, h, "当前稿")}
        >
          <Download />
          导出当前稿
        </button>
        {record && (
          <button onClick={() => png(base, w, h, "基线原稿")}>导出原稿</button>
        )}
        {!experiment && (
          <button onClick={exportReport}>
            <FileText />
            导出本机报告
          </button>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      <details>
        <summary>本机试验记录 · {(experiment?.rows ?? history).length}</summary>
        <p>
          本浏览器仅保存图纸和评测数据，不含原图。重新打开的记录无法使用原图辅助。
        </p>
        <button
          onClick={() => {
            const url = URL.createObjectURL(
              new Blob(
                [JSON.stringify(anonymousRows(experiment?.rows ?? history))],
                {
                  type: "application/json",
                },
              ),
            );
            download(url, "匿名明细.json");
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          导出匿名明细
        </button>
        {(experiment?.rows ?? history).map((e) => (
          <div className="actions" key={e.id}>
            {e.sample} · {e.algo?.startsWith("mini/") ? "小挂件 · " : ""}
            {e.category} · {e.w}×{e.h} ·{" "}
            {e.complete
              ? (e.decision ?? "已完成") + " · 净改 " + e.changed + " 格"
              : e.choice === "双拒"
                ? "都不满意 · 未完成"
                : "未完成"}
            {e.snapshot?.config.mini && e.snapshot.paletteId === paletteId && (
              <span>
                当前稿 {structure(e.snapshot.final, e.w).parts.length} 块 ·{" "}
                {structure(e.snapshot.final, e.w).weak.length} 处细连接
              </span>
            )}
            {e.snapshot?.paletteId === paletteId && (
              <>
                <button
                  onClick={() => png(e.snapshot!.final, e.w, e.h, "当前稿")}
                >
                  下载 PNG
                </button>
                {e.choice !== "双拒" && (
                  <button onClick={() => begin(e)}>打开修图</button>
                )}
              </>
            )}
          </div>
        ))}
      </details>
    </div>
  );
}
