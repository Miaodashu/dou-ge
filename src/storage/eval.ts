import type { Config } from "../algorithm/runner";
import { CATEGORIES, type Category } from "../algorithm/quality";
// P0 S3: local, versioned quality evaluation. Stored separately from the
// laboratory archive, never uploaded, and never contains images or paths.
export const KEY = "douge-quality-eval-v1";
export const FORMAT = "douge-quality-eval-1";
export type Decision = "直接用" | "还要修" | "都不满意";
export type Entry = {
  id: string;
  revision?: number;
  created: number;
  sample: string;
  rater?: string;
  category: Category;
  w: number;
  h: number;
  max: number;
  ink: number;
  remove: boolean;
  version: string;
  palette: number;
  algo: string;
  baseline: string;
  candidate: string;
  changed: number;
  ms: number;
  decision?: Decision;
  issues: string[];
  complete: boolean;
  bestOriginal?: number;
  choice?: "基线" | "候选" | "平手" | "双拒";
  selected?: "基线" | "候选";
  editMs?: number;
  peerChanged?: number;
  peerMs?: number;
  snapshot?: {
    config: Config;
    base: number[];
    proposed: number[];
    final: number[];
    peer?: number[];
    lock: number[];
    references: number[][];
    paletteId: string;
  };
};
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const DECISIONS: Decision[] = ["直接用", "还要修", "都不满意"];
export function validSample(code: unknown): code is string {
  return typeof code === "string" && /^[A-Za-z0-9_-]{2,24}$/.test(code);
}

type CoverageSample = {
  source: string;
  split: string;
  category: string;
  excluded: boolean;
  trials?: Entry[];
};

// Coverage is an enrolment sanity check, not a quality gate. A source can
// count only once and must have three labelled, completed votes under one
// condition, not votes assembled across different configurations.
export function sealedCoverage(samples: CoverageSample[]) {
  const placements = new Map<string, Set<string>>();
  for (const sample of samples) {
    if (sample.excluded) continue;
    if (!placements.has(sample.source))
      placements.set(sample.source, new Set());
    placements.get(sample.source)!.add(sample.category + "/" + sample.split);
  }
  return CATEGORIES.map((category) => {
    const sources = new Map<string, Map<string, Map<string, Set<string>>>>();
    for (const sample of samples) {
      if (
        sample.excluded ||
        sample.split !== "封存" ||
        sample.category !== category ||
        !validSample(sample.source) ||
        placements.get(sample.source)?.size !== 1
      )
        continue;
      if (!sources.has(sample.source)) sources.set(sample.source, new Map());
      const conditions = sources.get(sample.source)!;
      for (const row of sample.trials ?? []) {
        if (
          row.algo !== "quality/1" ||
          row.sample !== sample.source ||
          row.category !== category ||
          !validSample(row.rater) ||
          row.complete !== true ||
          !["直接用", "还要修"].includes(row.decision ?? "") ||
          !["基线", "候选", "平手"].includes(row.choice ?? "") ||
          !row.snapshot?.config ||
          !row.snapshot.paletteId ||
          !row.baseline ||
          !row.candidate
        )
          continue;
        const condition = JSON.stringify([
          row.algo,
          row.version,
          row.snapshot.config,
          row.snapshot.paletteId,
          row.snapshot.lock,
          row.baseline,
          row.candidate,
        ]);
        if (!conditions.has(condition)) conditions.set(condition, new Map());
        const raters = conditions.get(condition)!;
        const rater = row.rater.toLowerCase();
        if (!raters.has(rater)) raters.set(rater, new Set());
        raters.get(rater)!.add(row.choice! + "/" + row.decision);
      }
    }
    const covered = [...sources.values()].filter((conditions) =>
      [...conditions.values()].some(
        (raters) =>
          [...raters.values()].filter((votes) => votes.size === 1).length >= 3,
      ),
    ).length;
    return {
      category,
      enrolled: sources.size,
      covered,
      target: 5,
      ready: covered >= 5,
    };
  });
}

export function createEntry(input: Partial<Entry> & { sample?: unknown }) {
  if (!validSample(input.sample))
    throw Error("样本代号须为 2–24 位字母、数字、下划线或连字符，不含路径");
  const e: Entry = {
    id:
      typeof input.id === "string" && input.id
        ? input.id
        : "Q" +
          Date.now().toString(36) +
          Math.random().toString(36).slice(2, 6),
    created: input.created ?? Date.now(),
    sample: input.sample,
    rater: validSample(input.rater) ? input.rater : undefined,
    category: CATEGORIES.includes(input.category as Category)
      ? (input.category as Category)
      : "人像",
    w: Math.max(1, Math.round(input.w ?? 29)),
    h: Math.max(1, Math.round(input.h ?? 29)),
    max: Math.max(2, Math.round(input.max ?? 12)),
    ink: Math.max(0, Math.round(input.ink ?? 65)),
    remove: input.remove ?? true,
    version: String(input.version ?? "0.4.0"),
    palette: Math.max(1, Math.round(input.palette ?? 221)),
    algo: String(input.algo ?? ""),
    baseline: String(input.baseline ?? ""),
    candidate: String(input.candidate ?? ""),
    changed: Math.max(0, Math.round(input.changed ?? 0)),
    ms: Math.max(0, Math.round(input.ms ?? 0)),
    decision: DECISIONS.includes(input.decision as Decision)
      ? (input.decision as Decision)
      : undefined,
    issues: Array.isArray(input.issues)
      ? input.issues
          .filter((t): t is string => typeof t === "string")
          .slice(0, 8)
      : [],
    complete: input.complete === true && input.decision !== "都不满意",
    bestOriginal: input.bestOriginal,
    choice: input.choice,
    selected: input.selected,
    editMs: input.editMs,
    snapshot: input.snapshot,
  };
  return e;
}
export function load(store?: Store, strict = false): Entry[] {
  try {
    const raw = (store ?? localStorage).getItem(KEY);
    if (raw === null) return [];
    const doc = JSON.parse(raw);
    if (!doc || doc.format !== FORMAT || !Array.isArray(doc.entries))
      throw Error("评测记录格式错误");
    const valid = doc.entries.filter(
      (e: Entry) =>
        e &&
        typeof e.id === "string" &&
        validSample(e.sample) &&
        CATEGORIES.includes(e.category),
    );
    if (strict && valid.length !== doc.entries.length)
      throw Error("评测记录不完整");
    return valid.map((e: Entry) =>
      e.decision === "都不满意" ? { ...e, complete: false } : e,
    );
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}
export function save(entry: Entry, store: Store = localStorage) {
  const current = load(store, true);
  const previous = current.find((e) => e.id === entry.id);
  const revision = previous?.revision ?? 0;
  if ((entry.revision ?? 0) !== revision)
    throw Error("记录已更新，请先导出并重新打开");
  const entries = current.filter((e) => e.id !== entry.id);
  entries.unshift({ ...entry, revision: revision + 1 });
  const doc = { format: FORMAT, entries };
  store.setItem(KEY, JSON.stringify(doc));
  return doc;
}
export function clear(store: Store = localStorage) {
  store.removeItem(KEY);
}
const median = (list: number[]) => {
  if (!list.length) return 0;
  const s = [...list].sort((a, b) => a - b),
    m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export function summary(entries: Entry[]) {
  const blank = () => ({
    直接用: 0,
    还要修: 0,
    都不满意: 0,
    未决定: 0,
  });
  const byCategory = new Map(CATEGORIES.map((c) => [c, blank()]));
  for (const e of entries)
    byCategory.get(e.category)![e.decision ?? "未决定"]++;
  const unfinished = entries.filter((e) => !e.complete).length;
  const finished = entries.filter(
    (e) => e.complete && e.decision !== "都不满意",
  );
  return {
    total: entries.length,
    byCategory,
    unfinished,
    decided: entries.filter((e) => e.decision).length,
    changed: finished.length
      ? [
          {
            n: finished.length,
            median: median(finished.map((e) => e.changed)),
            max: Math.max(...finished.map((e) => e.changed)),
          },
        ]
      : [],
    ms: median(entries.map((e) => e.ms)),
  };
}
const esc = (v: unknown) =>
  String(v).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
export function report(
  entries: Entry[],
  meta: { version: string; palette: number },
) {
  const s = summary(entries);
  const miniGroups = ["mini/1+join", "mini/1"]
    .flatMap((algo) =>
      CATEGORIES.map((category) => {
        const group = entries.filter(
          (e) => e.algo === algo && e.category === category,
        );
        if (!group.length) return "";
        const n = (choice: Entry["choice"]) =>
          group.filter((e) => e.choice === choice).length;
        const votes = n("候选") + n("基线");
        const paired = group.filter(
          (e) =>
            e.complete &&
            e.choice !== "双拒" &&
            e.rater &&
            e.selected &&
            e.peerChanged !== undefined,
        );
        const pairedMedians = paired.length
          ? ["基线", "候选"]
              .map((side) =>
                median(
                  paired.map((e) =>
                    e.selected === side ? e.changed : e.peerChanged!,
                  ),
                ),
              )
              .join(" → ") +
            " 格 / " +
            paired.length +
            " 对"
          : "暂无配对";
        const edits = ["基线", "候选"].map((side) => {
          const values = group
            .filter(
              (e) => e.selected === side && e.complete && e.choice !== "双拒",
            )
            .map((e) => e.changed);
          return values.length
            ? median(values) + " 格 (" + values.length + " 稿)"
            : "—";
        });
        return `<tr><td>${category} · ${algo.endsWith("+join") ? "连接开" : "连接关"}</td><td>${new Set(group.map((e) => e.sample)).size}</td><td>${votes ? ((n("候选") * 100) / votes).toFixed(1) + "%" : "—"} (${n("候选")}/${votes})</td><td>${n("平手")} / ${n("双拒")}</td><td>${edits.join(" / ")}</td><td>${pairedMedians}</td></tr>`;
      }),
    )
    .join("");
  const rows = CATEGORIES.map((c) => {
    const b = s.byCategory.get(c)!;
    return `<tr><th>${c}</th><td>${b.直接用}</td><td>${b.还要修}</td><td>${b.都不满意}</td><td>${b.未决定}</td></tr>`;
  }).join("");
  const comparison = CATEGORIES.map((c) => {
    const group = entries.filter((e) => e.category === c);
    const count = (choice: Entry["choice"]) =>
      group.filter((e) => e.choice === choice).length;
    const losses = count("基线"),
      wins = count("候选");
    const done = group.filter((e) => e.complete && e.decision !== "都不满意");
    const rates = done.map((e) => (1000 * e.changed) / (e.w * e.h));
    return `<tr><th>${c}</th><td>${wins} / ${losses} / ${count("平手")} / ${count("双拒")}</td><td>${group.filter((e) => !e.complete).length}</td><td>${done.length}</td><td>${rates.length ? median(rates).toFixed(1) : "—"}</td><td>${done.length ? median(done.map((e) => e.editMs ?? 0)) : "—"}</td></tr>`;
  }).join("");
  const originalVotes = [6, 7, 8].map(
    (i) => entries.filter((e) => e.bestOriginal === i).length,
  );
  const sizes = [...new Set(entries.map((e) => e.w + " × " + e.h))].join("、");
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>豆格 · 质量试验报告</title><style>
body{font:15px/1.7 system-ui;color:#183e36;margin:4%;background:#f4f6f3;max-width:860px}table{border-collapse:collapse;width:100%;background:white}th,td{padding:8px;border:1px solid #dde4df;text-align:left}th{background:#e8f3ee}h1{font-size:20px}small{color:#49615a}
</style>
<h1>豆格 · 本机质量试验报告</h1>
<p>版本 ${esc(meta.version)} · 色卡 ${esc(meta.palette)} 色 · 共 ${s.total} 次记录，其中 ${s.decided} 次已选择，${s.unfinished} 次未完成。${sizes ? "画幅：" + esc(sizes) + "。" : ""}</p>
${miniGroups ? `<h2>小挂件分组</h2><table><tr><th>分类</th><th>不同样本</th><th>非平局候选胜率</th><th>平 / 双拒</th><th>净改中位数（基线 / 候选）</th><th>配对中位数（基线 → 候选）</th></tr>${miniGroups}</table><p>配对只计同一评价者代号在同一记录中完成两稿的情况，另一稿不增加票数。先选后修可能有顺序偏差。多次评价可能来自同一张图或同一人，不能用于断言手修降幅。</p>` : ""}
<h2>全部试验按内容类别汇总</h2>
<table><tr><th>类别</th><th>直接用</th><th>还要修</th><th>都不满意</th><th>未决定</th></tr>${rows}</table>
<p>净改格中位数 ${s.changed[0]?.median ?? 0} 格，最大 ${s.changed[0]?.max ?? 0} 格；耗时中位数 ${s.ms} ms。生成耗时与编辑时长分开统计。</p>
<table><tr><th>类别</th><th>候选胜 / 基线胜 / 平 / 双拒</th><th>未完成</th><th>采用</th><th>每千格净改中位数</th><th>编辑中位时长 ms</th></tr>${comparison}</table>
<p>胜率分母仅含明确胜负。净改只统计已完成且采用的稿件，按首次选中稿与最终稿的差异计。无配对样本时不能推断收益。</p>
<p>原稿偏好（原图还原 / 精细像素化 / 像素画重绘） ${originalVotes.join(" / ")}。未投票另计。</p><h2>未实测项</h2>
<small>本报告只含匿名汇总，不含样本文件、路径、缩略图或图纸矩阵，也未上传内容。与旧三选一流程相比的总用时、真机触控延迟、实物色差、断裂与可读性均未实测；样本量不足或双拒增加时只作观察，不能宣布降幅。</small></html>\n`;
}

// Remap local keys per export. Never include free text, dates or drawing data.
export function anonymousRows(entries: Entry[]) {
  const samples = new Map<string, number>(),
    raters = new Map<string, number>(),
    conditions = new Map<string, number>();
  function code(map: Map<string, number>, key: string) {
    if (!map.has(key)) map.set(key, map.size + 1);
    return map.get(key);
  }
  return entries.map((e, i) => ({
    trial: i + 1,
    mode:
      e.algo === "mini/1+join"
        ? "mini/1+join"
        : e.algo === "mini/1"
          ? "mini/1"
          : "quality/1",
    sample: code(samples, e.sample),
    rater: e.rater ? code(raters, e.rater) : null,
    condition: code(
      conditions,
      JSON.stringify([
        e.sample,
        e.category,
        e.snapshot?.config,
        e.snapshot?.paletteId,
        e.snapshot?.lock,
        e.algo,
        e.baseline,
        e.candidate,
      ]),
    ),
    category: e.category,
    w: e.w,
    h: e.h,
    max: e.max,
    decision: e.decision ?? null,
    choice: e.choice ?? null,
    selected: e.selected ?? null,
    complete: e.complete,
    peerChanges: e.peerChanged ?? null,
    peerMs: e.peerMs ?? null,
    netChanges: e.complete ? e.changed : null,
    generationMs: e.ms,
    editMs: e.complete ? (e.editMs ?? 0) : null,
    bestOriginal: e.bestOriginal ?? null,
  }));
}
