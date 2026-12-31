import { Fragment, useId, useMemo, useState } from "react";
import { Check, Lock, Unlock, Undo2, Plus, Minus } from "lucide-react";
import {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  isSpecialOpticalPaletteId,
} from "../algorithm/color";
import { hashGrid } from "../algorithm/quality";
import {
  boardLayout,
  boardSource,
  overviewPlan,
  sliceTile,
} from "./make-tiles";
import { ChartExport } from "./print/ChartExport";
import type { PrintCatalog } from "./print/chart";
import {
  codes,
  colorCalibrated,
  colors,
  colorNamesZh,
  stats,
  paint,
  nearWhite,
} from "../render/render";
import {
  type Shared,
  type Desk,
  Popup,
  NumberBox,
  Chip,
  pickFile,
} from "./common";
import {
  uid,
  ledger,
  download,
  parseStock,
  revise,
  bulkReplace,
  specs,
  stockKey,
  materials,
  substituteForShortage,
  beadCount,
  exportWork,
  type Work,
  type DB,
} from "./model";
import "./workbench-ux.css";

export function Store({ db, write, notify }: Shared) {
  const [spec, S] = useState(specs[0]),
    [query, Q] = useState(""),
    [filter, F] = useState("全部"),
    [csv, C] = useState(""),
    [bulk, B] = useState(false),
    [log, L] = useState(false);
  const [edit, E] = useState<number>(),
    [amount, A] = useState(""),
    [preview, P] = useState<Record<string, number>>(),
    [pending, W] = useState(false),
    [saveError, SE] = useState(false);
  const val = (i: number) => db.stock[stockKey(spec, i)];
  const owned = codes.map((_, i) => val(i)).filter((x) => x !== undefined);
  async function apply(label: string, d: Record<string, number>, rev?: string) {
    if (pending) return;
    W(true);
    SE(false);
    try {
      const next = ledger(db, label, d, undefined, rev);
      if (!(await write(next))) {
        SE(true);
        return;
      }
      E(undefined);
      P(undefined);
      B(false);
      C("");
    } catch (e) {
      notify((e as Error).message);
    } finally {
      W(false);
    }
  }
  return (
    <div className="page5">
      <div className="row5">
        <h1>豆仓</h1>
        <div className="flow5">
          <button className="line5" onClick={() => L(!log)}>
            {log ? "返回库存" : "出入库流水"}
          </button>
          <button
            className="solid5"
            onClick={() => {
              B(true);
              SE(false);
              P(undefined);
            }}
          >
            <Plus />
            批量入库
          </button>
        </div>
      </div>
      {log ? (
        <div className="panel5">
          <h2>全部规格 · 出入库流水</h2>
          {!db.logs.length && <p>盘点或入库后会在这里留下记录。</p>}
          {db.logs.map((l) => (
            <div key={l.id} className="row5 entry5">
              <div>
                <b>{l.label}</b> · {new Date(l.at).toLocaleString()}
                <div>
                  {Object.entries(l.delta)
                    .map(([k, n]) => k + " " + (n >= 0 ? "+" : "") + n)
                    .join("　")}
                </div>
              </div>
              {!l.reversal &&
                (db.logs.some((t) => t.reversal === l.id) ? (
                  "已冲销"
                ) : (
                  <button
                    disabled={pending}
                    onClick={() => {
                      if (confirm("按原数量反向调整库存？"))
                        apply(
                          "冲销 · " + l.label,
                          Object.fromEntries(
                            Object.entries(l.delta).map(([k, n]) => [k, -n]),
                          ),
                          l.id,
                        );
                    }}
                  >
                    冲销
                  </button>
                ))}
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="metrics5">
            {[
              ["已盘点色号", owned.length + " / " + codes.length],
              ["库存总量", owned.reduce((a, b) => a + b, 0) + " 颗"],
              ["低库存", owned.filter((v) => v <= db.limit).length + " 色"],
            ].map(([k, n]) => (
              <div key={k}>
                {k}
                <strong>{n}</strong>
              </div>
            ))}
          </div>
          <div className="flow5">
            <select value={spec} onChange={(e) => S(e.target.value)}>
              {specs.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <input
              aria-label="搜索豆仓色号"
              placeholder="搜索色号、中文色名或十六进制"
              value={query}
              onChange={(e) => Q(e.target.value)}
            />
            <NumberBox
              label="预警线"
              min={0}
              max={999999}
              value={db.limit}
              on={(limit) => write({ ...db, limit })}
            />
            {["全部", "已有", "低库存", "未盘点"].map((t) => (
              <button key={t} aria-pressed={filter === t} onClick={() => F(t)}>
                {t}
              </button>
            ))}
          </div>
          <p>点选色号进行盘点或调整。未盘点的颜色不参与缺口计算。</p>
          <div className="stock5">
            {codes.map((code, i) => {
              const v = val(i);
              const q = query.trim();
              if (
                (q &&
                  !(code + " " + colors[i] + " " + (colorNamesZh[i] ?? ""))
                    .toLowerCase()
                    .includes(q.toLowerCase())) ||
                (filter === "已有" && !(v > 0)) ||
                (filter === "低库存" && !(v <= db.limit)) ||
                (filter === "未盘点" && v !== undefined)
              )
                return null;
              return (
                <button
                  key={i}
                  onClick={() => {
                    E(i);
                    SE(false);
                    A(v === undefined ? "" : String(v));
                  }}
                >
                  <Chip id={i} />
                  <small className={v <= db.limit ? "warn5" : ""}>
                    {v === undefined ? "未盘点" : v + " 颗"}
                  </small>
                </button>
              );
            })}
          </div>
        </>
      )}
      {edit !== undefined && (
        <Popup title="盘点库存" close={() => E(undefined)}>
          <p>
            <Chip id={edit} />　{spec}　当前 {val(edit) ?? "未盘点"}
          </p>
          <div className="flow5">
            <button onClick={() => A(String(Math.max(0, +amount - 1)))}>
              <Minus />
            </button>
            <input
              aria-label="盘点数量"
              placeholder="实际总数"
              type="number"
              min={0}
              value={amount}
              onChange={(e) => A(e.target.value)}
            />
            <button onClick={() => A(String(+amount + 1))}>
              <Plus />
            </button>
          </div>
          {saveError && <p role="status">盘点未保存，已保留输入。</p>}
          <button
            disabled={
              pending || !/^\d+$/.test(amount) || !Number.isSafeInteger(+amount)
            }
            className="solid5"
            onClick={() =>
              apply("盘点 " + codes[edit], {
                [stockKey(spec, edit)]: +amount - (val(edit) ?? 0),
              })
            }
          >
            保存盘点
          </button>
        </Popup>
      )}
      {bulk && (
        <Popup title={"批量入库 · " + spec} close={() => B(false)}>
          <p>每行填写色号和新增数量，确认后累加到当前库存。</p>
          <div className="flow5">
            <button
              onClick={() =>
                download("入库模板.csv", "\ufeff色号,数量\nA1,100", "text/csv")
              }
            >
              下载模板
            </button>
            <button
              onClick={() =>
                pickFile(
                  async (f) => {
                    C(await f.text());
                    P(undefined);
                  },
                  notify,
                  ".csv,.txt",
                )
              }
            >
              选择 CSV
            </button>
          </div>
          <textarea
            rows={5}
            placeholder={"A1,100\nH7,200"}
            value={csv}
            onChange={(e) => {
              C(e.target.value);
              P(undefined);
            }}
          />
          {saveError && <p role="status">入库未保存，已保留 CSV 内容。</p>}
          {preview ? (
            <>
              {Object.entries(preview).map(([k, n]) => (
                <p key={k}>
                  {k}　{db.stock[k] ?? "未盘点"} → {(db.stock[k] || 0) + n}
                </p>
              ))}
              <button
                className="solid5"
                disabled={pending}
                onClick={() => apply("批量入库", preview)}
              >
                确认入库
              </button>
            </>
          ) : (
            <button
              className="solid5"
              onClick={() => {
                try {
                  P(parseStock(csv, spec));
                } catch (e) {
                  notify((e as Error).message);
                }
              }}
            >
              预览入库
            </button>
          )}
        </Popup>
      )}
    </div>
  );
}
function list(p: Work, db: DB, missing = false) {
  const scan =
    p.origin === "实拍还原" || !!p.scanAppearance || !!p.scanOriginal;
  const locks = new Set(p.scanLocks?.map((l) => l.i));
  const rows = materials(p, db)
    .filter((x) => !missing || x.missing === null || x.missing > 0)
    .map(({ id, n, have, missing }) =>
      [
        p.spec,
        codes[id],
        n,
        have ?? "未盘点",
        missing ?? "待确认",
        p.ready.includes(id) ? "是" : "否",
        ...(scan
          ? [
              colorCalibrated[id] ? "估配" : "估配·未标定",
              p.scanFlags
                ?.filter(
                  (f) => f.id === id && (f.inferred || f.source === "inferred"),
                )
                .map(
                  (f) =>
                    Math.floor(f.i / p.cfg.w + 1) +
                    "行" +
                    ((f.i % p.cfg.w) + 1) +
                    "列",
                )
                .join(" ") ?? "",
              p.grid
                .flatMap((v, i) =>
                  v === id &&
                  ((p.scanAppearance?.groups[i] ?? -1) < 0 || locks.has(i))
                    ? [`${Math.floor(i / p.cfg.w) + 1}行${(i % p.cfg.w) + 1}列`]
                    : [],
                )
                .join(" "),
            ]
          : []),
      ].join(","),
    );
  download(
    p.name + (missing ? "-补货" : "-材料") + ".csv",
    "\ufeff规格,色号,需求,库存,缺口,已备" +
      (scan ? ",色号说明,推断位置,标准回退位置" : "") +
      "\n" +
      rows.join("\n"),
    "text/csv",
  );
}
export function Prepare({ db, p, update, write, notify }: Desk) {
  const rows = materials(p, db),
    [query, Q] = useState(""),
    [use, U] = useState<Record<string, number>>(),
    [pending, W] = useState(false),
    [saveError, SE] = useState(false);
  const spent = db.logs.some(
    (l) => l.batch === p.batch && !db.logs.some((a) => a.reversal === l.id),
  );
  const finished = beadCount(p) > 0 && p.done.length === beadCount(p);
  return (
    <div className="page5">
      <div className="row5">
        <h2>
          备料清单 · {p.ready.length} / {rows.length} 色已备
        </h2>
        <select
          disabled={spent}
          value={p.spec}
          onChange={(e) => update({ ...p, spec: e.target.value, ready: [] })}
        >
          {specs.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <p>
        还缺 {rows.reduce((a, b) => a + (b.missing || 0), 0)} 颗，另有{" "}
        {rows.filter((r) => r.have === undefined).length}{" "}
        色待盘点。勾选只标记备齐，不扣库存。
      </p>
      <div className="flow5">
        <input
          aria-label="搜索备料色号"
          placeholder="搜索色号或中文色名"
          value={query}
          onChange={(e) => Q(e.target.value)}
        />
        <button onClick={() => list(p, db)}>导出材料</button>
        <button onClick={() => list(p, db, true)}>补货清单</button>
        {!spent && (
          <button
            className="solid5"
            disabled={!finished}
            onClick={() => {
              SE(false);
              U(Object.fromEntries(rows.map((r) => [r.key, r.n])));
            }}
          >
            完工扣库存
          </button>
        )}
        {(spent || finished) && (
          <button
            onClick={() => {
              if (confirm("新建制作批次并清空当前跟拼进度？"))
                update({
                  ...p,
                  batch: uid(),
                  done: [],
                  ready: [],
                  board: 0,
                  focus: -1,
                });
            }}
          >
            {spent ? "已扣库存 · 再做一次" : "新建批次"}
          </button>
        )}
      </div>
      <div className="panel5">
        <div className="supply5">
          {["色号", "需要", "库存", "缺口", "已备"].map((v) => (
            <b key={v}>{v}</b>
          ))}
        </div>
        {rows
          .filter((r) => {
            const q = query.trim();
            if (!q) return true;
            return (
              codes[r.id].includes(q.toUpperCase()) ||
              colorNamesZh[r.id]?.includes(q)
            );
          })
          .map(({ id, n, have, missing }) => (
            <button
              key={id}
              className="supply5"
              aria-pressed={p.ready.includes(id)}
              onClick={() =>
                update({
                  ...p,
                  ready: p.ready.includes(id)
                    ? p.ready.filter((i) => i !== id)
                    : [...p.ready, id],
                })
              }
            >
              <Chip id={id} />
              <span>{n}</span>
              <span>{have ?? "未盘点"}</span>
              <span className={missing ? "warn5" : ""}>
                {missing ?? "待确认"}
              </span>
              <span>{p.ready.includes(id) ? "✓" : "○"}</span>
            </button>
          ))}
      </div>
      {!spent &&
        (() => {
          const subs = rows
            .filter((r) => (r.missing ?? 0) > 0)
            .flatMap((r) => {
              const sub = substituteForShortage(p, db, r.id);
              return sub ? [{ from: r.id, missing: r.missing!, sub }] : [];
            });
          return subs.length ? (
            <div className="panel5">
              <h3>豆仓有货平替建议</h3>
              {!!p.scanLocks?.length && (
                <small>平替跳过已锁定位置，锁格仍需按原色备料。</small>
              )}
              {subs.map(({ from, missing, sub }) => (
                <div key={from} className="row5">
                  <span>
                    <Chip id={from} /> 缺 {missing} 颗 → 可换有货{" "}
                    <Chip id={sub.id} />
                    （色差 ΔE00 {sub.deltaE00.toFixed(1)}
                    ，库存 {sub.have}）
                  </span>
                  <button
                    className="line5"
                    onClick={() =>
                      update(revise(p, bulkReplace(p, from, sub.id)))
                    }
                  >
                    替换 {codes[from]} → {codes[sub.id]}
                  </button>
                </div>
              ))}
            </div>
          ) : null;
        })()}
      {use && (
        <Popup title="确认本批实际消耗" close={() => U(undefined)}>
          <p>可修改实际用量或将未使用色设为 0。库存不足时请先去豆仓补录。</p>
          {rows.map(({ id, key, have }) => (
            <div className="row5" key={id}>
              <Chip id={id} /> 库存 {have ?? "未盘点"}
              <NumberBox
                label={codes[id] + " 消耗"}
                value={use[key]}
                min={0}
                max={999999}
                on={(n) => U((v) => ({ ...v, [key]: n }))}
              />
            </div>
          ))}
          {saveError && <p role="status">扣减未保存，已保留实际用量。</p>}
          <button
            className="solid5"
            disabled={pending}
            onClick={async () => {
              W(true);
              SE(false);
              try {
                const delta = Object.fromEntries(
                  Object.entries(use)
                    .filter(([, n]) => n)
                    .map(([k, n]) => [k, -n]),
                );
                if (await write(ledger(db, p.name + " · 完工", delta, p.batch)))
                  U(undefined);
                else SE(true);
              } catch {
                notify("库存不足、用量为空或已扣减，未写入");
              } finally {
                W(false);
              }
            }}
          >
            确认扣减
          </button>
        </Popup>
      )}
    </div>
  );
}
export function Follow({ p, update }: Desk) {
  const [locked, L] = useState(false),
    [last, A] = useState<number[]>(),
    [zoom, Z] = useState(1);
  const { w, h } = p.cfg,
    layout = useMemo(() => boardLayout(w, h, p.bw, p.bh), [w, h, p.bw, p.bh]),
    plates = layout.tiles,
    boardIndex = Math.max(0, Math.min(plates.length - 1, p.board)),
    {
      indices: part,
      data,
      tileW: cols,
      x0,
      y0,
      position,
    } = useMemo(
      () => sliceTile(layout, boardIndex, p.grid, false),
      [layout, boardIndex, p.grid],
    );
  const items = stats(data),
    focus = items.some(([id]) => id === p.focus) ? p.focus : items[0]?.[0];
  const done = new Set(p.done),
    remaining = part.filter((i, k) => data[k] === focus && !done.has(i));
  function mark(next: number[]) {
    A(p.done);
    update({ ...p, focus, done: next });
  }
  const count = beadCount(p),
    all = count === p.done.length;
  return (
    <div className="follow5">
      <div className="stack5">
        <div className="strip5">
          <button onClick={() => L(!locked)}>
            {locked ? <Lock /> : <Unlock />}
            {locked ? "已锁定" : "锁画布"}
          </button>
          <button onClick={() => Z(Math.max(0.5, zoom - 0.5))}>
            <Minus />
          </button>
          {zoom}×
          <button onClick={() => Z(Math.min(5, zoom + 0.5))}>
            <Plus />
          </button>
          <button
            disabled={locked || !last}
            onClick={() => {
              update({ ...p, done: last! });
              A(undefined);
            }}
          >
            <Undo2 />
            回退
          </button>
          <b>
            {all
              ? "全部完成"
              : p.done.length +
                " / " +
                count +
                " 颗 · " +
                Math.floor((100 * p.done.length) / count) +
                "%"}
          </b>
        </div>
        <div key={p.board} className="scroll5">
          <div
            className="board5"
            style={{
              gridTemplateColumns: "32px repeat(" + cols + ", 1fr)",
              width: 32 + cols * 44 * zoom,
            }}
          >
            <b className="axis5 corner5">行/列</b>
            {part.slice(0, cols).map((i, k) => (
              <b className="axis5" key={"c" + i}>
                {position(k).x + 1}
              </b>
            ))}
            {part.map((i, k) => {
              const id = data[k],
                { x, y } = position(k);
              return (
                <Fragment key={i}>
                  {x === x0 && <b className="axis5 rowAxis5">{y + 1}</b>}
                  <button
                    title={"第 " + (y + 1) + " 行 第 " + (x + 1) + " 列"}
                    disabled={locked || id < 0}
                    style={{
                      background: colors[id],
                      opacity: id === focus ? 1 : 0.23,
                      boxShadow:
                        id >= 0 && nearWhite[id]
                          ? "inset 0 0 0 3px #6f858c"
                          : undefined,
                    }}
                    onClick={() => {
                      if (id !== focus) {
                        update({ ...p, focus: id });
                        return;
                      }
                      mark(
                        done.has(i)
                          ? p.done.filter((j) => j !== i)
                          : [...p.done, i],
                      );
                    }}
                  >
                    {id >= 0 && <span>{done.has(i) ? "✓" : codes[id]}</span>}
                  </button>
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>
      <div className="inspector5 stack5">
        <div className="flow5">
          <NumberBox
            label="板宽"
            value={p.bw}
            on={(bw) => update({ ...p, bw, board: 0 })}
          />
          <NumberBox
            label="板高"
            value={p.bh}
            on={(bh) => update({ ...p, bh, board: 0 })}
          />
        </div>
        <select
          aria-label="切换板"
          value={boardIndex}
          onChange={(e) => update({ ...p, board: +e.target.value })}
        >
          {plates.map((_, i) => (
            <option key={i} value={i}>
              第 {i + 1} 板 / {plates.length}
            </option>
          ))}
        </select>
        <small>
          起点 · 第 {y0 + 1} 行，第 {x0 + 1} 列
        </small>
        {focus !== undefined ? (
          <>
            <b>
              <Chip id={focus} /> · 余 {remaining.length} 颗
            </b>
            <button
              disabled={locked || !remaining.length}
              className="solid5"
              onClick={() => mark([...p.done, ...remaining])}
            >
              <Check />
              本板此色完成
            </button>
            {items.map(([id, n]) => (
              <button
                key={id}
                aria-pressed={id === focus}
                onClick={() => update({ ...p, focus: id })}
              >
                <Chip id={id} />
                {
                  part.filter((i, k) => data[k] === id && done.has(i)).length
                } / {n}
              </button>
            ))}
            {part.every((i, k) => data[k] < 0 || done.has(i)) && (
              <b>本板已完成</b>
            )}
          </>
        ) : (
          <p>本板为空</p>
        )}
        {all && (
          <button
            className="solid5"
            onClick={() => update({ ...p, stage: "备料" })}
          >
            完工 · 核对用量
          </button>
        )}
      </div>
    </div>
  );
}
export function exportBoardPlan(
  w: number,
  h: number,
  bw: number,
  bh: number,
  parts: number[][],
  canvasW: number,
  canvasH: number,
) {
  return overviewPlan(boardLayout(w, h, bw, bh, parts), canvasW, canvasH);
}
const catalog291: PrintCatalog = {
  label: CATALOG_MARD_291,
  colors: codes.map((code, i) => ({
    code,
    hex: colors[i],
    name: colorNamesZh[i],
  })),
};
const catalog249: PrintCatalog = {
  label: CATALOG_MARD_249,
  colors: catalog291.colors,
};
const catalog221: PrintCatalog = {
  label: CATALOG_MARD_221,
  colors: codes.slice(0, CORE_PALETTE_COUNT).map((code, i) => ({
    code,
    hex: colors[i],
    name: colorNamesZh[i],
  })),
};

export function Output({
  p,
  db,
  update,
  close,
  printCatalog,
  printNote,
}: {
  p: Work;
  db: DB;
  update?: (next: Work) => void;
  close: () => void;
  printCatalog?: PrintCatalog;
  printNote?: string;
}) {
  const [mirror, M] = useState(false),
    [original, O] = useState(false),
    [index, I] = useState(0),
    [seamOn, S] = useState(true),
    [view, V] = useState<"overview" | "single">("overview");
  const hintBase = useId();
  const orig = original ? p.scanOriginal : undefined;
  const viewState = original ? orig : p;
  const { w, h } = orig ?? p.cfg,
    layout = useMemo(() => boardLayout(w, h, p.bw, p.bh), [w, h, p.bw, p.bh]),
    { tiles: parts, cols: boardCols, rows: boardRows } = layout,
    safeIndex = Math.max(0, Math.min(parts.length - 1, index)),
    { src, grid: g } = useMemo(
      () =>
        boardSource(
          orig ? { grid: p.grid, original: orig.grid, cfg: { w } } : p,
          original,
          mirror,
        ),
      [p.grid, p.original, w, original, mirror, orig],
    );
  const [simulate, setSimulate] = useState(true);
  const sourceIndex = (i: number) => (mirror ? i + w - 1 - 2 * (i % w) : i);
  const lockedIndices = new Set(viewState?.scanLocks?.map((f) => f.i));
  const fills =
    simulate && viewState?.scanAppearance
      ? g.map((id, i) => {
          const view = viewState.scanAppearance!;
          return id < 0
            ? ""
            : lockedIndices.has(sourceIndex(i))
              ? colors[id]
              : (view.swatches[view.groups[sourceIndex(i)]] ?? colors[id]);
        })
      : undefined;
  const fallback = fills
    ? g.flatMap((id, i) =>
        id >= 0 &&
        ((viewState?.scanAppearance?.groups[sourceIndex(i)] ?? -1) < 0 ||
          lockedIndices.has(sourceIndex(i)))
          ? [i]
          : [],
      )
    : undefined;
  const inferred = viewState?.scanFlags
    ?.filter(
      (f) => (f.source === "inferred" || f.inferred) && src[f.i] === f.id,
    )
    .map((f) => sourceIndex(f.i));
  const scan =
    p.origin === "实拍还原" || !!p.scanOriginal || !!p.scanAppearance;
  const card = viewState?.catalogVersion ?? p.catalogVersion;
  const multi = parts.length > 1;
  const currentPart = parts[safeIndex];
  function setBoard(bw: number, bh: number) {
    if (!update) return;
    if (bw === p.bw && bh === p.bh) return;
    update({ ...p, bw, bh, board: 0 });
    I(0);
  }
  const title =
    p.name +
    "-" +
    hashGrid(src) +
    (original ? "-原稿" : "-当前稿") +
    (mirror ? "-镜像" : "") +
    "-" +
    w +
    "x" +
    h;
  function paintSheet(c: HTMLCanvasElement, k: number, print = true) {
    const part = parts[k] ? sliceTile(layout, k, g, seamOn) : undefined;
    paint(
      c,
      part?.data ?? g,
      part?.tileW ?? w,
      part?.tileH ?? h,
      print,
      print,
      print
        ? {
            fills:
              part && fills
                ? part.data.map(
                    (_, i) =>
                      fills[
                        (part.y0 + Math.floor(i / part.tileW)) * w +
                          part.x0 +
                          (i % part.tileW)
                      ],
                  )
                : fills,
            offsetX: part?.x0 ?? 0,
            offsetY: part?.y0 ?? 0,
            seam: part?.seam,
            boardMap:
              part && multi
                ? { rows: boardRows, cols: boardCols, current: k }
                : undefined,
          }
        : { fills },
    );
  }
  function render(k = -1, print = true) {
    const c = document.createElement("canvas");
    paintSheet(c, k, print);
    return c;
  }
  const has = g.some((v) => v >= 0);
  function printSheets() {
    if (parts.length > 100)
      return alert("分页超过 100 页，请增大板宽或板高，或选择单板导出。");
    const win = window.open("", "_blank");
    if (!win) return alert("请允许打印窗口");
    const d = win.document;
    d.title = title;
    const style = d.createElement("style");
    style.textContent =
      "@page{size:A4 portrait;margin:10mm}body{margin:0;font:14px sans-serif}div{break-after:page}div:last-child{break-after:auto}canvas{display:block;max-width:185mm;max-height:253mm;margin:auto}";
    d.head.append(style);
    parts.forEach(({ x0, y0 }, k) => {
      const el = d.createElement("div");
      el.textContent =
        title +
        " · 第 " +
        (k + 1) +
        " / " +
        parts.length +
        " 板 · 起点行 " +
        (y0 + 1) +
        " 列 " +
        (x0 + 1);
      el.append(render(k));
      d.body.append(el);
    });
    win.focus();
    win.print();
  }
  function drawOverview(c: HTMLCanvasElement) {
    paint(c, g, w, h, true, false, { fills });
    if (!multi) return;
    const plan = overviewPlan(layout, c.width, c.height);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.strokeStyle = "#d6402f";
    ctx.lineWidth = Math.max(2, c.width / 320);
    const dash = Math.max(5, c.width / 140);
    ctx.setLineDash([dash, Math.max(3, dash * 0.65)]);
    ctx.beginPath();
    for (const x of plan.vertical) {
      const px = (x / w) * c.width;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, c.height);
    }
    for (const y of plan.horizontal) {
      const py = (y / h) * c.height;
      ctx.moveTo(0, py);
      ctx.lineTo(c.width, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    const cur = plan.badges[safeIndex];
    if (cur) {
      const bwpx = (cur.cols / w) * c.width,
        bhpx = (cur.rows / h) * c.height,
        lw = Math.max(3, c.width / 160);
      ctx.strokeStyle = "#225ccc";
      ctx.lineWidth = lw;
      ctx.strokeRect(
        cur.x + lw / 2,
        cur.y + lw / 2,
        Math.max(1, bwpx - lw),
        Math.max(1, bhpx - lw),
      );
    }
    const fs = Math.max(11, Math.round(c.width / 34));
    ctx.font = "bold " + fs + "px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const b of plan.badges) {
      if (!b.showBadge) continue;
      const padX = fs * 0.5,
        padY = fs * 0.32,
        tw = ctx.measureText(b.label).width,
        bw2 = tw + padX * 2,
        bh2 = fs + padY * 2;
      const bx = b.x + fs * 0.35,
        by = b.y + fs * 0.35;
      ctx.fillStyle = "rgba(18,27,25,0.82)";
      ctx.fillRect(bx, by, bw2, bh2);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(b.label, bx + bw2 / 2, by + bh2 / 2 + 0.5);
    }
    ctx.restore();
  }
  function pickOverview(e: React.MouseEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const cx = Math.min(
      w - 1,
      Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * w)),
    );
    const cy = Math.min(
      h - 1,
      Math.max(0, Math.floor(((e.clientY - r.top) / r.height) * h)),
    );
    const k = layout.indexAt(cx, cy);
    if (k >= 0 && k < parts.length) I(k);
  }
  return (
    <Popup title="导出作品" close={close} wide>
      <div className="uxOutput5">
        <div className="uxOutputPreview5">
          <div className="flow5">
            {viewState?.scanAppearance && (
              <label>
                <input
                  type="checkbox"
                  checked={simulate}
                  onChange={(e) => setSimulate(e.target.checked)}
                />
                模拟照片填色（取消使用标准色，备料编号不变）
              </label>
            )}
            <button aria-pressed={!original} onClick={() => O(false)}>
              当前稿
            </button>
            <button aria-pressed={original} onClick={() => O(true)}>
              原稿
            </button>
            <label>
              <input
                type="checkbox"
                checked={mirror}
                onChange={() => M(!mirror)}
              />{" "}
              左右镜像
            </label>
          </div>
          <div
            className="uxPreviewSwitch5"
            role="group"
            aria-label="导出预览模式"
          >
            <button
              type="button"
              aria-pressed={view === "overview"}
              onClick={() => V("overview")}
            >
              全图分板总览
            </button>
            <button
              type="button"
              aria-pressed={view === "single"}
              onClick={() => V("single")}
            >
              单板分页预览
            </button>
          </div>
          {view === "overview" ? (
            <div className="uxOverviewWrap5">
              <canvas
                className="uxOverview5"
                aria-label="全图分板总览预览"
                ref={(c) => {
                  if (c) drawOverview(c);
                }}
                onClick={pickOverview}
              />
            </div>
          ) : (
            <div className="uxSingleWrap5">
              <div className="stack5">
                <p>
                  正在预览：第 {safeIndex + 1} / {parts.length} 板 · 起点行{" "}
                  {currentPart.y0 + 1} 列 {currentPart.x0 + 1}（
                  {currentPart.tileW} × {currentPart.tileH} 格）
                </p>
                {parts.length > 1 && parts.length <= 16 && (
                  <div className="uxBoardPills5">
                    {parts.map((_, k) => (
                      <button
                        key={k}
                        type="button"
                        aria-label={"P" + (k + 1)}
                        aria-pressed={safeIndex === k}
                        onClick={() => I(k)}
                      >
                        P{k + 1}
                      </button>
                    ))}
                  </div>
                )}
                <div className="flow5">
                  <button
                    type="button"
                    disabled={safeIndex <= 0}
                    onClick={() => I(safeIndex - 1)}
                  >
                    上一板
                  </button>
                  <button
                    type="button"
                    disabled={safeIndex >= parts.length - 1}
                    onClick={() => I(safeIndex + 1)}
                  >
                    下一板
                  </button>
                  <select
                    aria-label="预览板"
                    value={safeIndex}
                    onChange={(e) => I(+e.target.value)}
                  >
                    {parts.map((_, k) => (
                      <option value={k} key={k}>
                        第 {k + 1} 板
                      </option>
                    ))}
                  </select>
                </div>
                <canvas
                  className="uxSingle5"
                  aria-label="单板分页预览"
                  ref={(c) => {
                    if (!c) return;
                    paintSheet(c, safeIndex);
                  }}
                />
              </div>
            </div>
          )}
          <p>
            {title}　共 {parts.length} 页 · {boardCols} 列 × {boardRows}{" "}
            行分板（从左到右、从上到下，按页缩放，非实物比例）。
          </p>
          {update && (
            <div className="flow5">
              <button
                type="button"
                aria-pressed={p.bw === 29 && p.bh === 29}
                onClick={() => setBoard(29, 29)}
              >
                29×29
              </button>
              <button
                type="button"
                aria-pressed={p.bw === 52 && p.bh === 52}
                onClick={() => setBoard(52, 52)}
              >
                52×52
              </button>
              <button
                type="button"
                aria-pressed={parts.length === 1}
                onClick={() => setBoard(w, h)}
              >
                整图单页
              </button>
              <NumberBox
                label="单板宽"
                value={p.bw}
                min={1}
                max={w}
                on={(bw) => setBoard(bw, p.bh)}
              />
              <NumberBox
                label="单板高"
                value={p.bh}
                min={1}
                max={h}
                on={(bh) => setBoard(p.bw, bh)}
              />
            </div>
          )}
          {multi && (
            <label>
              <input
                type="checkbox"
                checked={seamOn}
                onChange={() => S(!seamOn)}
              />{" "}
              显示邻板拼接校准边
            </label>
          )}
        </div>
        <div className="uxOutputSide5">
          {(() => {
            const usesExt = g.some((id) => id >= CORE_PALETTE_COUNT);
            const usesSpecial = g.some((id) => isSpecialOpticalPaletteId(id));
            const activeCatalog =
              printCatalog ??
              (card === CATALOG_MARD_221 && !usesExt
                ? catalog221
                : card === CATALOG_MARD_249 && !usesSpecial
                  ? catalog249
                  : catalog291);
            const catalogUnknown =
              card !== undefined &&
              card !== CATALOG_MARD_221 &&
              card !== CATALOG_MARD_249 &&
              card !== CATALOG_MARD_291 &&
              card !== activeCatalog.label;
            const autoNote =
              printNote ??
              (viewState?.scanOcclusion && usesExt
                ? "实拍含遮挡推断补色；P/Q/R/T/Y/ZG 扩展色为社区参考色值，请对照实物色卡取豆。"
                : viewState?.scanOcclusion
                  ? "实拍含遮挡，补色为推断。请对照原照按色号取豆，屏幕色仅供参考。"
                  : usesExt
                    ? "含 MARD 291 扩展色（社区参考色值，未经实物光谱标定），备豆前请核对实物色卡。"
                    : undefined);
            return (
              <>
                <ChartExport
                  input={{
                    title:
                      p.name +
                      (original ? " · 原稿" : "") +
                      (mirror ? " · 镜像" : ""),
                    w,
                    h,
                    grid: g,
                    catalog: activeCatalog,
                    calibrated: scan ? colorCalibrated : undefined,
                    fills,
                    inferred,
                    fallback,
                    note:
                      [
                        fills
                          ? "模拟填色，色号估配。图例左实采右标准，单色为标准回退。按编号备料。"
                          : scan
                            ? "标准填色，色号估配。"
                            : "",
                        inferred?.length ? "左上角标记为推断格。" : "",
                        fallback?.length ? "右上角标记为标准回退。" : "",
                        autoNote,
                      ]
                        .filter(Boolean)
                        .join("") || undefined,
                  }}
                  filename={title}
                  disabled={!has || catalogUnknown}
                />
                {catalogUnknown && (
                  <p role="alert">
                    找不到此作品的色卡版本，已暂停高清图纸导出。
                  </p>
                )}
              </>
            );
          })()}
          <div className="uxExportSection5">
            <h3>完整全图导出（不切分）</h3>
            <div className="uxExportGrid5">
              <button
                type="button"
                className="solid5 uxExportBtn5"
                aria-label="色号图纸 PNG"
                aria-describedby={hintBase + "-chart"}
                disabled={!has}
                onClick={() => download(title + ".png", render().toDataURL())}
              >
                <b>色号图纸 PNG</b>
                <small id={hintBase + "-chart"}>
                  保存整幅完整施工图（含网格、色号与色卡统计）
                </small>
              </button>
              <button
                type="button"
                className="uxExportBtn5"
                aria-label="成品 PNG"
                aria-describedby={hintBase + "-finished"}
                disabled={!has}
                onClick={() =>
                  download(title + "-成品.png", render(-1, false).toDataURL())
                }
              >
                <b>成品 PNG</b>
                <small id={hintBase + "-finished"}>
                  保存完整无网格纯色成品图（适合分享与相册存档）
                </small>
              </button>
            </div>
          </div>
          <div className="uxExportSection5">
            <h3
              aria-label={"分板施工图纸（共 " + parts.length + " 页）"}
              data-ux-pages={parts.length}
            >
              分板施工图纸
            </h3>
            <div className="uxExportGrid5">
              <button
                type="button"
                className="uxExportBtn5"
                aria-label="打印 / 存为 PDF"
                aria-describedby={hintBase + "-print"}
                disabled={!has}
                onClick={printSheets}
              >
                <b>打印 / 存为 PDF</b>
                <small id={hintBase + "-print"}>
                  A4 分页打印全部 {parts.length} 张施工图纸（含标尺与拼接边）
                </small>
              </button>
              <button
                type="button"
                className="uxExportBtn5"
                aria-label="单板 PNG"
                aria-describedby={hintBase + "-single"}
                disabled={!has}
                onClick={() =>
                  download(
                    title + "-板" + (safeIndex + 1) + ".png",
                    render(safeIndex).toDataURL(),
                  )
                }
              >
                <b>单板 PNG</b>
                <small id={hintBase + "-single"}>
                  仅下载当前选定的第 {safeIndex + 1}/{parts.length} 板施工图 PNG
                </small>
              </button>
            </div>
          </div>
          <div className="uxExportSection5">
            <h3>材料与工程备份</h3>
            <div className="uxExportGrid5">
              <button
                type="button"
                className="uxExportBtn5"
                aria-label="材料清单"
                aria-describedby={hintBase + "-list"}
                disabled={!has}
                onClick={() =>
                  list(
                    {
                      ...p,
                      grid: g,
                      cfg: { ...p.cfg, w, h },
                      catalogVersion: card,
                      scanLocks: viewState?.scanLocks?.map((f) => ({
                        ...f,
                        i: sourceIndex(f.i),
                      })),
                      scanAppearance: viewState?.scanAppearance && {
                        ...viewState.scanAppearance,
                        groups: g.map(
                          (_, i) =>
                            viewState.scanAppearance!.groups[sourceIndex(i)],
                        ),
                      },
                      scanFlags: viewState?.scanFlags?.map((f) => ({
                        ...f,
                        i: sourceIndex(f.i),
                      })),
                      name: title,
                      ready: original ? [] : p.ready,
                    },
                    db,
                  )
                }
              >
                <b>材料清单</b>
                <small id={hintBase + "-list"}>
                  导出各色号需求颗数与豆仓缺口统计表（.csv）
                </small>
              </button>
              <button
                type="button"
                className="uxExportBtn5"
                aria-label="完整作品文件"
                aria-describedby={hintBase + "-file"}
                onClick={() => exportWork(p)}
              >
                <b>完整作品文件</b>
                <small id={hintBase + "-file"}>
                  备份可二次编辑的 .douge.json 工程（含进度，不含参考图）
                </small>
              </button>
            </div>
          </div>
          <p className="uxExportNote5">
            作品文件保留当前稿、原稿和进度，不含参考图。镜像仅作用于输出图片与打印。
          </p>
        </div>
      </div>
    </Popup>
  );
}
