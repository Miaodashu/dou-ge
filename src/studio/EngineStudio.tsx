import { PlatformAI } from "./PlatformAI";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Clock3,
  Layers,
  Plus,
  Sparkles,
  Maximize2,
} from "lucide-react";
import { Runner } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import { stats, codes, colors as beadColors } from "../render/render";
import { NumberBox, Popup, Preview } from "./common";
import { config, createWork, uid, type Work } from "./model";
import {
  CORE,
  CoreError,
  coreRequest,
  isId,
  projectEvents,
  type CoreEvent,
  type CorePage,
  type Envelope,
  type Memory,
  type MemoryName,
  type SessionHead,
} from "./ai-core-client";
import "./ai-studio.css";
import "./ai-split.css";
import "./engine-studio.css";

const labels: Record<MemoryName, string> = {
  subject: "主体",
  palette: "配色",
  lockedRegions: "锁区",
  printNotes: "制作要求",
};
const stateNames: Record<string, string> = {
  awaiting_confirmation: "等待确认",
  queued: "已排队",
  running: "处理中",
  ready: "候选已就绪",
  canceled: "已取消",
  failed: "处理失败",
  unknown: "结果待确认，未自动重发",
};
const cleanText = (v: unknown) =>
  typeof v === "string" ? v.slice(0, 1000) : "";
function read<T>(key: string, fallback: T): T {
  try {
    const v = sessionStorage.getItem("douge-core-" + key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  try {
    sessionStorage.setItem("douge-core-" + key, JSON.stringify(value));
  } catch {
    /* Ephemeral UI still works. */
  }
}
function namedError(e: unknown) {
  if (e instanceof CoreError) {
    if (e.code === "idempotency_conflict")
      return "同一请求不能换内容。请放弃这条待重试命令后再发送。";
    if (e.status === 404) return "本机会话或候选已不存在，请检查当前数据库。";
    if (e.status === 409) return "状态已变化，请等记录刷新后再操作。";
    if (e.status === 403) return "只允许在本机使用工程会话。";
    if (e.status === 422) return "输入不符合要求，请检查文字和候选。";
  }
  return "无法连接本机会话服务；已保留当前稿。";
}

type Draft = {
  text: string;
  target?: string;
  view?: string;
  size: number;
  colors: number;
};
const blank: Draft = { text: "", size: 24, colors: 8 };
function safeDraft(id: string): Draft {
  const raw = read<Partial<Draft>>(id, {});
  return {
    text: cleanText(raw?.text),
    target: isId(raw?.target) ? raw.target : undefined,
    view: isId(raw?.view) ? raw.view : undefined,
    size:
      Number.isInteger(raw?.size) && raw.size! >= 16 && raw.size! <= 128
        ? raw.size!
        : 24,
    colors:
      Number.isInteger(raw?.colors) && raw.colors! >= 2 && raw.colors! <= 48
        ? raw.colors!
        : 8,
  };
}
function SessionPane({
  head,
  onCreate,
}: {
  head: SessionHead;
  onCreate: (v: Work) => void;
}) {
  const id = head.sessionId;
  const [draft, D] = useState(() => safeDraft(id));
  const [pageEvents, E] = useState<CoreEvent[]>([]);
  const [memory, M] = useState<Memory[]>([]);
  const [cursor, C] = useState(0);
  const [adopted, Adopted] = useState({ id: null as string | null, rev: 0 });
  const [online, O] = useState(false);
  const [loaded, L] = useState(false);
  const [busy, B] = useState(false);
  const [error, F] = useState("");
  const [held, H] = useState<Envelope | undefined>(() =>
    read<Envelope | undefined>(id + "-pending", undefined),
  );
  const [pane, P] = useState<"chat" | "preview">("chat");
  const [mode, V] = useState<"chart" | "image">("chart");
  const [expanded, X] = useState(false);
  const [highlight, Q] = useState<number>();
  const [memoryKey, K] = useState<MemoryName>("subject");
  const [memoryText, T] = useState("");
  const [grid, G] = useState<{ key: string; data: number[] }>();
  const [computeError, CE] = useState(false);
  const history = useRef<HTMLDivElement>(null);
  const historyPosition = useRef(0);
  const expand = useRef<HTMLButtonElement>(null);
  const active = useRef(true);
  const mutation = useRef(false);
  const wake = useRef<() => void>(() => {});
  const remembered = useRef(draft);
  const update = (next: Partial<Draft>) => {
    const value = { ...remembered.current, ...next };
    remembered.current = value;
    D(value);
    write(id, value);
  };
  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    let closed = false,
      reading = false,
      after = 0,
      timer = 0;
    async function tick() {
      if (closed || reading) return;
      reading = true;
      clearTimeout(timer);
      let delay = 700;
      try {
        const p = await coreRequest<CorePage>(
          "/sessions/" + id + "?after=" + after,
          undefined,
          controller.signal,
        );
        if (closed || p.sessionId !== id) return;
        const next = p.events;
        if (
          !Array.isArray(next) ||
          next.some((e, i) => e.seq !== after + i + 1)
        ) {
          after = 0;
          E([]);
          C(0);
          throw Error("event_gap");
        }
        if (next.length) {
          after = next[next.length - 1].seq;
          E((previous) => previous.concat(next));
          C(after);
        }
        M(p.memory);
        Adopted({ id: p.selectedVersionId, rev: p.selectionRev });
        O(true);
        L(true);
        if (p.lastSeq > after && next.length) delay = 0;
      } catch {
        if (!closed) O(false);
      } finally {
        reading = false;
        if (!closed) timer = window.setTimeout(tick, delay);
      }
    }
    wake.current = () => {
      void tick();
    };
    const offline = () => O(false);
    window.addEventListener("offline", offline);
    window.addEventListener("online", tick);
    void tick();
    return () => {
      closed = true;
      active.current = false;
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", tick);
    };
  }, [id]);
  const projected = useMemo(() => projectEvents(pageEvents), [pageEvents]);
  const { candidates, jobs, messages, lastUser } = projected;
  const candidate =
    candidates.find((v) => v.versionId === draft.view) ?? candidates[0];
  const target = candidates.find((v) => v.versionId === draft.target);
  const latest = candidates.at(-1);
  const n = (v: string) => candidates.findIndex((c) => c.versionId === v) + 1;
  const activeSize = candidate?.chartConfig.size ?? 24,
    activeColors = candidate?.chartConfig.colors ?? 8;
  const asset = candidate ? CORE + "/assets/" + candidate.assetId : "";
  const cfg = useMemo(
    () => ({
      ...config(activeSize),
      max: activeColors,
      mini: activeSize <= 36,
    }),
    [activeSize, activeColors],
  );
  const gridKey = candidate?.versionId ?? "";
  const chart = grid?.key === gridKey ? grid.data : undefined;
  const palette = useMemo(() => (chart ? stats(chart) : []), [chart]);
  const activeHighlight = palette.find(([id]) => id === highlight);
  const displayGrid = useMemo(
    () =>
      chart && activeHighlight
        ? chart.map((id) => (id === activeHighlight[0] ? id : -1))
        : chart,
    [chart, activeHighlight],
  );

  useEffect(() => {
    CE(false);
    if (!asset) return;
    let canceled = false;
    const runner = new Runner();
    runner
      .run(asset, cfg)
      .then((r) => {
        if (canceled) return;
        const raw = r.grids[cfg.mini ? 9 : 7];
        if (!raw) throw Error("grid unavailable");
        G({
          key: gridKey,
          data: cfg.mini ? connectShort(raw, cfg.w, []) : raw,
        });
      })
      .catch(() => {
        if (!canceled) CE(true);
      });
    return () => {
      canceled = true;
      runner.dispose();
    };
  }, [asset, cfg, gridKey]);
  function showPane(next: "chat" | "preview") {
    if (next === pane) return;
    if (next === "preview")
      historyPosition.current = history.current?.scrollTop ?? 0;
    P(next);
    if (next === "chat")
      requestAnimationFrame(() => {
        if (history.current)
          history.current.scrollTop = historyPosition.current;
      });
  }
  function view(id: string) {
    if (candidate?.versionId !== id) Q(undefined);
    update({ view: id });
    if (matchMedia("(max-width: 710px)").matches) showPane("preview");
  }
  async function perform(fn: () => Promise<void>) {
    if (mutation.current) return;
    mutation.current = true;
    B(true);
    F("");
    try {
      await fn();
      wake.current();
    } catch (e) {
      if (active.current) F(namedError(e));
    } finally {
      mutation.current = false;
      if (active.current) B(false);
    }
  }
  function submit(kind: "send" | "transform") {
    if (held) {
      if (!online || busy) return;
      void execute(held);
      return;
    }
    if (
      !online ||
      busy ||
      (kind === "send" && !draft.text.trim()) ||
      (kind === "transform" && !candidate)
    )
      return;
    const base = kind === "transform" ? candidate : target;
    const e: Envelope = {
      requestId: uid(),
      text: kind === "transform" ? "调整网格与颜色上限" : draft.text.trim(),
      intent: kind === "transform" ? "transform" : base ? "remix" : "generate",
      baseVersionId: base?.versionId,
      size: draft.size,
      colors: draft.colors,
    };
    void execute(e);
  }
  async function execute(e: Envelope) {
    if (mutation.current) return;
    H(e);
    write(id + "-pending", e);
    await perform(async () => {
      await coreRequest("/sessions/" + id + "/messages", e);
      write(id + "-pending", null);
      if (active.current) {
        H(undefined);
        if (
          e.intent !== "transform" &&
          remembered.current.text.trim() === e.text
        )
          update({ text: "" });
      }
    });
  }
  const turns = messages.filter((m) => m.role === "user");
  const linked = new Set(turns.map((m) => m.jobId).filter(Boolean));
  function renderJob(jid: string, status: string) {
    return (
      <div key={jid} className="coreJob5">
        <span>{stateNames[status] ?? status}</span>
        {status === "awaiting_confirmation" && (
          <button
            className="line5"
            disabled={busy || !online}
            onClick={() =>
              perform(async () => {
                await coreRequest("/jobs/" + jid + "/confirm", {});
              })
            }
          >
            确认生成
          </button>
        )}
        {["awaiting_confirmation", "queued", "running", "unknown"].includes(
          status,
        ) && (
          <button
            disabled={busy || !online}
            onClick={() =>
              perform(async () => {
                await coreRequest("/jobs/" + jid + "/cancel", {});
              })
            }
          >
            取消任务
          </button>
        )}
      </div>
    );
  }
  function renderCandidate(c: (typeof candidates)[number]) {
    const i = n(c.versionId) - 1;
    return (
      <section
        key={c.versionId}
        className="coreCandidate5"
        aria-label={"第 " + (i + 1) + " 稿"}
        data-version-id={c.versionId}
      >
        <img src={CORE + "/assets/" + c.assetId} alt="" />
        <div>
          <b>第 {i + 1} 稿</b>
          <small>
            {c.parentId ? "源自第 " + n(c.parentId) + " 稿" : "原始候选"} ·{" "}
            {c.chartConfig.size} 格
          </small>
        </div>
        <button
          aria-pressed={candidate?.versionId === c.versionId}
          onClick={() => view(c.versionId)}
        >
          查看
        </button>
        <button
          aria-pressed={target?.versionId === c.versionId}
          onClick={() => update({ target: c.versionId })}
        >
          作为修改对象
        </button>
      </section>
    );
  }
  const memoryNames = Object.keys(labels) as MemoryName[];
  return (
    <div
      className="coreSession5"
      data-session-id={id}
      data-cursor={cursor}
      data-mobile-view={pane}
    >
      <div className="aiSplitTabs5" role="group" aria-label="AI 工作室视图">
        <button aria-pressed={pane === "chat"} onClick={() => showPane("chat")}>
          对话
        </button>
        <button
          aria-pressed={pane === "preview"}
          onClick={() => showPane("preview")}
        >
          预览
        </button>
      </div>
      <div className="corePanels5">
        <section aria-label="创作对话" className="aiMain5 coreChat5">
          <div className="aiTitleBar5">
            <div>
              <h2>{head.title}</h2>
              <small>工程会话 · SQLite</small>
            </div>
          </div>
          {!online && (
            <p className="coreNotice5" role="status">
              {loaded ? "已断开，保留当前稿" : "正在连接本机服务…"}
            </p>
          )}
          <div
            className="coreTimeline5"
            role="region"
            aria-label="对话记录"
            tabIndex={0}
            ref={history}
          >
            {!messages.length && (
              <div className="coreWelcome5">
                <Sparkles />
                <h3>先做一张，再挑哪稿继续改。</h3>
                <p>这里使用固定的本机测试图，不调用外部模型。</p>
              </div>
            )}
            {turns.map((turn) => (
              <article className="coreTurn5" key={turn.id}>
                <p className="coreMessage5" data-role="user">
                  {turn.text}
                </p>
                {turn.jobId &&
                  jobs.has(turn.jobId) &&
                  renderJob(turn.jobId, jobs.get(turn.jobId)!)}
                {turn.jobId &&
                  candidates
                    .filter((c) => c.jobId === turn.jobId)
                    .map(renderCandidate)}
              </article>
            ))}
            {[...jobs]
              .filter(([id]) => !linked.has(id))
              .map(([id, status]) => renderJob(id, status))}
            {candidates
              .filter((c) => !linked.has(c.jobId))
              .map(renderCandidate)}
          </div>
          <form
            className="aiComposer5"
            onSubmit={(e) => {
              e.preventDefault();
              submit("send");
            }}
          >
            {target ? (
              <div className="coreTarget5">
                <b>修改对象：第 {n(target.versionId)} 稿</b>
                <button
                  type="button"
                  onClick={() => update({ target: undefined })}
                >
                  清除
                </button>
              </div>
            ) : (
              <small>没选修改对象时，会新建候选。</small>
            )}
            <textarea
              rows={2}
              aria-label="描述你的拼豆构想"
              placeholder="例如：戴蓝围巾的橘猫"
              maxLength={1000}
              value={draft.text}
              onChange={(e) => update({ text: e.target.value })}
            />
            <div className="coreSend5">
              <small>演示服务 · 不调用付费模型</small>
              {held ? (
                <button
                  type="button"
                  className="solid5"
                  disabled={!online || busy}
                  onClick={() => submit("send")}
                >
                  重试同一发送
                </button>
              ) : (
                <button
                  type="submit"
                  className="solid5"
                  disabled={!online || busy || !draft.text.trim()}
                >
                  发送
                </button>
              )}
            </div>
            {held && (
              <small>
                上一条未确认收到；重试使用相同请求号，不新建第二条。
              </small>
            )}
            {error && (
              <p role="alert" className="aiNotice5">
                {error}
              </p>
            )}
          </form>
        </section>
        <section className="aiCanvasPanel5 coreCanvas5" aria-label="图纸预览">
          <div className="aiCanvasHead5">
            <div>
              <span className="aiKicker5">作品画布</span>
              <h2>图纸预览</h2>
            </div>
            <button
              className="solid5"
              disabled={!candidate || !chart?.some((x) => x >= 0)}
              onClick={() => {
                if (!candidate || !chart) return;
                const w = createWork(head.title, cfg, chart, "AI 创作");
                w.mode = cfg.mini ? 9 : 7;
                w.join = cfg.mini;
                onCreate(w);
              }}
            >
              进入像素编辑 <ArrowRight />
            </button>
          </div>
          {candidate &&
            (adopted.id === candidate.versionId ? (
              <small>已采用此稿 · 不会因新结果改变</small>
            ) : (
              <button
                className="line5"
                disabled={!online || busy}
                onClick={() =>
                  perform(async () => {
                    const picked = await coreRequest<{
                      selectedVersionId: string;
                      selectionRev: number;
                    }>("/sessions/" + id + "/selection", {
                      versionId: candidate.versionId,
                      expectedRevision: adopted.rev,
                    });
                    if (active.current)
                      Adopted({
                        id: picked.selectedVersionId,
                        rev: picked.selectionRev,
                      });
                  })
                }
              >
                采用此稿
              </button>
            ))}
          {latest && latest.versionId !== candidate?.versionId && (
            <button className="line5" onClick={() => view(latest.versionId)}>
              查看新候选
            </button>
          )}
          {candidate ? (
            <figure className="aiViewer5" aria-label="当前候选预览">
              <div className="aiPreviewBar5">
                <div
                  className="aiViewToggle5"
                  role="group"
                  aria-label="稿件预览模式"
                >
                  <button
                    aria-pressed={mode === "chart"}
                    onClick={() => V("chart")}
                  >
                    拼豆预览
                  </button>
                  <button
                    aria-pressed={mode === "image"}
                    onClick={() => V("image")}
                  >
                    AI 原图
                  </button>
                </div>
                <button ref={expand} className="line5" onClick={() => X(true)}>
                  <Maximize2 /> 放大预览
                </button>
              </div>
              <div className="aiViewport5">
                {mode === "image" ? (
                  <img src={asset} alt="AI 原图" />
                ) : chart ? (
                  <div role="img" aria-label="拼豆图纸预览">
                    <Preview g={displayGrid ?? chart} w={activeSize} />
                  </div>
                ) : (
                  <p role="status">
                    {computeError ? "无法生成本地图纸" : "正在本机转图…"}
                  </p>
                )}
              </div>
              <figcaption>
                <span>正在看：第 {n(candidate.versionId)} 稿</span> ·{" "}
                {activeSize} × {activeSize} 格
                {chart ? " · " + stats(chart).length + " 色" : ""}
              </figcaption>
            </figure>
          ) : (
            <div className="aiCanvasEmpty5">
              <Layers />
              <p>确认生成后，候选会在这里变成拼豆图纸。</p>
            </div>
          )}
          {mode === "chart" && palette.length > 0 && (
            <div className="corePalette5" role="group" aria-label="点色号高亮">
              <div className="corePaletteHead5">
                <b>点色号看位置</b>
                {activeHighlight && (
                  <button type="button" onClick={() => Q(undefined)}>
                    取消高亮
                  </button>
                )}
              </div>
              <div className="coreSwatches5">
                {palette.map(([id, count]) => (
                  <button
                    key={id}
                    aria-pressed={activeHighlight?.[0] === id}
                    aria-label={codes[id] + "，" + count + " 颗"}
                    onClick={() =>
                      Q(activeHighlight?.[0] === id ? undefined : id)
                    }
                  >
                    <span
                      aria-hidden="true"
                      style={{ background: beadColors[id] }}
                    />
                    {codes[id]}
                  </button>
                ))}
              </div>
              {activeHighlight && (
                <small role="status">
                  正在高亮 {codes[activeHighlight[0]]} · {activeHighlight[1]}{" "}
                  颗，不修改图纸。
                </small>
              )}
            </div>
          )}
          <div className="coreControls5">
            <NumberBox
              label="图纸格数"
              value={draft.size}
              min={16}
              max={128}
              on={(size) => update({ size })}
            />
            <NumberBox
              label="颜色上限"
              value={draft.colors}
              min={2}
              max={48}
              on={(colors) => update({ colors })}
            />
            <button
              className="line5"
              disabled={!candidate || !online || busy || !!held}
              onClick={() => submit("transform")}
            >
              另存转图版本
            </button>
            <small>用当前查看的原图重新转图，不重新生图。</small>
          </div>
          <details className="coreMemory5">
            <summary>会话记忆 · {memory.length} 项</summary>
            {memory.map((m) => (
              <div key={m.name}>
                <b>{labels[m.name]}：</b>
                <span>{m.value}</span>
                <button
                  disabled={!online || busy}
                  onClick={() =>
                    perform(async () => {
                      await coreRequest("/sessions/" + id + "/memory", {
                        name: m.name,
                        value: null,
                      });
                    })
                  }
                >
                  移除
                </button>
              </div>
            ))}
            <label>
              记忆类型{" "}
              <select
                value={memoryKey}
                onChange={(e) => K(e.target.value as MemoryName)}
              >
                {memoryNames.map((k) => (
                  <option key={k} value={k}>
                    {labels[k]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              要记住的内容{" "}
              <input
                value={memoryText}
                maxLength={280}
                onChange={(e) => T(e.target.value)}
              />
            </label>
            <button
              className="line5"
              disabled={!online || busy || !lastUser || !memoryText.trim()}
              onClick={() =>
                perform(async () => {
                  await coreRequest("/sessions/" + id + "/memory", {
                    name: memoryKey,
                    value: memoryText,
                    sourceMessageId: lastUser,
                  });
                  if (active.current) T("");
                })
              }
            >
              固定到本会话
            </button>
            <small>手动确认，不同步到其他会话。</small>
          </details>
        </section>
      </div>
      {expanded && candidate && (
        <Popup
          title="放大预览"
          wide
          close={() => {
            X(false);
            requestAnimationFrame(() =>
              expand.current?.focus({ preventScroll: true }),
            );
          }}
        >
          <div className="aiViewport5 aiZoomCanvas5">
            {mode === "image" ? (
              <img src={asset} alt="放大的 AI 原图" />
            ) : chart ? (
              <div role="img" aria-label="放大的拼豆图纸">
                <Preview g={chart} w={activeSize} />
              </div>
            ) : (
              <p>正在本机转图…</p>
            )}
          </div>
        </Popup>
      )}
    </div>
  );
}

export function EngineStudio({ onCreate }: { onCreate: (w: Work) => void }) {
  const [sessions, S] = useState<SessionHead[]>([]);
  const [sid, A] = useState(() => read<string>("active", ""));
  const [error, E] = useState("");
  const [busy, B] = useState(false);
  const [rail, R] = useState(false);
  const inFlight = useRef(false);
  const head = sessions.find((v) => v.sessionId === sid);
  function setActive(id: string) {
    A(id);
    write("active", id);
    R(false);
  }
  async function load(signal?: AbortSignal) {
    E("");
    try {
      const r = await coreRequest<{ sessions: SessionHead[] }>(
        "/sessions",
        undefined,
        signal,
      );
      if (signal?.aborted) return;
      const items = r.sessions.filter((x) => isId(x.sessionId));
      S(items);
      A((old) =>
        items.some((x) => x.sessionId === old)
          ? old
          : (items[0]?.sessionId ?? ""),
      );
    } catch (e) {
      if (!signal?.aborted) E(namedError(e));
    }
  }
  useEffect(() => {
    const c = new AbortController();
    void load(c.signal);
    return () => c.abort();
  }, []);
  async function create() {
    if (inFlight.current) return;
    inFlight.current = true;
    B(true);
    E("");
    try {
      const title =
        "新创作 " +
        new Intl.DateTimeFormat("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date());
      const fresh = await coreRequest<{ sessionId: string }>("/sessions", {
        title,
      });
      S((previous) => [{ sessionId: fresh.sessionId, title }, ...previous]);
      setActive(fresh.sessionId);
    } catch (e) {
      E(namedError(e));
    } finally {
      inFlight.current = false;
      B(false);
    }
  }
  return (
    <section className="aiDesk5 coreDesk5" aria-labelledby="coreHeading">
      <header className="aiDeskHead5">
        <div>
          <span className="aiKicker5">
            <Sparkles /> 豆格本机工程预览
          </span>
          <h1 id="coreHeading">AI 工作室</h1>
          <p>一句话创作，候选与修改对象各自保留。</p>
        </div>
        <button
          className="line5 coreRailToggle5"
          aria-expanded={rail}
          onClick={() => R(!rail)}
        >
          <Clock3 /> 会话
        </button>
      </header>
      <PlatformAI onCreate={onCreate} />
      {error && (
        <div role="alert" className="coreNotice5">
          {error} <button onClick={() => void load()}>重新连接</button>
        </div>
      )}
      <div className="coreLayout5">
        <aside className="aiRail5 coreRail5" data-open={rail}>
          <nav aria-label="创作会话">
            <h2>创作会话</h2>
            <button
              className="line5 aiNew5"
              disabled={busy}
              onClick={() => void create()}
            >
              <Plus /> 新建会话
            </button>
            <div className="aiSessionList5">
              {sessions.map((s) => (
                <button
                  key={s.sessionId}
                  aria-current={s.sessionId === sid ? "true" : undefined}
                  onClick={() => setActive(s.sessionId)}
                >
                  {s.title}
                </button>
              ))}
            </div>
          </nav>
          <small>与旧演示的本机草稿分开保存。</small>
        </aside>
        {head ? (
          <SessionPane key={head.sessionId} head={head} onCreate={onCreate} />
        ) : (
          <div className="coreWelcome5">
            <h2>还没有选中会话</h2>
            <p>从「新建会话」开始。这里不迁移原来的浏览器作品。</p>
          </div>
        )}
      </div>
    </section>
  );
}
