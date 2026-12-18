import { useEffect, useRef, useState } from "react";
import { Runner, reference, type Config } from "../algorithm/runner";
import { Storage } from "./Storage";
import {
  migration,
  store,
  create,
  diff,
  type Trial,
  version,
} from "../storage/records";
import { modes, paint, codes, full } from "../render/render";
import {
  commit,
  createWork,
  readDB,
  digest,
  readWork,
  fileOf,
} from "../studio/model";
async function copyTrial(row: Trial, i: number) {
  try {
    const v = createWork(
      row.name,
      row.config,
      row.edits[i] ?? row.grids[i],
      "评测稿",
    );
    v.original = row.grids[i];
    v.mode = i;
    const p = readWork(fileOf(v));
    p.origin = "评测稿";
    p.fingerprint = await digest(row.image);
    const db = await readDB();
    await commit(db.rev, { ...db, rev: db.rev + 1, works: [p, ...db.works] });
    alert("已另存到本机作品库，不含原图");
  } catch {
    alert("另存失败，请检查空间、版本与其他窗口");
  }
}
import { Editor } from "./Editor";
import "../styles/center.css";
type Start = "history" | "vote" | "edit" | "tune";
const issues = [
  "五官变形",
  "线条断裂",
  "配色不准",
  "碎色太多",
  "细节缺失",
  "比例失调",
  "轮廓太粗",
];
function backup(rows: Trial[]) {
  const data = rows.map(({ image, asset, rev, ...r }) => ({
    ...r,
    changes: Object.entries(r.edits).map(([i, g]) => ({
      mode: +i,
      diff: diff(r.grids[+i], g, r.config.w),
    })),
  }));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify({ codes, modes, empty: -1, data })], {
      type: "application/json",
    }),
  );
  a.download = "豆格-偏好与修图记录.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function Center({
  start,
  sourceFile,
  src,
  config,
  results,
  selected,
  ms,
  close,
}: {
  start: Start;
  sourceFile?: File;
  src: string;
  config: Config;
  results: number[][];
  selected: number;
  ms: number;
  close: () => void;
}) {
  const [rows, setRows] = useState<Trial[]>([]),
    [row, setRow] = useState<Trial>(),
    [edit, setEdit] = useState(-1),
    [sizes, setSizes] = useState([30, 53]),
    [files, filesSet] = useState<File[]>([]),
    [busy, setBusy] = useState(true),
    [status, msg] = useState("读取中…"),
    [error, err] = useState(""),
    [filter, filterSet] = useState(false);
  const stop = useRef(false),
    runner = useRef<Runner | null>(null);
  const [vote, pick] = useState<number>(),
    [tags, tag] = useState<string[]>([]);
  const [page, go] = useState(0);
  function choose(r: Trial) {
    setRow(r);
    pick(r.choice);
    tag(r.issues);
    err("");
  }
  const draft = useRef<string>("");
  async function put(r: Trial, file?: File) {
    await store(
      "put",
      r,
      file ?? (r.id === draft.current ? sourceFile : undefined),
    );
    setRows((old) => [r, ...old.filter((x) => x.id !== r.id)]);
  }
  useEffect(() => {
    let live = true;
    (async () => {
      const data = await store("list");
      if (!live) return;
      setRows(data.sort((a, b) => b.created - a.created));
      if (start !== "history") {
        const ref = await reference(src, config);
        if (!live) return;
        const trial = create(
          sourceFile?.name || "当前图纸",
          config,
          ref,
          ms,
          results,
        );
        draft.current = trial.id;
        choose(trial);
        if (start === "edit" || start === "tune") setEdit(selected);
      }
      msg("");
    })()
      .catch(() => err("无法打开本地记录或图片，请检查浏览器存储权限。"))
      .finally(() => setBusy(false));
    return () => {
      live = false;
      stop.current = true;
      runner.current?.dispose();
    };
  }, []);
  async function batch() {
    const engine = new Runner();
    runner.current = engine;
    stop.current = false;
    setBusy(true);
    err("");
    go(0);
    let done = 0,
      failed = 0,
      total = files.length * sizes.length;
    try {
      for (const file of files) {
        if (stop.current) break;
        const url = URL.createObjectURL(file);
        try {
          for (const n of sizes) {
            if (stop.current) break;
            msg(
              "正在处理 " +
                (done + failed + 1) +
                " / " +
                total +
                " · " +
                file.name,
            );
            const params = {
              ...config,
              w: n,
              h: n === 53 ? 61 : n,
              frame: full,
            };
            try {
              const { grids, time } = await engine.run(url, params);
              const preview = await reference(url, params);
              if (stop.current) break;
              await put(create(file.name, params, preview, time, grids), file);
              done++;
            } catch {
              if (!stop.current) failed++;
            }
          }
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    } finally {
      engine.dispose();
      runner.current = null;
      setBusy(false);
      msg(
        (stop.current ? "已停止 · " : "完成 · ") +
          done +
          " 组已保存" +
          (failed ? "，失败 " + failed + " 组，请检查图片和本地空间。" : ""),
      );
    }
  }
  const summary = new Map<string, Trial[]>();
  for (const r of rows) {
    if (r.choice === undefined) continue;
    const key = r.config.w + " × " + r.config.h;
    if (!summary.has(key)) summary.set(key, []);
    summary.get(key)!.push(r);
  }
  const pending = rows.filter((r) => r.choice === undefined);
  const shown = filter ? pending : rows;
  const pageNo = Math.min(page, Math.max(0, Math.ceil(shown.length / 12) - 1));
  const recorded = rows.length - pending.length;
  return (
    <div className="center" role="dialog" aria-label="测试中心">
      <div className="sheet">
        {row && edit >= 0 ? (
          <Editor
            tune={start === "tune"}
            row={row}
            index={edit}
            back={() => {
              setEdit(-1);
              if (
                (start === "edit" || start === "tune") &&
                !rows.some((x) => x.id === row.id)
              )
                close();
            }}
            save={async (g) => {
              const next = { ...row, edits: { ...row.edits, [edit]: g } };
              await put(next);
              setRow(next);
            }}
          />
        ) : (
          <>
            <div className="row">
              <h2>{row ? "偏好盲选" : "测试中心"}</h2>
              <button
                disabled={busy && !!runner.current}
                onClick={() => (row ? setRow(undefined) : close())}
              >
                {row ? "‹ 测试记录" : "返回生成器 ×"}
              </button>
            </div>
            {error && <strong role="alert">{error}</strong>}
            {row ? (
              <>
                <div className="meta">
                  {row.name} · {row.config.w} × {row.config.h} ·{" "}
                  {row.config.max} 色上限 · {row.time} ms · v{row.version} ·{" "}
                  {row.config.outline ? "轮廓整理开" : "轮廓整理关"} ·{" "}
                  {row.config.shadows ? "阴影简化开" : "阴影简化关"}
                  {row.config.local && " · 邻域选色开"}
                </div>
                <div className="votes">
                  <div>
                    {row.image ? (
                      <img src={row.image} />
                    ) : (
                      <small>此记录没有原图</small>
                    )}
                    <b>原图</b>
                  </div>
                  {row.order.map((i, n) => (
                    <div key={i}>
                      <button
                        className={vote === i ? "chosen" : ""}
                        onClick={() => pick(i)}
                        aria-pressed={vote === i}
                      >
                        <canvas
                          className="checker"
                          ref={(c) => {
                            if (c)
                              paint(
                                c,
                                row.grids[i],
                                row.config.w,
                                row.config.h,
                                false,
                              );
                          }}
                        />
                        {row.choice === undefined
                          ? "方案 " + "ABC"[n]
                          : modes[i]}
                        {vote === i ? " ✓" : ""}
                      </button>
                      {row.choice !== undefined && (
                        <button onClick={() => void copyTrial(row, i)}>
                          另存到作品库
                        </button>
                      )}
                      {row.choice !== undefined && (
                        <button onClick={() => setEdit(i)}>
                          {row.edits[i] ? "查看修图" : "修改此图"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <div className="actions">
                  <button
                    className={vote === -1 ? "on" : ""}
                    onClick={() => pick(-1)}
                  >
                    都不满意
                  </button>
                  <small>按原始结果评分。保存后揭晓模式，可继续修图。</small>
                </div>
                <h3>这组结果还有哪些问题？</h3>
                <div className="actions">
                  {issues.map((t) => (
                    <button
                      key={t}
                      className={tags.includes(t) ? "on" : ""}
                      onClick={() =>
                        tag(
                          tags.includes(t)
                            ? tags.filter((x) => x !== t)
                            : [...tags, t],
                        )
                      }
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <div className="actions">
                  <button
                    className="primary"
                    disabled={vote === undefined || busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const next = { ...row, choice: vote, issues: tags };
                        await put(next);
                        choose(next);
                      } catch {
                        err("未保存，请检查本地存储空间。");
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {row.choice === undefined
                      ? "保存并揭晓"
                      : row.choice === vote && tags.join() === row.issues.join()
                        ? "已保存 ✓"
                        : "更新评分"}
                  </button>
                  {row.choice !== undefined &&
                    pending.some((x) => x.id !== row.id) && (
                      <button
                        onClick={() =>
                          choose(pending.find((x) => x.id !== row.id)!)
                        }
                      >
                        下一组待评 →
                      </button>
                    )}
                  {Object.keys(row.edits)
                    .map(Number)
                    .filter((i) => i < 6 || row.choice === undefined)
                    .map((i) => (
                      <button key={i} onClick={() => setEdit(i)}>
                        查看修图 · {modes[i]}
                      </button>
                    ))}
                </div>
              </>
            ) : (
              <>
                <div className="meta">
                  批量测试使用完整构图和当前参数 · {config.max} 色上限 · 线条{" "}
                  {config.ink}% · {config.remove ? "去白底" : "保留白底"} ·{" "}
                  {config.outline ? "轮廓整理开" : "轮廓整理关"} ·{" "}
                  {config.shadows ? "阴影简化开" : "阴影简化关"}
                  {config.local && " · 邻域选色开"} · v{version}
                </div>
                <Storage
                  count={rows.length}
                  disabled={busy}
                  refresh={async () => {
                    setRows(
                      (await store("list")).sort(
                        (a, b) => b.created - a.created,
                      ),
                    );
                    go(0);
                    filterSet(false);
                  }}
                />
                <div className="batch">
                  <input
                    aria-label="选择多张测试图片"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    disabled={busy}
                    onChange={(e) => filesSet(Array.from(e.target.files || []))}
                  />
                  <div className="actions">
                    {[20, 30, 50, 53, 80].map((n) => (
                      <button
                        disabled={busy}
                        key={n}
                        className={sizes.includes(n) ? "on" : ""}
                        onClick={() =>
                          setSizes(
                            sizes.includes(n)
                              ? sizes.filter((s) => s !== n)
                              : [...sizes, n],
                          )
                        }
                      >
                        {n} × {n === 53 ? 61 : n}
                      </button>
                    ))}
                  </div>
                  <div className="actions">
                    <button
                      disabled={busy || !files.length || !sizes.length}
                      className="primary"
                      onClick={batch}
                    >
                      开始测试 · {files.length * sizes.length} 组
                    </button>
                    {busy && runner.current && (
                      <button
                        onClick={() => {
                          stop.current = true;
                          runner.current?.dispose();
                        }}
                      >
                        停止
                      </button>
                    )}
                    <small role="status">{status}</small>
                  </div>
                  <small>
                    {migration.online
                      ? "已连接本机数据库。批量测试会保存原图、方案、参数和反馈。"
                      : "仅保存在浏览器内。"}
                  </small>
                </div>
                <div className="actions">
                  <h3>记录 · {rows.length}</h3>
                  <button
                    className={filter ? "on" : ""}
                    onClick={() => {
                      filterSet(!filter);
                      go(0);
                    }}
                  >
                    仅看待评 · {pending.length}
                  </button>
                  <button disabled={!rows.length} onClick={() => backup(rows)}>
                    导出 JSON（不含原图）
                  </button>
                </div>
                {recorded > 0 && (
                  <div className="meta">
                    已评 {recorded} 组　
                    {[6, 7, 8, -1]
                      .map(
                        (i) =>
                          (modes[i] || "都不满意") +
                          " " +
                          rows.filter((r) => r.choice === i).length,
                      )
                      .join("　")}
                  </div>
                )}
                {recorded > 0 && (
                  <details className="insights">
                    <summary>按尺寸查看偏好和常见问题</summary>
                    {[...summary].map(([size, list]) => {
                      const issuesByCount = issues
                        .map((t) => ({
                          t,
                          n: list.filter((r) => r.issues.includes(t)).length,
                        }))
                        .filter((a) => a.n)
                        .sort((a, b) => b.n - a.n);
                      return (
                        <div key={size} className="entry">
                          <b>
                            {size} · {list.length} 组
                          </b>
                          <div>
                            {[6, 7, 8, -1]
                              .map(
                                (i) =>
                                  (modes[i] || "都不满意") +
                                  " " +
                                  list.filter((r) => r.choice === i).length,
                              )
                              .join("　")}
                            <br />
                            <small>
                              {issuesByCount.length
                                ? issuesByCount
                                    .map((a) => a.t + " " + a.n)
                                    .join("　")
                                : "没有标记问题"}
                            </small>
                          </div>
                        </div>
                      );
                    })}
                  </details>
                )}
                {!shown.length && !busy && (
                  <p>
                    暂无{filter ? "待评" : ""}
                    记录。可批量上传，或从生成器进入盲选评分。
                  </p>
                )}
                {shown.slice(pageNo * 12, pageNo * 12 + 12).map((r) => (
                  <div className="entry" key={r.id}>
                    {r.image && <img src={r.image} />}
                    <div>
                      <b>{r.name}</b>
                      <br />
                      <small>
                        {r.config.w} × {r.config.h} · {r.time} ms · v{r.version}{" "}
                        · {new Date(r.created).toLocaleString()}
                      </small>
                    </div>
                    <button disabled={busy} onClick={() => choose(r)}>
                      {r.choice === undefined
                        ? "待评"
                        : modes[r.choice] || "都不满意"}
                      {Object.keys(r.edits).length ? " · 已修图" : ""} ›
                    </button>
                    <button
                      disabled={busy}
                      onClick={async () => {
                        if (confirm("删除本组测试、评分和修图？")) {
                          try {
                            await store("delete", r);
                            setRows((old) => old.filter((x) => x.id !== r.id));
                          } catch {
                            err("删除失败");
                          }
                        }
                      }}
                    >
                      删除
                    </button>
                  </div>
                ))}
                {shown.length > 12 && (
                  <div className="actions">
                    <button disabled={!pageNo} onClick={() => go(pageNo - 1)}>
                      上一页
                    </button>
                    {pageNo + 1} / {Math.ceil(shown.length / 12)}
                    <button
                      disabled={(pageNo + 1) * 12 >= shown.length}
                      onClick={() => go(pageNo + 1)}
                    >
                      下一页
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
