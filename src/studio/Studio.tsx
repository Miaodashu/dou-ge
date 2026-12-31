import { useCallback, useEffect, useRef, useState } from "react";
import {
  House,
  Plus,
  FolderOpen,
  Boxes,
  FlaskConical,
  Settings,
  ImagePlus,
  ArrowRight,
  PenLine,
  Layers,
  KeyRound,
  FileUp,
  Star,
  Ellipsis,
  ArrowLeft,
  Download,
  Check,
  ChevronRight,
  ScanLine,
} from "lucide-react";
import { inferCatalogVersionForGrid } from "../algorithm/color";
import { codes, colorNamesZh, stats } from "../render/render";
import {
  type Work,
  type DB,
  commit,
  readDB,
  empty,
  exportWork,
  uid,
  layer,
  beadCount,
  status,
  materials,
  readWorkDocument,
  workLibraryOf,
  download,
  config,
  createWork,
  revise,
  scanState,
} from "./model";
import { pickFile, Popup, Preview } from "./common";
import { NewWork, type Draft } from "./NewWork";
import { BoardScan } from "./BoardScan";
import { Canvas } from "./Canvas";
import { Output, Follow, Prepare, Store } from "./Make";
import { AI, canConfigureAI, describeDeploymentPrivacy } from "./AI";
import { Lab } from "./Lab";
import { BeamAction } from "./fx";
import orbitExample from "../assets/workbench-orbit.png?inline";
import "./studio.css";
import "./reference-neo.css";

const nav = [
  ["首页", House],
  ["创作", Plus],
  ["作品库", FolderOpen],
  ["豆仓", Boxes],
  ["数据实验室", FlaskConical],
  ["设置", Settings],
] as const;
const actions = [
  ["图片转图", ImagePlus, "照片与插画"],
  ["小挂件", KeyRound, "16–36 格"],
  ["自由绘制", PenLine, "空白画布"],
  ["垫图描绘", Layers, "对照原图"],
  ["实拍还原", ScanLine, "成品与垫板"],
] as const;
function route() {
  try {
    const name = decodeURIComponent(window.location.hash.slice(1) || "首页");
    if (name === "AI 创作") {
      window.history.replaceState(null, "", "#首页");
      return "首页";
    }
    return name;
  } catch {
    return "首页";
  }
}
function Library({
  works,
  details,
  open,
  save,
}: {
  works: Work[];
  details?: (p: Work) => void;
  open: (p: Work) => void;
  save: (p: Work) => void;
}) {
  return (
    <div className="cards5">
      {works.map((p) => (
        <div className="card5" key={p.id}>
          <button className="picture5 check5" onClick={() => open(p)}>
            <Preview g={p.grid} w={p.cfg.w} />
            <span>{status(p)}</span>
          </button>
          <div className="row5">
            <button className="title5" onClick={() => open(p)}>
              {p.name}
            </button>
            <button
              aria-label="收藏"
              aria-pressed={p.star}
              onClick={() => save({ ...p, star: !p.star })}
            >
              <Star fill={p.star ? "currentColor" : "none"} />
            </button>
            {details && (
              <button aria-label="管理作品" onClick={() => details(p)}>
                <Ellipsis />
              </button>
            )}
          </div>
          <small>
            {p.cfg.w} × {p.cfg.h} · {stats(p.grid).length} 色 · {p.origin}{" "}
            {p.tags}
          </small>
        </div>
      ))}
    </div>
  );
}
export function Studio() {
  // In-memory only. Neither the previous photo nor its editing state is
  // serialized in the replacement work.
  const beforeRescan = useRef<{ replacement: Work; previous: Work } | null>(
    null,
  );
  const [db, D] = useState(empty),
    [ready, R] = useState(false),
    [page, P] = useState(route),
    [saving, S] = useState("读取中"),
    [message, N] = useState(""),
    [failed, F] = useState(false);
  const ref = useRef(db),
    queue = useRef(Promise.resolve()),
    failure = useRef(false),
    timer = useRef(0);
  const [draft, A] = useState<Draft>(),
    [aiSettingsOpen, setAiSettingsOpen] = useState(false),
    [edit, E] = useState<Work>(),
    [deleted, X] = useState<Work>(),
    [output, O] = useState(false),
    [scan, T] = useState<{ old?: Work } | null>(null);
  const [q, Q] = useState(""),
    [filter, H] = useState("全部"),
    [size, Z] = useState(""),
    [color, C] = useState("");
  const scanLeaveGuardRef = useRef<(() => boolean) | null>(null);
  const restoringHashJumpRef = useRef(false);
  const poppingSentinelRef = useRef(false);
  const pendingGoRef = useRef<string | null>(null);
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const goRef = useRef<(name: string) => void>(() => {});
  const activeHrefRef = useRef(
    typeof window !== "undefined" ? window.location.href : "",
  );
  const historyIdxRef = useRef(0);
  const registerScanLeaveGuard = useCallback(
    (guard: (() => boolean) | null) => {
      scanLeaveGuardRef.current = guard;
    },
    [],
  );
  const ensureScanBackFloor = useCallback(() => {
    if (typeof window === "undefined") return;
    if (historyIdxRef.current === 0 && !window.history.state?.scanSentinel) {
      historyIdxRef.current = 1;
      activeHrefRef.current = window.location.href;
      window.history.pushState(
        { dougeIdx: 1, scanSentinel: true },
        "",
        activeHrefRef.current,
      );
    }
  }, []);
  useEffect(() => {
    const rawState =
      window.history.state && typeof window.history.state === "object"
        ? { ...window.history.state }
        : {};
    delete rawState.scanSentinel;
    const initIdx =
      typeof rawState.dougeIdx === "number" ? rawState.dougeIdx : 0;
    historyIdxRef.current = initIdx;
    activeHrefRef.current = window.location.href;
    window.history.replaceState(
      { ...rawState, dougeIdx: initIdx },
      "",
      window.location.href,
    );
    readDB()
      .then((d) => {
        ref.current = d;
        D(d);
        if (d.quarantined?.length)
          notify(
            "已隔离 " +
              d.quarantined.length +
              " 件损坏作品，原始数据仍保留在本机",
          );
        S("已保存");
      })
      .catch(() => {
        failure.current = true;
        F(true);
        S("无法访问本机存储");
      })
      .finally(() => R(true));
    const onPopState = (e: PopStateEvent) => {
      if (restoringHashJumpRef.current || poppingSentinelRef.current) {
        restoringHashJumpRef.current = false;
        poppingSentinelRef.current = false;
        if (typeof e.state?.dougeIdx === "number") {
          historyIdxRef.current = e.state.dougeIdx;
        }
        activeHrefRef.current = window.location.href;
        const pending = pendingGoRef.current;
        if (pending !== null) {
          pendingGoRef.current = null;
          goRef.current(pending);
        }
        return;
      }
      if (window.location.href === activeHrefRef.current) {
        if (
          typeof e.state?.dougeIdx === "number" &&
          e.state.dougeIdx < historyIdxRef.current &&
          scanLeaveGuardRef.current?.()
        ) {
          window.history.pushState(
            { dougeIdx: historyIdxRef.current, scanSentinel: true },
            "",
            activeHrefRef.current,
          );
        } else if (typeof e.state?.dougeIdx === "number") {
          historyIdxRef.current = e.state.dougeIdx;
        }
        return;
      }
      if (scanLeaveGuardRef.current?.()) {
        const incomingIdx =
          typeof e.state?.dougeIdx === "number" ? e.state.dougeIdx : undefined;
        if (incomingIdx !== undefined && incomingIdx < historyIdxRef.current) {
          window.history.pushState(
            { dougeIdx: historyIdxRef.current },
            "",
            activeHrefRef.current,
          );
        } else {
          restoringHashJumpRef.current = true;
          window.history.back();
        }
      }
    };
    const change = () => {
      if (restoringHashJumpRef.current || poppingSentinelRef.current) return;
      if (window.location.href === activeHrefRef.current) return;
      if (scanLeaveGuardRef.current?.()) {
        restoringHashJumpRef.current = true;
        window.history.back();
        return;
      }
      const stateIdx = window.history.state?.dougeIdx;
      const nextIdx =
        typeof stateIdx === "number" ? stateIdx : historyIdxRef.current + 1;
      historyIdxRef.current = nextIdx;
      const nextRoute = route();
      activeHrefRef.current = window.location.href;
      const cleanState =
        window.history.state && typeof window.history.state === "object"
          ? { ...window.history.state }
          : {};
      delete cleanState.scanSentinel;
      window.history.replaceState(
        { ...cleanState, dougeIdx: nextIdx },
        "",
        window.location.href,
      );
      P(nextRoute);
      E(undefined);
      O(false);
      setAiSettingsOpen(false);
      A(undefined);
      T(null);
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", change);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", change);
    };
  }, []);
  useEffect(() => {
    if (!deleted) return;
    const t = setTimeout(() => X(undefined), 9000);
    return () => clearTimeout(t);
  }, [deleted]);
  useEffect(() => {
    if (saving === "已保存" || !ready) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [ready, saving]);
  function notify(s: string) {
    if (document.querySelector("dialog[open]")) return alert(s);
    N(s);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => N(""), 3400);
  }
  function write(d: DB) {
    if (d.rev !== ref.current.rev) return notify("内容已更新，请重新操作");
    if (failure.current && d.works === ref.current.works)
      return notify("存储不可用，操作未保存，请刷新");
    const next = { ...d, rev: d.rev + 1 };
    ref.current = next;
    D(next);
    if (failure.current) return;
    S("正在保存…");
    queue.current = queue.current.then(async () => {
      if (failure.current) return;
      try {
        await commit(d.rev, next);
        if (next === ref.current) S("已保存");
      } catch (e) {
        failure.current = true;
        F(true);
        S(
          "保存失败 · " +
            (e instanceof DOMException
              ? "请检查本机空间和权限"
              : (e as Error).message),
        );
        const disk = await readDB().catch(() => d);
        const recovered = { ...disk, works: ref.current.works };
        ref.current = recovered;
        D(recovered);
      }
    });
    return queue.current.then(() => !failure.current);
  }
  function go(name: string) {
    if (scanLeaveGuardRef.current?.()) return;
    if (restoringHashJumpRef.current || poppingSentinelRef.current) {
      pendingGoRef.current = name;
      return;
    }
    let targetRoute = name || "首页";
    try {
      targetRoute = decodeURIComponent(targetRoute);
    } catch {
      // keep raw
    }
    if (window.history.state?.scanSentinel) {
      if (targetRoute === route()) {
        if (!scanRef.current) {
          poppingSentinelRef.current = true;
          historyIdxRef.current = Math.max(0, historyIdxRef.current - 1);
          window.history.back();
        }
        return;
      }
      window.history.replaceState(
        { dougeIdx: historyIdxRef.current },
        "",
        "#" + name,
      );
      activeHrefRef.current = window.location.href;
      P(route());
      E(undefined);
      O(false);
      setAiSettingsOpen(false);
      A(undefined);
      T(null);
      return;
    }
    window.location.hash = name;
  }
  goRef.current = go;
  const works = db.works,
    p = works.find((v) => page === "work/" + v.id);
  function open(p: Work) {
    go("work/" + p.id);
  }
  function save(v: Work) {
    const d = ref.current;
    write({
      ...d,
      works: [
        { ...v, time: Date.now() },
        ...d.works.filter((x) => x.id !== v.id),
      ],
    });
  }
  function create(v: Work) {
    save(v);
    A(undefined);
    open(v);
  }
  const shared = { db, write, notify, open: create };
  function importFile() {
    pickFile(
      async (f) => {
        if (f.size > 128 * 1024 * 1024)
          throw Error("作品文件超过 128 MB，请分批导入");
        const doc = readWorkDocument(JSON.parse(await f.text()));
        if (doc.kind === "library") {
          const incoming = doc.works;
          const warning = doc.skipped
            ? "已跳过 " + doc.skipped + " 件损坏作品。"
            : "";
          if (!incoming.length) return notify(warning + "没有可导入的作品");
          if (confirm(warning + "另存 " + incoming.length + " 件作品到本机？"))
            write({
              ...ref.current,
              works: [...incoming, ...ref.current.works],
            });
        } else create(doc.work);
      },
      notify,
      ".json",
    );
  }
  const missing = (v: Work) => materials(v, db).some((r) => !!r.missing);
  const specLocked =
    !!scan?.old &&
    db.logs.some(
      (log) =>
        log.batch === scan.old?.batch &&
        !db.logs.some((a) => a.reversal === log.id),
    );
  const home = page === "首页";
  const shortages = works.filter(missing),
    recent = home ? [...works].sort((a, b) => b.time - a.time) : [],
    last = recent.find((v) => status(v) === "制作中");
  const found = works.filter(
    (v) =>
      (filter === "全部" ||
        status(v) === filter ||
        v.origin === filter ||
        (filter === "缺豆" && missing(v)) ||
        (filter === "收藏" && v.star)) &&
      (v.name + " " + v.tags + " " + (v.origin ?? ""))
        .toLowerCase()
        .includes(q.toLowerCase()) &&
      (!size || size === v.cfg.w + "×" + v.cfg.h) &&
      (!color.trim() ||
        stats(v.grid).some(([id]) => {
          const cq = color.trim();
          return (
            codes[id] === cq.toUpperCase() || colorNamesZh[id]?.includes(cq)
          );
        })),
  );
  const library = (f = "全部") => {
    H(f);
    Q("");
    Z("");
    C("");
    go("作品库");
  };
  const upload = (
    <button className="line5" onClick={importFile}>
      <FileUp />
      导入作品
    </button>
  );
  // The photo-recovery wizard is one of the five workbench entry points now.
  const start = (kind: string) => (kind === "实拍还原" ? T({}) : A({ kind }));
  const rescan = beforeRescan.current;
  useEffect(() => {
    if (p && rescan && beforeRescan.current === rescan)
      beforeRescan.current = null;
  }, [p, rescan]);
  const desk = p && {
    ...shared,
    p,
    update: (v: Work) => {
      if (
        v.id === p.id &&
        v.batch === p.batch &&
        ref.current.works.some(
          (x) =>
            x.id === p.id &&
            x.batch === p.batch &&
            x.fingerprint === p.fingerprint,
        )
      )
        save(v);
    },
  };
  if (!ready) return <div className="page5">正在打开工作室…</div>;
  return (
    <div className="studio5" data-palette="reference-neo">
      {failed && (
        <div className="error5" role="alert">
          {saving} · 修改仅留在此页，请先导出作品再刷新。库存以已保存记录为准。
        </div>
      )}
      {p && desk ? (
        <div className="desk5">
          <div className="top5">
            <button aria-label="返回作品库" onClick={() => library()}>
              <ArrowLeft />
            </button>
            <button
              className="workName5"
              aria-label={p.name + "，编辑作品信息"}
              onClick={() => E(p)}
            >
              <b>{p.name}</b>
              <small
                className="saveState5"
                data-saved={saving === "已保存"}
                aria-live="polite"
              >
                {saving}
              </small>
            </button>
            <div className="stages5" role="group" aria-label="作品流程">
              {(["创作", "备料", "跟拼"] as const).map((stage) => (
                <button
                  key={stage}
                  aria-pressed={stage === p.stage}
                  disabled={stage === "跟拼" && !beadCount(p)}
                  onClick={() => save({ ...p, stage })}
                >
                  {stage}
                </button>
              ))}
            </div>
            <button className="solid5" onClick={() => O(true)}>
              <Download />
              导出
            </button>
          </div>
          <div className="stage5" key={p.id}>
            {p.stage === "创作" ? (
              <Canvas
                key={JSON.stringify([p.id, p.batch, p.fingerprint])}
                beforeRescan={
                  rescan &&
                  rescan.replacement.id === p.id &&
                  rescan.replacement.batch === p.batch &&
                  rescan.replacement.grid === p.grid &&
                  rescan.replacement.fingerprint === p.fingerprint
                    ? rescan.previous
                    : undefined
                }
                {...desk}
                retake={() => {
                  if (p.origin === "实拍还原") T({ old: p });
                  else
                    A({
                      kind: p.cfg.mini ? "小挂件" : "图片转图",
                      url: p.source,
                      name: p.name,
                      old: p,
                    });
                }}
              />
            ) : p.stage === "备料" ? (
              <Prepare {...desk} />
            ) : (
              <Follow {...desk} />
            )}
          </div>
          {!!p.scanFlags?.length && (
            <details className="scan-hint">
              <summary>
                实拍待核 {p.scanFlags.length} 格 · AI 遮挡{" "}
                {p.scanFlags.filter((f) => f.source === "ai-occluded").length}{" "}
                格 · 本机补色{" "}
                {
                  p.scanFlags.filter(
                    (f) => f.inferred || f.source === "inferred",
                  ).length
                }{" "}
                格
              </summary>
              {p.scanFlags.map((f) => (
                <div key={f.i}>
                  第 {Math.floor(f.i / p.cfg.w) + 1} 行第 {(f.i % p.cfg.w) + 1}{" "}
                  列 ·{" "}
                  {f.kind
                    ? {
                        color: "颜色",
                        extra: "多豆",
                        missing: "缺豆",
                        alignment: "对齐",
                        occluded: "遮挡",
                      }[f.kind]
                    : f.source === "inferred"
                      ? "本机推断"
                      : "待核"}{" "}
                  {f.id >= 0 ? codes[f.id] : "空"}
                </div>
              ))}
            </details>
          )}
          {output && (
            <Output p={p} db={db} update={save} close={() => O(false)} />
          )}
        </div>
      ) : (
        <div className="shell5">
          <nav className="side5" aria-label="工作室导航">
            <b className="logo">
              <i />
              豆格
            </b>
            {nav.map(([n, Icon]) => (
              <button
                key={n}
                className={n === "数据实验室" ? "sidePeripheral5" : undefined}
                aria-pressed={page === n}
                aria-current={page === n ? "page" : undefined}
                aria-label={n}
                onClick={() => (n === "作品库" ? library() : go(n))}
              >
                <Icon />
                {n === "数据实验室" ? (
                  <>
                    <span className="navFull5">{n}</span>
                    <span className="navShort5">实验室</span>
                  </>
                ) : (
                  n
                )}
              </button>
            ))}
            <small>
              <Check />
              {saving === "已保存" ? "数据保存在本机" : saving}
            </small>
          </nav>
          <div className="stage5" key={page}>
            {page === "豆仓" ? (
              <Store {...shared} />
            ) : page === "数据实验室" ? (
              <Lab {...shared} />
            ) : (
              <div className={home ? "page5 workbench5" : "page5"}>
                {home || page === "创作" ? (
                  <>
                    <div className={home ? "row5 benchHeading5" : "row5"}>
                      <div className="pageHeading5">
                        <h1>{home ? "工作台" : "新建作品"}</h1>
                        <p>
                          {home
                            ? "新建作品，或继续上次的创作。"
                            : "选择你想开始的方式。"}
                        </p>
                      </div>
                      {home ? (
                        <div className="flow5">{upload}</div>
                      ) : (
                        <div className="flow5">
                          <span className="wideUpload5">{upload}</span>
                        </div>
                      )}
                    </div>
                    <div
                      className={home ? "actions5 benchActions5" : "actions5"}
                      role="group"
                      aria-label="创作方式"
                    >
                      {actions.map(([name, Icon, hint], index) => {
                        const isHomePrimary = home && name === "图片转图";
                        const btnNode = (
                          <button
                            key={name}
                            className={
                              isHomePrimary ? "solid5 benchPrimary5" : undefined
                            }
                            aria-label={home ? name : undefined}
                            aria-describedby={
                              home ? "bench-action-" + index : undefined
                            }
                            onClick={() => start(name)}
                          >
                            <i>
                              <Icon />
                            </i>
                            <span className="actionCopy5">
                              <b>{name}</b>
                              <small
                                id={home ? "bench-action-" + index : undefined}
                              >
                                {hint}
                              </small>
                            </span>
                            {isHomePrimary && (
                              <ArrowRight
                                className="benchArrow5"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        );
                        return isHomePrimary ? (
                          <BeamAction
                            key={name}
                            active
                            strength={0.55}
                            fullWidth
                            className="benchPrimaryWrap5"
                          >
                            {btnNode}
                          </BeamAction>
                        ) : (
                          btnNode
                        );
                      })}
                      {!home && (
                        <button className="mobileUpload5" onClick={importFile}>
                          <i>
                            <FileUp />
                          </i>
                          <b>导入作品</b>
                          <small>作品文件</small>
                        </button>
                      )}
                    </div>
                    {!home && (
                      <div className="panel5">
                        <h2>选多大的画布？</h2>
                        <p>
                          做挂件可以从 24 × 24 格开始，按 2.6 mm 豆估算约 6.2 cm
                          见方。多人合照建议先试 64
                          格以上，比较眼睛和轮廓再决定。
                        </p>
                      </div>
                    )}
                    {home && (
                      <section
                        className="benchRecent5"
                        aria-labelledby="recentWorks"
                      >
                        <div className="row5 recentHeading5">
                          <h2 id="recentWorks">最近作品</h2>
                          {recent[0] && (
                            <button
                              className="resume5"
                              onClick={() => open(recent[0])}
                              aria-label={"继续上次作品：" + recent[0].name}
                            >
                              <ArrowRight /> 继续上次
                            </button>
                          )}
                          <button onClick={() => library()}>
                            查看全部
                            <ChevronRight />
                          </button>
                        </div>
                        {recent.length ? (
                          <Library
                            works={recent.slice(0, 4)}
                            open={open}
                            save={save}
                          />
                        ) : (
                          <div className="benchEmpty5">
                            <div className="benchSample5">
                              <img
                                src={orbitExample}
                                alt=""
                                width="96"
                                height="96"
                              />
                            </div>
                            <div className="benchEmptyCopy5">
                              <h3>还没有作品</h3>
                              <p>用星环示例体验转图，无需上传。</p>
                            </div>
                            <button
                              className="line5"
                              onClick={() =>
                                A({
                                  kind: "图片转图",
                                  name: "星环示例",
                                  url: orbitExample,
                                })
                              }
                            >
                              用示例试一试 <ChevronRight />
                            </button>
                          </div>
                        )}
                        {(last || !!shortages.length) && (
                          <div className="flow5 benchFollowups5">
                            {last && (
                              <button
                                className="line5"
                                onClick={() =>
                                  create({ ...last, stage: "跟拼" })
                                }
                              >
                                继续跟拼 · {last.name} · {last.done.length}/
                                {beadCount(last)} 颗
                                <ChevronRight />
                              </button>
                            )}
                            {!!shortages.length && (
                              <button
                                className="line5 warn5"
                                onClick={() => library("缺豆")}
                              >
                                {shortages.length} 件作品缺豆
                                <ChevronRight />
                              </button>
                            )}
                          </div>
                        )}
                      </section>
                    )}
                  </>
                ) : page === "设置" ? (
                  <>
                    <h1>设置</h1>
                    <div className="panel5">
                      <h2>AI 实拍还原服务</h2>
                      {canConfigureAI ? (
                        <>
                          <p>{describeDeploymentPrivacy().settingsCopy}</p>
                          <button
                            className="solid5"
                            onClick={() => setAiSettingsOpen(true)}
                          >
                            配置 AI 服务
                          </button>
                        </>
                      ) : (
                        <p>{describeDeploymentPrivacy().settingsCopy}</p>
                      )}
                    </div>
                    <div className="panel5">
                      <h2>本机数据与隐私</h2>
                      <p>
                        清除当前站点的浏览器数据会删除创作台的作品、豆仓及浏览器中的实验记录。
                      </p>
                      <p>
                        创作台作品备份只包含图纸、历史与进度，不包含图片、库存、实验记录或密钥；可通过导入作品另存。
                      </p>
                      <div className="flow5">
                        <button
                          className="line5"
                          disabled={!works.length}
                          onClick={() =>
                            download(
                              "豆格作品库.json",
                              JSON.stringify(workLibraryOf(works)),
                              "application/json",
                            )
                          }
                        >
                          备份作品库
                        </button>
                        {upload}
                      </div>
                    </div>
                    <div className="panel5">
                      <h2>色卡 · MARD {codes.length} 色</h2>
                      <p>2.6 mm 与 5 mm 分开盘点，屏幕颜色仅供参考。</p>
                      <button className="line5" onClick={() => go("豆仓")}>
                        浏览色卡
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="row5">
                      <h1>作品库</h1>
                      <div className="flow5">
                        {upload}
                        <button className="solid5" onClick={() => go("创作")}>
                          <Plus />
                          新建
                        </button>
                      </div>
                    </div>
                    <div className="flow5">
                      <input
                        placeholder="搜索作品名或标签"
                        value={q}
                        onChange={(e) => Q(e.target.value)}
                      />
                      <select
                        value={size}
                        aria-label="尺寸"
                        onChange={(e) => Z(e.target.value)}
                      >
                        <option value="">全部尺寸</option>
                        {[
                          ...new Set(works.map((p) => p.cfg.w + "×" + p.cfg.h)),
                        ].map((s) => (
                          <option key={s}>{s}</option>
                        ))}
                      </select>
                      <input
                        aria-label="按色号或色名筛选"
                        placeholder="按色号或中文色名筛选"
                        value={color}
                        onChange={(e) => C(e.target.value)}
                      />
                    </div>
                    <div className="flow5">
                      {[
                        "全部",
                        "收藏",
                        "草稿",
                        "制作中",
                        "已完成",
                        "导入",
                        "实拍还原",
                        ...(works.some((w) => w.origin === "AI 创作") ||
                        filter === "AI 创作"
                          ? ["AI 创作"]
                          : []),
                        "缺豆",
                      ].map((s) => (
                        <button
                          key={s}
                          aria-pressed={filter === s}
                          onClick={() => H(s)}
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                    {found.length ? (
                      <Library
                        works={found}
                        open={open}
                        save={save}
                        details={E}
                      />
                    ) : (
                      <div className="empty5">
                        {works.length ? "没有符合条件的作品" : "还没有本机作品"}
                        <button
                          className="line5"
                          onClick={() =>
                            works.length ? library() : go("创作")
                          }
                        >
                          {works.length ? "清空筛选" : "开始创作"}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {edit && (
        <Popup title="管理作品" close={() => E(undefined)}>
          <div className="stack5">
            <input
              aria-label="作品名"
              maxLength={80}
              value={edit.name}
              onChange={(e) => E({ ...edit, name: e.target.value })}
            />
            <input
              placeholder="添加标签"
              maxLength={160}
              value={edit.tags}
              onChange={(e) => E({ ...edit, tags: e.target.value })}
            />
            <button
              className="solid5"
              disabled={!edit.name.trim()}
              onClick={() => {
                save(edit);
                E(undefined);
              }}
            >
              保存信息
            </button>
            <div className="flow5">
              <button
                onClick={() => {
                  create({
                    ...edit,
                    id: uid(),
                    batch: uid(),
                    fingerprint: crypto.randomUUID(),
                    done: [],
                    ready: [],
                    stage: "创作",
                    name: edit.name + " 副本",
                  });
                  E(undefined);
                }}
              >
                创建副本
              </button>
              <button onClick={() => exportWork(edit)}>导出作品文件</button>
              <button
                className="warn5"
                onClick={() => {
                  if (
                    confirm("删除这件作品？库存流水与已纳入的实验样本将保留。")
                  ) {
                    write({
                      ...db,
                      works: works.filter((w) => w.id !== edit.id),
                    });
                    X(edit);
                    E(undefined);
                    library();
                  }
                }}
              >
                删除作品
              </button>
            </div>
          </div>
        </Popup>
      )}
      {scan && (
        <BoardScan
          close={() => {
            scanLeaveGuardRef.current = null;
            scanRef.current = null;
            T(null);
            if (window.history.state?.scanSentinel) {
              poppingSentinelRef.current = true;
              historyIdxRef.current = Math.max(0, historyIdxRef.current - 1);
              window.history.back();
            }
          }}
          registerLeaveGuard={registerScanLeaveGuard}
          ensureBackFloor={ensureScanBackFloor}
          spec={scan.old?.spec}
          initialSize={scan.old?.cfg}
          specLocked={specLocked}
          retakeWorkName={scan.old?.name}
          stock={db.stock}
          create={(grid, w, h, warped, spec, saveOptions) => {
            const old = scan.old;
            const saveAsNew = saveOptions?.saveAsNew === true;
            const work =
              !saveAsNew &&
              old &&
              old.cfg.w === w &&
              old.cfg.h === h &&
              (!specLocked || old.spec === spec)
                ? {
                    ...revise(old, grid),
                    cfg: config(w, h),
                    stage: "创作" as const,
                    board: 0,
                  }
                : createWork(
                    old
                      ? saveAsNew
                        ? old.name + " 副本"
                        : old.name
                      : "实拍还原 " + w + "×" + h,
                    config(w, h),
                    grid,
                    "实拍还原",
                  );
            if (spec !== work.spec) work.ready = [];
            work.catalogVersion =
              saveOptions?.catalogVersion ?? inferCatalogVersionForGrid(grid);
            work.scanAppearance = saveOptions?.scanAppearance;
            if (old && old.id === work.id) {
              if (work.history === old.history)
                work.history = [
                  { ...scanState(old), grid: old.grid, time: old.time },
                  ...old.history,
                ].slice(0, 12);
              work.fingerprint = crypto.randomUUID();
              beforeRescan.current = { replacement: work, previous: old };
            } else if (saveOptions?.initialGrid?.length === grid.length) {
              work.original = saveOptions.initialGrid;
            }
            work.scanFlags = saveOptions?.scanFlags;
            work.scanLimit = saveOptions?.scanLimit;
            work.scanLocks = saveOptions?.scanLocks;
            work.scanOriginal = saveOptions?.scanOriginal;
            work.history = [
              ...(saveOptions?.history ?? []),
              ...work.history,
            ].slice(0, 12);
            work.scanOcclusion = saveOptions?.occluded === true;
            work.ref = warped ?? work.ref;
            work.layer = {
              ...layer(),
              alpha: 65,
              beads: 75,
              visible: true,
              locked: true,
            };
            work.spec = spec;
            work.bw = w;
            work.bh = h;
            scanLeaveGuardRef.current = null;
            scanRef.current = null;
            T(null);
            create(work);
          }}
        />
      )}
      {draft && (
        <NewWork
          draft={draft}
          db={db}
          close={() => A(undefined)}
          create={create}
        />
      )}
      {canConfigureAI && aiSettingsOpen && (
        <AI close={() => setAiSettingsOpen(false)} />
      )}
      {(message || deleted) && (
        <div role="status" className="toast5">
          {message || (
            <>
              作品已删除
              <button
                onClick={() => {
                  save(deleted!);
                  X(undefined);
                }}
              >
                撤销删除
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
