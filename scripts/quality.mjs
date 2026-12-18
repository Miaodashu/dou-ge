// P0 S0 baseline tooling. Local only: reads a licensed manifest, freezes the
// current 0.4 outputs and writes an aggregate report plus a baseline artefact.
// Never uploads, never writes into the archive, never changes the default
// strategy, never overwrites an existing record.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLASSES = ["人像", "宠物", "动漫"];
export const TEXT = "文字";
export const SIZES = [
  [29, 29],
  [53, 61],
  [80, 80],
];
export const MINI_SIZES = [16, 20, 24, 29, 36].map((w) => [w, w]);
export const CAPS = [8, 16];
export const SPLITS = ["调试", "封存"];
export const STATUSES = ["成功", "失败", "未完成", "跳过"];
// Fixed main comparison: fine pixelation (index 7). 6 and 8 stay as reference.
export const MAIN = 7;
export const MODES = [7, 6, 8];
// Full approved set: 30 samples x 3 sizes x 2 caps.
export const TARGET = 30 * SIZES.length * CAPS.length;
// Frozen 0.4 defaults. Never tuned per sample.
export const FLAGS = {
  ink: 65,
  remove: true,
  outline: true,
  shadows: true,
  frame: { angle: 0, zoom: 1, x: 0.5, y: 0.5 },
};
const REASONS = {
  missing: "本地文件不存在",
  unreadable: "图像无法读取",
  failed: "生成失败",
};
const PATH_REASON = "只接受本地文件路径";
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export function validateManifest(doc, baseDir) {
  const samples = [],
    gaps = [],
    seen = new Set();
  if (!doc || !Array.isArray(doc.samples)) {
    gaps.push({ id: "-", reason: "清单缺少 samples 数组" });
    return { samples, gaps };
  }
  for (const s of doc.samples) {
    const id = typeof s?.id === "string" ? s.id.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) {
      gaps.push({ id: "-", reason: "缺少样本编号" });
      continue;
    }
    if (seen.has(id)) {
      gaps.push({ id, reason: "样本编号重复" });
      continue;
    }
    seen.add(id);
    if (!CLASSES.includes(s.class) && s.class !== TEXT) {
      gaps.push({ id, reason: "类别须为人像、宠物、动漫或文字截图" });
      continue;
    }
    if (typeof s.license !== "string" || !s.license.trim()) {
      gaps.push({ id, reason: "缺少使用许可" });
      continue;
    }
    if (typeof s.path !== "string" || !s.path.trim()) {
      gaps.push({ id, reason: "缺少本地文件路径" });
      continue;
    }
    const raw = s.path.trim();
    // Resolved against the manifest folder, strictly local files. A URL would
    // mean an upload, so it is refused before anything is read.
    if (SCHEME.test(raw)) {
      gaps.push({ id, reason: PATH_REASON });
      continue;
    }
    const split = s.split === undefined ? "调试" : s.split;
    if (!SPLITS.includes(split)) {
      gaps.push({ id, reason: "分组须为调试或封存" });
      continue;
    }
    samples.push({
      id,
      class: s.class,
      license: s.license.trim(),
      path: baseDir ? resolve(baseDir, raw) : raw,
      split,
    });
  }
  return { samples, gaps };
}

export function conditions(samples, sizes = SIZES) {
  const rows = [];
  for (const s of samples)
    for (const [w, h] of sizes)
      for (const max of CAPS)
        rows.push({
          id: s.id,
          split: s.split,
          class: s.class,
          w,
          h,
          max,
          main: s.class !== TEXT,
        });
  return rows;
}

export function summarize(records) {
  const empty = () => ({
    planned: 0,
    ok: 0,
    failed: 0,
    unfinished: 0,
    skipped: 0,
  });
  const main = new Map(CLASSES.map((c) => [c, empty()])),
    text = empty(),
    overall = empty();
  const bump = (box, status) => {
    box.planned++;
    if (status === "成功") box.ok++;
    else if (status === "失败") box.failed++;
    else if (status === "未完成") box.unfinished++;
    else box.skipped++;
  };
  for (const r of records) {
    if (!r.main) {
      bump(text, r.status);
      continue;
    }
    bump(overall, r.status);
    const box = main.get(r.class);
    if (box) bump(box, r.status);
  }
  const complete =
    overall.planned > 0 &&
    overall.ok === overall.planned &&
    overall.failed === 0 &&
    overall.unfinished === 0;
  return { overall, main, text, complete };
}

export function hashGrid(grid) {
  let h = 0x811c9dc5;
  for (const v of grid) {
    const n = v + 1;
    h = Math.imul(h ^ n, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// Freeze every condition, including failures, so a later candidate cannot gain
// by dropping the hard cases. Matrices and hashes only: no paths, no names.
export function baseline(records, meta) {
  const main = records.filter((r) => r.main);
  return {
    format: "douge-quality-baseline-1",
    engine: meta.engine,
    version: meta.version,
    flags: meta.flags,
    modes: MODES,
    candidateVersion: "quality/1",
    size: SIZES,
    caps: CAPS,
    expected: TARGET,
    planned: main.length,
    records: records.map((r) => ({
      id: r.id,
      split: r.split,
      candidate: r.candidate,
      changed: r.changed,
      ms: r.ms,
      class: r.class,
      w: r.w,
      h: r.h,
      max: r.max,
      main: r.main,
      status: r.status,
      metrics: r.metrics,
      hashes: r.grids?.map(hashGrid),
      grids: r.grids,
    })),
  };
}

const esc = (v) =>
  String(v).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );

function cells(box) {
  return `<td>${box.planned}</td><td>${box.ok}</td><td>${box.failed}</td><td>${box.unfinished}</td><td>${box.skipped}</td>`;
}

function tally(items) {
  const map = new Map();
  for (const i of items) map.set(i, (map.get(i) || 0) + 1);
  return [...map];
}

export function report({
  records,
  gaps,
  summary,
  engine,
  version,
  synthetic = false,
}) {
  const samples = new Set(records.map((r) => r.id)).size;
  const rows = CLASSES.map(
    (c) => `<tr><th>${c}</th>${cells(summary.main.get(c))}</tr>`,
  ).join("");
  // Aggregate the gaps by reason. Sample codes stay out of the report.
  const reasons = tally([
    ...gaps.map((g) => g.reason),
    ...records.filter((r) => r.reason).map((r) => r.reason),
  ]);
  const listed = reasons
    .map(([reason, n]) => `<li>${esc(reason)}：${n} 项</li>`)
    .join("");
  const pending = summary.overall.planned - summary.overall.ok;
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>豆格 · P0 基线报告</title><style>
body{font:15px/1.7 system-ui;color:#183e36;margin:4%;background:#f4f6f3;max-width:900px}table{border-collapse:collapse;width:100%;background:white}th,td{padding:8px;border:1px solid #dde4df;text-align:left}th{background:#e8f3ee}h1{font-size:21px}h2{font-size:16px;margin-top:26px}small{color:#49615a}
</style>
<h1>豆格 · P0 基础稿冻结</h1>
${synthetic ? "<p>合成回归专用。未使用真人照片，不能据此判断手修量或模型质量。</p>" : ""}
<p>算法 ${esc(engine)} · 版本 ${esc(version)} · 固定主对照为精细像素化，原图还原与像素画重绘仅作参照。审批目标为 30 张授权样本 × 3 档尺寸 × 2 档色数，共 ${TARGET} 个主条件；本次清单 ${samples} 张样本、${summary.overall.planned} 个主条件。</p>
<h2>条件统计</h2>
<table><thead><tr><th>类别</th><th>计划</th><th>成功</th><th>失败</th><th>未完成</th><th>跳过</th></tr></thead><tbody>
${rows}<tr><th>主条件合计</th>${cells(summary.overall)}</tr>
<tr><th>文字截图单列</th>${cells(summary.text)}</tr></tbody></table>
<p>失败、未完成与跳过均计入分母，不从报告中过滤。${!synthetic && summary.complete && !gaps.length && CLASSES.every((c) => SPLITS.every((split) => records.filter((r) => r.class === c && r.split === split).length === 30)) ? "全部主条件成功，可进入盲评。" : `主条件未成功 ${pending} 项，需核对样本规模与分组，本轮只报告观察。`}本报告只是基线，未做盲评与实拼，不能宣布质量目标。</p>
<h2>分类候选变化</h2>
<p>${CLASSES.map((c) => {
    const group = records.filter(
      (r) => r.class === c && Number.isInteger(r.changed),
    );
    return (
      c +
      " " +
      group.filter((r) => r.changed > 0).length +
      " / " +
      group.length +
      " 组产生差异"
    );
  }).join(" · ")}。有差异不等于质量提升。</p>
<h2>清单与缺口</h2>
<p>清单确认 ${samples} 个样本、${records.length} 个条件。文字截图单列，不计入三类主测。</p>
${listed ? `<ul>${listed}</ul>` : "<p>没有清单缺口。</p>"}
<h2>边界</h2>
<small>本报告只含汇总，不含文件路径、文件名、样本编号、缩略图、矩阵或私照，未上传任何内容。样本量不足时只作方向筛选，发布前须用独立扩充集复核；缺少成对完成稿时只报告观察，不能宣布降幅或质量目标。</small></html>\n`;
}

function miniReport(records, gaps, name) {
  const rows = SPLITS.flatMap((split) =>
    CLASSES.flatMap((category) =>
      MINI_SIZES.map(([w]) => {
        const planned = records.filter(
          (r) => r.split === split && r.class === category && r.w === w,
        );
        const done = planned.filter((r) => r.status === "成功" && r.metrics);
        const comparison = (fn) =>
          [0, 1]
            .map((i) => done.reduce((sum, r) => sum + fn(r.metrics[i]), 0))
            .join(" → ");
        if (!planned.length) return "";
        return `<tr><td>${split}</td><td>${category}</td><td>${w}²</td><td>${done.length} / ${planned.length}</td><td>${comparison((m) => Number(m.parts === 1))}</td><td>${comparison((m) => m.loose)}</td><td>${comparison((m) => m.weak)}</td></tr>`;
      }),
    ),
  ).join("");
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>豆格 · 小挂件评测</title><style>body{font:16px/1.65 system-ui;color:#173f35;margin:4%}td,th{padding:7px 15px;border-bottom:1px solid #cddbd5}th{background:#eaf5ed}</style><h1>小挂件 · 结构对照</h1><p>精细像素化 → 挂件候选（连接开启） · ${esc(name)} · 8 / 16 色 · 清单缺口 ${gaps.length} 项，运行失败或跳过 ${records.filter((r) => r.status !== "成功").length} 项。</p><table><tr><th>分组</th><th>分类</th><th>画布</th><th>成功 / 计划</th><th>一体图数</th><th>分离豆总数</th><th>细连接总数</th></tr>${rows}</table><p>结构指标仅统计成功配对，文字另列于基线文件。Node 和浏览器解码可能有差异。相同图片的多组参数不算独立样本。没有真人盲选、手修和实拼证据，不能据此宣布质量达标。</p></html>`;
}

// Each cold request includes both pixel buffers. Reuse the same worker as the app.
async function engine(root, mini) {
  const dir = join(root, "dist", "assets");
  const file =
    existsSync(dir) && readdirSync(dir).find((f) => /^engine-.*\.js$/.test(f));
  if (!file) throw Error("请先运行 npm run build");
  const worker = {
    postMessage(g) {
      this.g = g;
    },
  };
  new Function("self", readFileSync(join(dir, file), "utf8"))(worker);
  const { buildSync } = await import("esbuild");
  const source = buildSync({
    stdin: {
      resolveDir: join(root, "src/algorithm"),
      contents:
        "export * from './quality'; export * from './pendant'; export * from './structure'",
    },
    format: "esm",
    bundle: true,
    write: false,
  }).outputFiles[0];
  const { candidate, connectShort, structure } = await import(
    "data:text/javascript;base64," +
      Buffer.from(source.contents).toString("base64")
  );
  return {
    name: file.slice(7, -3),
    run(input, category) {
      worker.g = null;
      worker.onmessage({ data: { ...input, mini } });
      if (worker.g?.length !== (mini ? 10 : 9)) throw Error("engine");
      const grids = MODES.map((i) => worker.g[i]);
      if (category === TEXT) return { grids };
      if (mini) {
        const proposal = connectShort(worker.g[9], input.w, []);
        if (
          proposal.length !== grids[0].length ||
          new Set(proposal.filter((v) => v >= 0)).size > input.max
        )
          throw Error("engine");
        const metrics = [grids[0], proposal].map((g) => {
          const { parts, weak } = structure(g, input.w);
          return {
            parts: parts.length,
            weak: weak.length,
            loose: parts.slice(1).flat().length,
            beads: parts.flat().length,
          };
        });
        return {
          grids,
          candidate: proposal,
          changed: proposal.filter((id, i) => id !== grids[0][i]).length,
          metrics,
        };
      }
      const c = candidate(grids[0], input.w, input.h, category, worker.g[3]);
      return { grids, candidate: c.grid, changed: c.changed };
    },
  };
}

// Node canvas sampling with the same frame maths as the browser.
async function renderer(root, mini) {
  const { loadImage, createCanvas } = await import("@napi-rs/canvas");
  const { drawFrame } = await import("../src/render/frame.mjs");
  const bundle = await engine(root, mini);
  let lastPath, previous;
  function load(path) {
    if (path !== lastPath) {
      previous = loadImage(readFileSync(path));
      lastPath = path;
    }
    return previous;
  }
  const sample = (img, w, h, n) => {
    const c = createCanvas(w * n, h * n);
    drawFrame(c, img, FLAGS.frame);
    return c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  };
  return {
    name: bundle.name,
    async render(path, { w, h, max, class: category }) {
      const img = await load(path);
      return bundle.run(
        {
          pixels: sample(img, w, h, 6),
          detail: sample(img, w, h, 16),
          w,
          h,
          max,
          ink: FLAGS.ink,
          remove: FLAGS.remove,
          outline: FLAGS.outline,
          shadows: FLAGS.shadows,
        },
        category,
      );
    },
  };
}

export async function main(
  args,
  {
    render,
    engine: name = "unbuilt",
    version = "0.4.0",
    flags = FLAGS,
    root,
  } = {},
) {
  const [, , manifest = "quality-samples.json", out] = args;
  if (!out) {
    return {
      code: 2,
      message: "Usage: node scripts/quality.mjs samples.json report.html",
    };
  }
  const freeze = out + ".baseline.json";
  if (existsSync(out) || existsSync(freeze)) {
    return { code: 1, message: "报告或基线已存在，不覆盖已有记录" };
  }
  if (!existsSync(manifest)) {
    return { code: 2, message: "清单不存在" };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    return { code: 2, message: "清单不是有效 JSON" };
  }
  const { samples, gaps } = validateManifest(doc, dirname(resolve(manifest)));
  const mini = args.includes("--mini");
  if (mini) {
    const { createHash } = await import("node:crypto");
    const splitOf = new Map();
    for (const sample of samples) {
      let digest;
      try {
        digest = createHash("sha256")
          .update(readFileSync(sample.path))
          .digest("hex");
      } catch {
        continue;
      }
      if (splitOf.has(digest) && splitOf.get(digest) !== sample.split)
        return { code: 2, message: "同一素材不能同时进入调试与封存组" };
      splitOf.set(digest, sample.split);
    }
  }
  const rows = conditions(samples, mini ? MINI_SIZES : SIZES);
  // Resolve the renderer lazily so a missing build fails before any write.
  let run = render;
  if (!run) {
    try {
      const built = await renderer(
        root ?? fileURLToPath(new URL("..", import.meta.url)),
        mini,
      );
      run = built.render;
      name = built.name;
    } catch (e) {
      return { code: 2, message: e.message };
    }
  }
  const records = [];
  for (const r of rows) {
    const sample = samples.find((s) => s.id === r.id);
    if (!sample || !existsSync(sample.path)) {
      records.push({ ...r, status: "跳过", reason: REASONS.missing });
      continue;
    }
    const start = performance.now();
    try {
      const value = await run(sample.path, r);
      const { grids, candidate, changed, metrics } = Array.isArray(value)
        ? { grids: value }
        : value;
      if (!Array.isArray(grids) || grids.length !== MODES.length)
        throw Error("engine");
      if (grids.some((g) => !Array.isArray(g) || g.length !== r.w * r.h))
        throw Error("engine");
      records.push({
        ...r,
        status: "成功",
        grids,
        candidate,
        changed,
        metrics,
        hashes: grids.map(hashGrid),
        ms: Math.round(performance.now() - start),
      });
    } catch (e) {
      // Never keep the raw message: it may contain a path.
      records.push({
        ...r,
        status: "失败",
        reason: /engine/.test(e?.message) ? REASONS.failed : REASONS.unreadable,
      });
    }
  }
  const summary = summarize(records);
  const html = mini
    ? miniReport(records, gaps, name)
    : report({
        records,
        gaps,
        summary,
        engine: name,
        version,
        synthetic: doc?.synthetic === true,
      });
  const frozen = baseline(records, { engine: name, version, flags });
  if (mini)
    Object.assign(frozen, {
      format: "douge-mini-1",
      candidateVersion: "mini/1+join",
      size: MINI_SIZES,
      expected: rows.filter((r) => r.main).length,
    });
  frozen.synthetic = doc?.synthetic === true;
  writeFileSync(freeze, JSON.stringify(frozen) + "\n", { flag: "wx" });
  writeFileSync(out, html, { flag: "wx" });
  return {
    code: 0,
    summary,
    conditions: rows.length,
    samples: samples.length,
    gaps: gaps.length,
  };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main(process.argv)
    .then((r) => {
      if (r.code) {
        console.error(r.message);
        process.exitCode = r.code;
        return;
      }
      console.log({
        conditions: r.conditions,
        samples: r.samples,
        gaps: r.gaps,
        planned: r.summary.overall.planned,
        ok: r.summary.overall.ok,
        failed: r.summary.overall.failed,
        unfinished: r.summary.overall.unfinished,
        skipped: r.summary.overall.skipped,
      });
    })
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
