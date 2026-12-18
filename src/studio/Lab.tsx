import { useEffect, useState } from "react";
import { Quality } from "../ui/Quality";
import { Runner } from "../algorithm/runner";
import { digest, imageFile } from "./model";
import { pickFile } from "./common";
import { type Category, CATEGORIES, hashGrid } from "../algorithm/quality";
import { structure } from "../algorithm/structure";
import {
  anonymousRows,
  load,
  report,
  sealedCoverage,
  type Entry,
} from "../storage/eval";
import { codes } from "../render/render";
import { version } from "../storage/records";
import { type Shared, Popup, Preview } from "./common";
import {
  type Sample,
  type Work,
  uid,
  palette,
  createWork,
  download,
  fileOf,
  readWork,
} from "./model";

const median = (v: number[]) => {
  v.sort((a, b) => a - b);
  return v.length
    ? Math.round((v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2)
    : null;
};
export function metrics(rows: Entry[]) {
  const filtered = (c: Entry["choice"]) =>
    rows.filter((v) => v.choice === c).length;
  const wins = filtered("候选"),
    n = wins + filtered("基线");
  const paired = rows.filter(
    (e) =>
      e.complete &&
      e.choice !== "双拒" &&
      e.selected &&
      e.rater &&
      e.peerChanged !== undefined,
  );
  const percent = (a: number, n: number) =>
    n ? ((100 * a) / n).toFixed(1) + "% (" + a + "/" + n + ")" : "暂无数据";
  const pair = (ms = false) =>
    ["基线", "候选"]
      .map((side) =>
        median(
          paired
            .filter(
              (e) => !ms || (e.editMs !== undefined && e.peerMs !== undefined),
            )
            .map((e) =>
              e.selected === side
                ? ms
                  ? e.editMs!
                  : e.changed
                : ms
                  ? e.peerMs!
                  : e.peerChanged!,
            ),
        ),
      )
      .join(" → ");
  const anon = anonymousRows(rows);
  return {
    "独立样本 / 条件":
      new Set(anon.map((r) => r.sample)).size +
      " / " +
      new Set(anon.map((r) => r.condition)).size,
    直接采用率: percent(
      rows.filter((e) => e.decision === "直接用").length,
      rows.filter((e) => e.decision).length,
    ),
    非平局候选胜率: percent(wins, n),
    "平手 / 双拒 / 未完成": [
      filtered("平手"),
      filtered("双拒"),
      rows.filter((e) => !e.complete).length,
    ].join(" / "),
    ["配对净改中位数 · " + paired.length + " 对"]: paired.length
      ? pair() + " 格"
      : "暂无数据",
    配对编辑时间中位数: paired.some(
      (e) => e.editMs !== undefined && e.peerMs !== undefined,
    )
      ? pair(true) + " ms"
      : "暂无数据",
    生成耗时中位数: rows.length
      ? median(rows.map((e) => e.ms)) + " ms"
      : "暂无数据",
  };
}
function diff(a: number[], b: number[], w: number) {
  const changes = b.map((v, i) => (v === a[i] ? -1 : codes.indexOf("H7")));
  return (
    <div className="metrics5">
      {[a, b, changes].map((g, i) => (
        <div key={i}>
          <Preview g={g} w={w} />
          {
            [
              "基线",
              "对照",
              "差异 " + changes.filter((v) => v >= 0).length + " 格",
            ][i]
          }
        </div>
      ))}
    </div>
  );
}
function risk(g: number[], w: number) {
  if (Math.max(w, g.length / w) > 36) return "";
  const r = structure(g, w);
  return " · " + r.parts.length + " 块 / " + r.weak.length + " 处细连接";
}
function Experiment({
  sample,
  src,
  close,
  persist,
}: {
  sample: Sample;
  src: string;
  close: () => void;
  persist: (s: Sample) => Promise<boolean>;
}) {
  const [result, R] = useState<{ grids: number[][]; time: number }>();
  const [message, M] = useState("正在核对来源、构图和基线…");
  const { cfg, mode, original, join } = sample.work;
  useEffect(() => {
    const runner = new Runner();
    let live = true;
    async function load() {
      if ((await digest(src)) !== sample.source)
        throw Error("文件与样本不一致，请重新选择原图。");
      if (!live) return;
      const next = await runner.run(src, cfg);
      if (mode === 7 && hashGrid(next.grids[7]) !== hashGrid(original))
        throw Error("基线已经变化，请核对版本后重新纳入。");
      if (live) R(next);
    }
    load().catch((e) => {
      if (live) M(e.message || "无法还原原条件");
    });
    return () => {
      live = false;
      runner.dispose();
    };
  }, [src, sample.source, cfg, original, mode]);
  const rows = sample.trials ?? [];
  return (
    <Popup
      title={sample.category + " · " + sample.split + " · 同条件试验"}
      wide
      close={close}
    >
      {result ? (
        <Quality
          experiment={{
            source: sample.source,
            rows,
            save: async (e) => {
              const stored = { ...e, revision: (e.revision ?? 0) + 1 };
              if (
                !(await persist({
                  ...sample,
                  trials: [stored, ...rows.filter((x) => x.id !== e.id)],
                }))
              )
                throw Error("保存失败");
              return stored;
            },
          }}
          join={join ?? true}
          onEdit={() => {}}
          category={sample.category as Category}
          setCategory={() => {}}
          config={cfg}
          results={result.grids}
          src={src}
          ms={result.time}
        />
      ) : (
        <p>{message}</p>
      )}
    </Popup>
  );
}
export function Lab({ db, write, open, notify }: Shared) {
  const [run, Run] = useState<{ id: string; src: string }>();
  const current = db.samples.find((v) => v.id === run?.id);
  const [splitFilter, Filter] = useState("");
  const [tab, T] = useState("样本"),
    [category, C] = useState("全部类型"),
    [size, Z] = useState(""),
    [algo, A] = useState("");
  const [entries] = useState(() => load()),
    [info, I] = useState<Sample>(),
    [entry, E] = useState<Entry>(),
    [enroll, B] = useState(false);
  const [work, W] = useState(db.works[0]?.id),
    [issue, D] = useState(""),
    [kind, K] = useState("动漫"),
    [license, L] = useState("仅限本机评测"),
    [split, S] = useState("调试"),
    [type, Y] = useState("");
  const p = db.works.find((v) => v.id === work);
  async function add(v: Work) {
    const source = v.fingerprint;
    if (
      db.samples.some(
        (s) =>
          (s.source === source ||
            ((v.origin === "导入" || s.work.origin === "导入") &&
              hashGrid(s.work.original) === hashGrid(v.original))) &&
          s.split !== split,
      )
    )
      return notify("该素材已有其他分组，不能跨组使用");
    const sample: Sample = {
      id: uid(),
      source,
      category: kind,
      split,
      license,
      origin: type || v.origin,
      issue,
      excluded: false,
      version:
        version +
        " · " +
        palette +
        " · " +
        (v.mode === 9 ? (v.join ? "mini/1+join" : "mini/1") : "engine") +
        " #" +
        v.mode,
      work: {
        ...v,
        original: v.baseline ?? v.original,
        source: undefined,
        ref: undefined,
        history: [],
        keep: false,
        tags: "",
        name: "样本",
      },
    };
    if (!(await write({ ...db, samples: [sample, ...db.samples] }))) {
      notify("纳入未保存，已保留填入的信息");
      return;
    }
    B(false);
    D("");
  }
  const subset = (c: string, w: number, h: number) =>
    (category === "全部类型" || category === c) &&
    (!size || size === w + "×" + h);
  const samples = db.samples.filter((s) =>
    subset(s.category, s.work.cfg.w, s.work.cfg.h),
  );
  const active = samples.filter((s) => !s.excluded);
  const coverage = sealedCoverage(db.samples.filter((s) => !s.work.cfg.mini));
  const allTrials = [
    ...(splitFilter ? [] : entries),
    ...db.samples.flatMap((s) =>
      s.excluded || (splitFilter && splitFilter !== s.split)
        ? []
        : (s.trials ?? []),
    ),
  ];
  const trial = allTrials.filter(
    (e) => subset(e.category, e.w, e.h) && (!algo || algo === e.algo),
  );
  const bad = trial.filter(
    (e) => e.choice === "双拒" || !e.complete || e.issues.length,
  );
  const sizes = new Set(
    [...db.samples.map((s) => s.work.cfg), ...allTrials].map(
      (c) => c.w + "×" + c.h,
    ),
  );
  const snap = entry?.snapshot;
  const change = (v: Sample, remove = false) =>
    write({
      ...db,
      samples: remove
        ? db.samples.filter((s) => s !== v)
        : db.samples.map((s) =>
            s === v ? { ...s, excluded: !s.excluded } : s,
          ),
    });
  return (
    <div className="page5">
      <div className="row5">
        <h1>数据实验室</h1>
        <a className="solid5" href="/?lab=1">
          算法对照与批量测试 ↗
        </a>
      </div>
      <div className="flow5">
        {["样本", "实验结果", "问题回看"].map((t) => (
          <button key={t} aria-pressed={t === tab} onClick={() => T(t)}>
            {t}
          </button>
        ))}
        <select
          aria-label="类别"
          value={category}
          onChange={(e) => C(e.target.value)}
        >
          {["全部类型", ...CATEGORIES, "文字", "其他"].map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <select
          aria-label="尺寸"
          value={size}
          onChange={(e) => Z(e.target.value)}
        >
          <option value="">所有尺寸</option>
          {[...sizes].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        {tab !== "样本" && (
          <select
            aria-label="实验分组"
            value={splitFilter}
            onChange={(e) => Filter(e.target.value)}
          >
            <option value="">全部分组及独立试验</option>
            {["调试", "验证", "封存"].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        )}
        {tab !== "样本" && (
          <select
            aria-label="算法"
            value={algo}
            onChange={(e) => A(e.target.value)}
          >
            <option value="">全部算法</option>
            {[...new Set(allTrials.map((e) => e.algo))].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        )}
      </div>
      {tab === "样本" ? (
        <>
          <div className="panel5">
            <h2>
              本机样本 · {new Set(active.map((s) => s.source)).size} 个来源 /{" "}
              {active.length} 份快照
            </h2>
            <p>
              只记录你选择的作品快照，不上传原图、不参与训练。手绘与个人改编仅供回看，不计入盲选票数。封存样本只作观察。
            </p>
            <div className="flow5">
              <button className="solid5" disabled={!p} onClick={() => B(true)}>
                从作品纳入
              </button>
              {!p && <a href="#创作">先创作一件作品</a>}
              <button
                disabled={!active.length}
                onClick={() =>
                  download(
                    "样本统计.json",
                    JSON.stringify(
                      active.map((s) => ({
                        category: s.category,
                        split: s.split,
                        version: s.version,
                        w: s.work.cfg.w,
                        h: s.work.cfg.h,
                        ms: s.work.ms,
                        changed: s.work.grid.filter(
                          (v, i) => v !== s.work.original[i],
                        ).length,
                      })),
                    ),
                    "application/json",
                  )
                }
              >
                导出匿名统计
              </button>
            </div>
          </div>
          {samples.map((s) => (
            <div className="row5 entry5" key={s.id}>
              <button className="version5" onClick={() => I(s)}>
                <Preview g={s.work.grid} w={s.work.cfg.w} />
                {s.category} · {s.origin} · {s.split}
                {s.excluded ? " · 已排除" : ""}
                {risk(s.work.grid, s.work.cfg.w)}
              </button>
              <div className="flow5">
                {!s.excluded &&
                  ["图片转图", "小挂件", "自然转图"].includes(s.origin) &&
                  CATEGORIES.includes(s.category as Category) &&
                  /^S[0-9a-f]{20}$/.test(s.source) && (
                    <button
                      className="line5"
                      onClick={() => {
                        const src = db.works.find(
                          (w) => w.fingerprint === s.source && w.source,
                        )?.source;
                        if (src) Run({ id: s.id, src });
                        else
                          pickFile(
                            async (f) =>
                              Run({ id: s.id, src: await imageFile(f) }),
                            notify,
                          );
                      }}
                    >
                      同条件盲选
                    </button>
                  )}
                <button onClick={() => change(s)}>
                  {s.excluded ? "重新纳入" : "排除"}
                </button>
                <button
                  onClick={() =>
                    confirm(
                      "删除这份样本及由它发起的试验？原作品和独立试验保留。",
                    ) && change(s, true)
                  }
                >
                  撤回并删除
                </button>
              </div>
            </div>
          ))}
        </>
      ) : (
        <>
          <p>
            数据来自本机质量试验。按样本代号去重，同图请沿用相同代号。第二稿仅作配对，顺序为基线
            → 候选。样本量和封存验证不足时只作观察。
          </p>
          <section className="panel5" aria-label="P0 封存评测覆盖">
            <h2>P0 封存评测覆盖</h2>
            <p>
              每类至少 5 张封存图，每图同一条件至少 3
              个不同、已完成且不冲突的评价者代号。
              小挂件、调试样本、跨组重复素材、匿名和未完成记录不计。
              代号不能证明真实身份或授权；覆盖达标也不代表质量达标，不会自动切换算法。
            </p>
            <ul>
              {coverage.map(
                ({ category, enrolled, covered, target, ready }) => (
                  <li key={category}>
                    {category}：{covered}/{target} 张满足覆盖（已纳入 {enrolled}{" "}
                    张）
                    {ready ? " · 覆盖达标" : " · 覆盖不足"}
                  </li>
                ),
              )}
            </ul>
          </section>
          <div className="metrics5">
            {Object.entries(metrics(trial)).map(([k, v]) => (
              <div key={k}>
                {k}
                <strong>{v}</strong>
              </div>
            ))}
          </div>
          <div className="flow5">
            <a className="solid5" href="/?lab=1&quality=1">
              进入盲选与配对手修 ↗
            </a>
            <button
              disabled={!trial.length}
              onClick={() =>
                download(
                  "匿名明细.json",
                  JSON.stringify(anonymousRows(trial)),
                  "application/json",
                )
              }
            >
              匿名明细
            </button>
            <button
              disabled={!trial.length}
              onClick={() =>
                download(
                  "试验报告.html",
                  report(trial, { version, palette: codes.length }),
                  "text/html",
                )
              }
            >
              汇总报告
            </button>
          </div>
          <h2>
            {tab === "问题回看"
              ? "双拒、未完成或有标记 · " + bad.length
              : "试验记录 · " + trial.length}
          </h2>
          {(tab === "问题回看" ? bad : trial).map((e) => (
            <button key={e.id} className="entry5" onClick={() => E(e)}>
              {e.sample} · {e.category} · {e.w} × {e.h} · {e.algo} ·{" "}
              {e.choice || "未投票"} · {e.decision || "未决定"}{" "}
              {e.snapshot && risk(e.snapshot.final, e.w)}
            </button>
          ))}
        </>
      )}
      {run && current && (
        <Experiment
          src={run.src}
          sample={current}
          close={() => Run(undefined)}
          persist={async (s) =>
            !!(await write({
              ...db,
              samples: db.samples.map((v) => (v.id === s.id ? s : v)),
            }))
          }
        />
      )}
      {enroll && p && (
        <Popup title="纳入本机样本" close={() => B(false)}>
          <div className="stack5">
            <select
              aria-label="选择作品"
              value={work}
              onChange={(e) => {
                W(e.target.value);
                Y("");
              }}
            >
              {db.works.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <select
              aria-label="素材类别"
              value={kind}
              onChange={(e) => K(e.target.value)}
            >
              {[...CATEGORIES, "文字", "其他"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <select
              aria-label="来源"
              value={type}
              onChange={(e) => Y(e.target.value)}
            >
              <option value="">{p.origin}</option>
              {["自然转图", "手绘", "AI 素材", "个人改编"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <select
              aria-label="评测分组"
              value={split}
              onChange={(e) => S(e.target.value)}
            >
              {["调试", "验证", "封存"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <input
              placeholder="使用许可"
              value={license}
              onChange={(e) => L(e.target.value)}
            />
            <input
              placeholder="难点或问题"
              value={issue}
              onChange={(e) => D(e.target.value)}
            />
            <button
              className="solid5"
              disabled={!license.trim()}
              onClick={() => add(p)}
            >
              确认纳入
            </button>
          </div>
        </Popup>
      )}
      {info && (
        <Popup wide title="冻结快照 · 原稿与修订" close={() => I(undefined)}>
          <p>
            {info.version} · {info.license} · {info.issue} · {info.work.ms} ms
          </p>
          {diff(info.work.original, info.work.grid, info.work.cfg.w)}
          <p>{JSON.stringify(info.work.cfg)}</p>
        </Popup>
      )}
      {entry && (
        <Popup
          wide
          title={entry.sample + " · " + entry.algo}
          close={() => E(undefined)}
        >
          <p>
            {entry.issues.join("、")}　{entry.ms} ms · 锁定{" "}
            {snap?.lock.length ?? 0} 格
          </p>
          {snap && "MARD-" + snap.paletteId === palette ? (
            <>
              <p>{JSON.stringify(snap.config)}</p>
              {diff(snap.base, snap.proposed, entry.w)}
              <h2>所选稿与最终稿</h2>
              {diff(
                entry.selected === "候选" ? snap.proposed : snap.base,
                snap.final,
                entry.w,
              )}
              <button
                className="solid5"
                onClick={() => {
                  const w = createWork(
                    "试验另存",
                    snap.config,
                    snap.final,
                    "评测稿",
                  );
                  w.original =
                    entry.selected === "候选" ? snap.proposed : snap.base;
                  try {
                    open({
                      ...readWork(fileOf(w)),
                      origin: "评测稿",
                      fingerprint: entry.sample,
                    });
                  } catch {
                    notify("旧稿不兼容，未写入");
                  }
                }}
              >
                另存到作品库
              </button>
            </>
          ) : (
            <p>旧记录缺少兼容的快照。</p>
          )}
        </Popup>
      )}
    </div>
  );
}
