import { PlatformAI } from "./PlatformAI";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Clock3,
  ImagePlus,
  Layers,
  Maximize2,
  Pencil,
  Plus,
  Settings2,
  Sparkles,
  Trash2,
  X,
  ScanLine,
  Shapes,
} from "lucide-react";
import { Runner } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import { structure } from "../algorithm/structure";
import { stats } from "../render/render";
import { AI, callAI, canConfigureAI, currentAIService } from "./AI";
import { demoCandidates } from "./ai-demo";
import { compileBeadPrompt } from "./ai-prompt";
import { AIBusyArt, AIStatusSpark } from "./AIMotion";
import {
  readAIProjects,
  removeAIProject,
  saveAIProject,
  type AISnapshot,
  type AIRun,
} from "./ai-projects";
import { NumberBox, pickFile, Popup, Preview } from "./common";
import { config, createWork, imageFile, layer, uid, type Work } from "./model";
import { WashPanel } from "./WashPanel";
import "./ai-studio.css";
import "./ai-split.css";

type Target = AISnapshot["target"];
const examples = ["戴蓝围巾的橘猫", "月亮上的小兔子", "海边的蓝白灯塔"];
const settings = (target: Target) =>
  target === "pendant" ? { size: 24, colors: 8 } : { size: 64, colors: 16 };
const blank = (): AISnapshot => ({
  id: uid(),
  title: "未命名会话",
  updated: Date.now(),
  prompt: "",
  target: "pendant",
  size: 24,
  colors: 8,
  zoom: 1,
  runs: [],
});
const activeKey = "douge-ai-active";
function activeId(id?: string) {
  try {
    if (id) sessionStorage.setItem(activeKey, id);
    return sessionStorage.getItem(activeKey);
  } catch {
    return null;
  }
}
function formatTime(ms: number) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(ms);
}
async function localCandidate(url: unknown) {
  if (
    typeof url !== "string" ||
    !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(url) ||
    url.length > 22_000_000
  )
    throw Error("服务未返回可用的 PNG 图片");
  const im = new Image();
  im.src = url;
  await im.decode();
  // Keep previews bounded. Only generated outputs (not reference uploads) are stored.
  const scale = Math.min(1, 768 / Math.max(im.width, im.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(im.width * scale));
  canvas.height = Math.max(1, Math.round(im.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("浏览器无法处理生成的图片");
  ctx.drawImage(im, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

export function AIStudio({ onCreate }: { onCreate: (work: Work) => void }) {
  const [projects, setProjects] = useState<AISnapshot[]>([]);
  const [project, setProject] = useState(blank);
  const current = useRef(project);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const task = useRef<AbortController>(undefined);
  const requested = useRef(new Map<string, AISnapshot>());
  const mounted = useRef(false);
  const [ready, setReady] = useState(false);
  const [storage, setStorage] = useState("");
  const [panel, setPanel] = useState<"history">();
  // Which job the left column is doing. "wash" is the free local path and the
  // default when the user arrives with an image; "create" is the original chat
  // box, kept because a text idea is still a legitimate starting point.
  const [job, setJob] = useState<"wash" | "create">("create");
  const [mobileView, setMobileView] = useState<"chat" | "preview">("chat");
  const desk = useRef<HTMLElement>(null);
  const chatPosition = useRef({ outer: 0, history: 0 });
  const [configure, setConfigure] = useState(false);
  const [service, setService] = useState(currentAIService);
  const [localDemo, setDemo] = useState(!service.connected);
  const demo = !canConfigureAI || localDemo;
  const [running, setRunning] = useState(false);
  const [view, setView] = useState<"image" | "chart">("chart");
  const [expanded, setExpanded] = useState(false);
  const [revealing, setRevealing] = useState<string>();
  const realPending = running && !demo;
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const [referenceImage, setReferenceImage] = useState("");
  const [referenceName, setReferenceName] = useState("");
  // The image being washed. Separate from `referenceImage` because that one is
  // sent to a model and is deliberately never persisted; this one never leaves
  // the browser at all.
  const [washImage, setWashImage] = useState("");
  const [remixFrom, setRemixFrom] = useState<string>();
  const [memoryInput, setMemoryInput] = useState("");
  const attachVersion = useRef(0);
  const [preview, setPreview] = useState<{
    key: string;
    grid: number[];
    ms: number;
  }>();
  const [previewError, setPreviewError] = useState("");
  const rename = useRef<HTMLInputElement>(null);
  const historyBox = useRef<HTMLDivElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const defaults = settings(project.target);
  const size = project.size ?? defaults.size;
  const maxColors = project.colors ?? defaults.colors;
  const zoom = project.zoom ?? 1;
  const snap = project.snap ?? false;
  const rings = project.target === "pendant";
  const cfg = useMemo(() => {
    const c = config(size);
    return {
      ...c,
      max: maxColors,
      mini: rings,
      snap,
      frame: { ...c.frame, zoom },
    };
  }, [size, maxColors, rings, zoom, snap]);

  function update(p: AISnapshot) {
    current.current = p;
    setProject(p);
  }
  function useProject(p: AISnapshot) {
    attachVersion.current++;
    update(p);
    activeId(p.id);
    setView("chart");
    setExpanded(false);
    setRevealing(undefined);
    setReferenceImage("");
    setReferenceName("");
    setRemixFrom(undefined);
    setMemoryInput("");
    setMessage("");
    setFailure("");
    setPanel(undefined);
    setMobileView("chat");
    chatPosition.current = { outer: 0, history: 0 };
    if (historyBox.current) historyBox.current.scrollTop = 0;
  }
  useEffect(() => {
    let live = true;
    mounted.current = true;
    // Wait for pending writes from the previous page mount before restoring.
    lastWrite
      .then(readAIProjects)
      .then((items) => {
        if (!live) return;
        setProjects(items);
        const saved = items.find((item) => item.id === activeId()) ?? items[0];
        if (saved) useProject(saved);
      })
      .catch(() => {
        if (live) setStorage("无法读取本机会话，当前内容不会保证保存。");
      })
      .finally(() => {
        if (live) setReady(true);
      });
    return () => {
      live = false;
      mounted.current = false;
      task.current?.abort();
    };
  }, []);

  function queue(work: () => Promise<void>) {
    writes.current = Promise.all([writes.current, lastWrite]).then(async () => {
      try {
        await work();
        if (mounted.current) setStorage("");
      } catch {
        if (mounted.current)
          setStorage(
            "本机保存失败。保持页面打开，或将候选保存到作品库后再刷新。",
          );
      }
    });
    lastWrite = writes.current;
  }
  function change(delta: Partial<AISnapshot>) {
    const p = { ...current.current, ...delta, updated: Date.now() };
    update(p);
    activeId(p.id);
    // Don't record blank new sessions until the user enters content.
    if (
      !p.prompt.trim() &&
      !p.runs.length &&
      !p.memory?.length &&
      p.title === "未命名会话" &&
      !projects.some((item) => item.id === p.id)
    )
      return;
    setProjects((old) => [p, ...old.filter((item) => item.id !== p.id)]);
    requested.current.set(p.id, p);
    queue(async () => {
      if (requested.current.get(p.id) !== p) return;
      try {
        await saveAIProject(p);
      } finally {
        if (requested.current.get(p.id) === p) requested.current.delete(p.id);
      }
    });
  }

  const all = project.runs.flatMap((run) =>
    run.images.map((src, i) => ({ run, src, key: run.id + "-" + i })),
  );
  const selected = all.find((item) => item.key === project.selected) ?? all[0];
  const latestRun = project.runs.at(-1);
  const latest = latestRun
    ? all.find((item) => item.run.id === latestRun.id)
    : undefined;
  const unread = latest && project.seenRun !== latest.run.id;
  const src = selected?.src;
  const key = selected
    ? selected.key +
      "-" +
      size +
      "-" +
      maxColors +
      "-" +
      zoom +
      "-" +
      rings +
      "-" +
      snap
    : "";
  const valid = preview?.key === key ? preview : undefined;
  const beadStats = useMemo(() => (valid ? stats(valid.grid) : []), [valid]);
  const risks = useMemo(
    () => (valid && rings ? structure(valid.grid, size) : undefined),
    [valid, rings, size],
  );
  useEffect(() => {
    setPreviewError("");
    if (!src) return;
    let live = true;
    const runner = new Runner();
    const timer = window.setTimeout(() => {
      runner
        .run(src, cfg)
        .then((res) => {
          if (!live) return;
          const raw = res.grids[rings ? 9 : 7];
          if (!raw) throw Error("没有得到图纸");
          setPreview({
            key,
            grid: rings ? connectShort(raw, size, []) : raw,
            ms: res.time,
          });
        })
        .catch(() => {
          if (live) setPreviewError("本机转图失败，可切换候选或重新调整图纸。");
        });
    }, 90);
    return () => {
      live = false;
      clearTimeout(timer);
      runner.dispose();
    };
  }, [src, key, cfg, rings, size]);

  function switchView(next: "chat" | "preview") {
    if (next === mobileView) return;
    if (next === "preview") {
      chatPosition.current = {
        outer: desk.current?.scrollTop ?? 0,
        history: historyBox.current?.scrollTop ?? 0,
      };
      if (desk.current) desk.current.scrollTop = 0;
    }
    setMobileView(next);
    if (next === "chat")
      requestAnimationFrame(() => {
        if (desk.current) desk.current.scrollTop = chatPosition.current.outer;
        if (historyBox.current)
          historyBox.current.scrollTop = chatPosition.current.history;
      });
  }
  function select(key: string) {
    const item = all.find((candidate) => candidate.key === key);
    if (!item) return;
    if (selected?.key !== key) setRevealing(key);
    if (selected?.key !== key || (unread && item.run.id === latestRun?.id))
      change({
        selected: key,
        ...(item.run.id === latestRun?.id ? { seenRun: item.run.id } : {}),
      });
    if (matchMedia("(max-width: 710px)").matches) switchView("preview");
  }
  function openPreview() {
    if (unread && selected?.run.id === latestRun?.id && latestRun)
      change({ seenRun: latestRun.id });
    switchView("preview");
  }
  function stop() {
    task.current?.abort();
    task.current = undefined;
    setRunning(false);
    setMessage("已停止等待。若请求已发出，服务商仍可能计费。");
  }
  async function generate() {
    if (running || task.current || !project.prompt.trim() || !ready) return;
    if (project.runs.length >= 24) {
      setFailure(
        "这个会话已保留二十四轮候选。为保证存储流畅，请新建会话继续生成。",
      );
      return;
    }
    if (!demo && !service.connected) {
      setFailure("请先连接服务，或切换到本机演示。");
      return;
    }
    if (!demo && referenceImage && !service.capabilities.referenceImage) {
      setFailure("当前模型不支持参考图，请移除参考图或更换支持改绘的模型。");
      return;
    }
    const prompt = project.prompt.trim();
    if (
      !demo &&
      !confirm(
        "将把提示词" +
          (referenceImage ? "及「" + referenceName + "」参考图" : "") +
          "发送给 " +
          service.name +
          "，可能计费。确认生成？",
      )
    )
      return;
    setFailure("");
    setMessage(demo ? "正在准备本机演示…" : "正在生成原图…");
    setRunning(true);
    const ctrl = new AbortController();
    task.current = ctrl;
    try {
      const useTransparent =
        rings && !demo && service.capabilities.transparentBg;
      const compiledPrompt = compileBeadPrompt({
        prompt,
        target: project.target,
        size,
        colors: maxColors,
        memory: project.memory,
        hasReference: !!referenceImage,
        isRemix: !!remixFrom && !!referenceImage,
        transparentBg: useTransparent,
      });
      const images = demo
        ? demoCandidates()
        : [
            await localCandidate(
              (
                await callAI(
                  "generate",
                  {
                    prompt: compiledPrompt,
                    image: referenceImage || undefined,
                    transparent: useTransparent,
                    confirm: true,
                  },
                  ctrl.signal,
                )
              ).image,
            ),
          ];
      if (ctrl.signal.aborted) return;
      const run: AIRun = {
        id: uid(),
        created: Date.now(),
        demo,
        prompt,
        images,
        parentKey: remixFrom && referenceImage ? remixFrom : undefined,
        target: project.target,
        size,
        colors: maxColors,
      };
      change({
        runs: [...current.current.runs, run],
        title:
          project.title === "未命名会话"
            ? [...prompt].slice(0, 36).join("")
            : project.title,
        selected: current.current.selected ?? selected?.key ?? run.id + "-0",
      });
      if (!selected) {
        setView("chart");
        setRevealing(run.id + "-0");
      }
      setMessage(demo ? "本机演示候选已就绪 · 未调用模型" : "新候选已就绪");
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setFailure(
          e instanceof Error ? e.message : "生成失败，请检查服务后重试。",
        );
        setMessage("");
      }
    } finally {
      if (task.current === ctrl) {
        setRunning(false);
        task.current = undefined;
      }
    }
  }
  function pickReference() {
    const id = ++attachVersion.current;
    pickFile(
      async (f) => {
        const data = await imageFile(f);
        if (id !== attachVersion.current) return;
        setReferenceImage(data);
        setReferenceName(f.name);
        setRemixFrom(undefined);
        setFailure("");
      },
      (s) => {
        if (id === attachVersion.current) setFailure(s);
      },
    );
  }
  function remixSelected() {
    if (!selected) return;
    if (!demo && !service.capabilities.referenceImage) {
      setFailure("当前连接的模型不支持参考图改绘，请切换模型或开启演示。");
      return;
    }
    attachVersion.current++;
    setReferenceImage(selected.src);
    setReferenceName("当前选中候选稿");
    setRemixFrom(selected.key);
    setFailure("");
    if (matchMedia("(max-width: 710px)").matches) setMobileView("chat");
  }
  function addMemory() {
    const item = memoryInput.trim().slice(0, 120);
    if (!item) return;
    const prev = current.current.memory ?? [];
    if (!prev.includes(item) && prev.length < 8) {
      change({ memory: [...prev, item] });
    }
    setMemoryInput("");
  }
  function removeMemory(targetItem: string) {
    const prev = current.current.memory ?? [];
    change({ memory: prev.filter((x) => x !== targetItem) });
  }
  function enterEditor() {
    if (!valid || !valid.grid.some((n) => n >= 0)) return;
    const work = createWork(
      project.title === "未命名会话" ? "AI 草稿" : project.title,
      cfg,
      valid.grid,
      "AI 创作",
    );
    work.mode = rings ? 9 : 7;
    work.join = rings;
    work.ms = valid.ms;
    if (src) {
      work.ref = src;
      work.layer = { ...layer(), visible: false };
    }
    onCreate(work);
  }
  function closeSettings() {
    const next = currentAIService();
    if (next.connected !== service.connected) setDemo(!next.connected);
    setService(next);
    setConfigure(false);
  }
  function removeCurrent() {
    if (
      !confirm(
        "只删除这个 AI 会话和候选。已进入作品库的图纸不受影响。确定删除？",
      )
    )
      return;
    const id = project.id;
    const rest = projects.filter((item) => item.id !== id);
    requested.current.delete(id);
    setProjects(rest);
    useProject(rest[0] ?? blank());
    queue(() => removeAIProject(id));
  }

  return (
    <section
      className="aiDesk5"
      aria-labelledby="aiDeskTitle"
      data-mobile-view={mobileView}
      ref={desk}
    >
      <header className="aiDeskHead5">
        <div>
          <span className="aiKicker5">
            <Sparkles size={14} /> 豆格创作
          </span>
          <h1 id="aiDeskTitle">AI 工作室</h1>
          <p>从一个想法，到可以动手拼的图纸。</p>
        </div>
        <div className="aiHeadTools5">
          <button
            className="line5 aiMobile5"
            aria-expanded={panel === "history"}
            onClick={() =>
              setPanel(panel === "history" ? undefined : "history")
            }
          >
            <Clock3 /> 会话
          </button>
          {canConfigureAI && (
            <button
              className="line5"
              disabled={running}
              onClick={() => setConfigure(true)}
            >
              <Settings2 /> 配置服务
            </button>
          )}
        </div>
      </header>
      <PlatformAI onCreate={onCreate} />
      {storage && (
        <p className="aiNotice5" role="alert">
          {storage}
        </p>
      )}
      <div className="aiSplitTabs5" role="group" aria-label="AI 工作室视图">
        <button
          aria-pressed={mobileView === "chat"}
          aria-controls="aiChatPanel"
          onClick={() => switchView("chat")}
        >
          对话
        </button>
        <button
          aria-label="预览"
          aria-pressed={mobileView === "preview"}
          aria-controls="aiCanvasPanel"
          onClick={openPreview}
        >
          预览{unread && <span aria-hidden="true">新</span>}
        </button>
      </div>
      <div className="aiLayout5">
        <aside className="aiRail5" data-open={panel === "history"}>
          <button
            type="button"
            className="line5 aiClosePanel5"
            onClick={() => setPanel(undefined)}
          >
            收起会话
          </button>
          <nav aria-label="创作会话">
            <div className="aiRailHead5">
              <h2>创作会话</h2>
              <Clock3 size={16} aria-hidden />
            </div>
            <button
              className="line5 aiNew5"
              disabled={running || !ready}
              onClick={() => useProject(blank())}
            >
              <Plus /> 新建会话
            </button>
            <div className="aiSessionList5">
              {!ready && <p>正在读取本机会话…</p>}
              {ready && !projects.length && (
                <p>写下第一个点子，创作记录会保存在当前浏览器。</p>
              )}
              {projects.map((item) => (
                <button
                  key={item.id}
                  disabled={running}
                  aria-current={item.id === project.id ? "true" : undefined}
                  aria-label={item.title}
                  onClick={() => useProject(item)}
                >
                  <b>{item.title}</b>
                  <small>
                    {item.runs.length} 轮 · {formatTime(item.updated)}
                  </small>
                </button>
              ))}
            </div>
          </nav>
          <div className="aiLocal5">
            仅保存在当前浏览器
            <br />
            参考图与密钥不进入会话记录
          </div>
        </aside>
        <section
          className="aiMain5"
          id="aiChatPanel"
          aria-label="创作对话"
          data-job={job}
        >
          <div className="aiTitleBar5">
            <div>
              <h2>{project.title}</h2>
              <small>创作对话 · {project.runs.length} 轮</small>
            </div>
            {!!projects.some((item) => item.id === project.id) && (
              <div className="aiTitleActions5">
                <button
                  aria-label="重命名会话"
                  disabled={running}
                  onClick={() => {
                    if (rename.current) {
                      rename.current.value = project.title;
                      rename.current.closest("dialog")?.showModal();
                      rename.current.select();
                    }
                  }}
                >
                  <Pencil />
                </button>
                <button
                  aria-label="删除会话"
                  disabled={running}
                  onClick={removeCurrent}
                >
                  <Trash2 />
                </button>
              </div>
            )}
          </div>
          <div className="aiResults5">
            <div className="aiJobTabs5" role="group" aria-label="洗图方式">
              <button
                type="button"
                aria-pressed={job === "wash"}
                onClick={() => setJob("wash")}
              >
                洗图（免费）
              </button>
              <button
                type="button"
                aria-pressed={job === "create"}
                onClick={() => setJob("create")}
              >
                从想法生成
              </button>
            </div>
            {job === "wash" && (
              <WashPanel
                image={washImage}
                size={size}
                isPendant={rings}
                busy={running}
                onImage={(data, _name) => setWashImage(data)}
                onAccept={(grid, ms, winningCfg, winningMode) => {
                  const work = createWork(
                    "洗图草稿",
                    winningCfg,
                    grid,
                    "图片转图",
                  );
                  work.mode = winningMode;
                  work.join = rings;
                  work.ms = ms;
                  onCreate(work);
                }}
              />
            )}
            {job === "wash"
              ? null
              : realPending &&
                selected && (
                  <p className="aiPendingBanner5">
                    <AIStatusSpark /> 正在生成新候选，当前稿仍可查看。
                  </p>
                )}
            {job === "wash" ? null : selected ? (
              <>
                {unread && latest && (
                  <div className="aiPendingPill5">
                    <span>
                      <AIStatusSpark /> 新候选已就绪
                    </span>
                    <button
                      type="button"
                      className="line5"
                      onClick={() => select(latest.key)}
                    >
                      查看新候选
                    </button>
                  </div>
                )}
                <div className="aiHistoryHead5">
                  <h3 id="aiCandidateHistory">候选历史</h3>
                  <small>最近一轮在前</small>
                </div>
                <div
                  className="aiRounds5"
                  role="region"
                  aria-labelledby="aiCandidateHistory"
                  tabIndex={0}
                  ref={historyBox}
                >
                  {project.runs
                    .slice()
                    .reverse()
                    .map((run, i) => {
                      const j = project.runs.length - 1 - i;
                      return (
                        <section
                          key={run.id}
                          className="aiRound5"
                          aria-label={"第 " + (j + 1) + " 轮"}
                        >
                          <div>
                            <b>第 {j + 1} 轮</b>
                            <small>{run.prompt}</small>
                          </div>
                          <div className="aiCandidates5">
                            {run.images.map((img, ix) => {
                              const which = run.id + "-" + ix;
                              return (
                                <button
                                  key={which}
                                  type="button"
                                  aria-label={"选择候选 " + (ix + 1)}
                                  aria-pressed={selected?.key === which}
                                  onClick={() => select(which)}
                                >
                                  <img src={img} alt="" />
                                  <span>候选 {ix + 1}</span>
                                </button>
                              );
                            })}
                          </div>
                        </section>
                      );
                    })}
                </div>
              </>
            ) : realPending ? (
              <div className="aiEmpty5 aiRealPending5">
                <AIBusyArt />
                <h3>正在生成原图</h3>
                <p>图片完成后，豆格会在本机生成拼豆预览。</p>
              </div>
            ) : (
              <div className="aiEmpty5">
                <span className="aiOrb5" aria-hidden>
                  <Sparkles size={31} />
                </span>
                <h3>想拼点什么？</h3>
                <p>
                  {canConfigureAI
                    ? "写下想法，也可以加一张参考图。生成后直接对照拼豆图纸。"
                    : "用本机固定示例体验生成候选、转图和像素编辑。"}
                </p>
                <div>
                  {examples.map((e) => (
                    <button
                      key={e}
                      type="button"
                      disabled={running || !ready}
                      onClick={() => change({ prompt: e })}
                    >
                      {e}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          {job === "create" && (
            <form
              className="aiComposer5"
              data-generating={realPending}
              onSubmit={(e) => {
                e.preventDefault();
                void generate();
              }}
            >
              <div className="aiInputHead5">
                <div role="group" aria-label="作品用途">
                  {(["pendant", "pattern"] as const).map((target) => (
                    <button
                      key={target}
                      type="button"
                      disabled={running || !ready}
                      aria-pressed={project.target === target}
                      onClick={() =>
                        change({ target, ...settings(target), zoom: 1 })
                      }
                    >
                      {target === "pendant" ? "小挂件" : "普通图纸"}
                    </button>
                  ))}
                </div>
                {canConfigureAI && (
                  <label>
                    <input
                      type="checkbox"
                      disabled={!service.connected || running}
                      checked={demo}
                      onChange={(e) => {
                        setDemo(e.target.checked);
                        setFailure("");
                        setMessage("");
                      }}
                    />{" "}
                    本机演示
                  </label>
                )}
              </div>
              <textarea
                aria-label="描述你的拼豆构想"
                disabled={running || !ready}
                rows={2}
                maxLength={1300}
                placeholder="描述主体、配色和想保留的细节…"
                value={project.prompt}
                onChange={(e) => change({ prompt: e.target.value })}
              />
              {referenceName && (
                <span className="aiRef5">
                  <img src={referenceImage} alt="" />
                  <span>{referenceName}</span>
                  <button
                    type="button"
                    disabled={running}
                    aria-label="移除参考图"
                    onClick={() => {
                      attachVersion.current++;
                      setReferenceImage("");
                      setReferenceName("");
                      setRemixFrom(undefined);
                    }}
                  >
                    <X />
                  </button>
                </span>
              )}
              <details className="aiMemory5">
                <summary>
                  会话固定要求
                  {project.memory?.length ? `（${project.memory.length}）` : ""}
                </summary>
                <div className="aiMemoryRow5">
                  <input
                    aria-label="会话固定要求"
                    disabled={running || !ready}
                    maxLength={120}
                    placeholder="例如：保留蓝色围巾、不要阴影"
                    value={memoryInput}
                    onChange={(e) => setMemoryInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addMemory();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="line5"
                    disabled={running || !ready || !memoryInput.trim()}
                    onClick={addMemory}
                  >
                    固定
                  </button>
                </div>
                {project.memory && project.memory.length > 0 && (
                  <div className="flow5">
                    {project.memory.map((m) => (
                      <span key={m} className="aiRef5">
                        <span>{m}</span>
                        <button
                          type="button"
                          disabled={running}
                          aria-label={`移除固定要求 ${m}`}
                          onClick={() => removeMemory(m)}
                        >
                          <X />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </details>
              <div className="aiComposerFoot5">
                {canConfigureAI && (
                  <button
                    type="button"
                    className="line5"
                    disabled={
                      running ||
                      !ready ||
                      (!demo && !service.capabilities.referenceImage)
                    }
                    onClick={pickReference}
                  >
                    <ImagePlus /> 添加参考图
                  </button>
                )}
                <small>
                  {demo
                    ? "固定示例 · 不调用模型"
                    : service.name + " · 单次请求可能计费"}
                </small>
                {running ? (
                  <button
                    key="cancel"
                    type="button"
                    className="line5"
                    onClick={(event) => {
                      event.preventDefault();
                      stop();
                    }}
                  >
                    取消请求
                  </button>
                ) : (
                  <button
                    key="generate"
                    type="submit"
                    className="solid5"
                    disabled={!ready || !project.prompt.trim()}
                  >
                    <Sparkles /> 生成候选
                  </button>
                )}
              </div>
              {failure && (
                <p role="alert" className="aiNotice5">
                  {failure}
                </p>
              )}
              {message && (
                <small className="aiMessage5" role="status">
                  {realPending && <AIStatusSpark />}
                  {message}
                </small>
              )}
            </form>
          )}
        </section>
        <section
          className="aiCanvasPanel5"
          id="aiCanvasPanel"
          aria-labelledby="aiCanvasTitle"
        >
          <div className="aiCanvasHead5">
            <div>
              <span className="aiKicker5">作品画布</span>
              <h2 id="aiCanvasTitle">图纸预览</h2>
              <small>
                {selected
                  ? "第 " +
                    (project.runs.findIndex(
                      (run) => run.id === selected.run.id,
                    ) +
                      1) +
                    " 轮 · 候选 " +
                    (selected.run.images.indexOf(selected.src) + 1)
                  : "先在对话里生成候选"}
              </small>
            </div>
            <button
              className="solid5 aiOpen5"
              disabled={!valid || running || !valid.grid.some((n) => n >= 0)}
              onClick={enterEditor}
            >
              <Layers /> 进入像素编辑 <ArrowRight />
            </button>
          </div>
          {selected ? (
            <figure className="aiViewer5" aria-label="当前候选预览">
              <div className="aiPreviewBar5">
                <div
                  className="aiViewToggle5"
                  role="group"
                  aria-label="切换预览"
                >
                  <button
                    aria-pressed={view === "chart"}
                    onClick={() => {
                      setRevealing(undefined);
                      setView("chart");
                    }}
                  >
                    拼豆预览
                  </button>
                  <button
                    aria-pressed={view === "image"}
                    onClick={() => {
                      setRevealing(undefined);
                      setView("image");
                    }}
                  >
                    AI 原图
                  </button>
                </div>
                <div className="flow5">
                  {canConfigureAI && (
                    <button
                      type="button"
                      className="line5 aiExpand5"
                      disabled={
                        running ||
                        (!demo && !service.capabilities.referenceImage)
                      }
                      onClick={remixSelected}
                    >
                      以此稿继续改绘
                    </button>
                  )}
                  <button
                    type="button"
                    className="line5 aiExpand5"
                    ref={expandButton}
                    onClick={() => setExpanded(true)}
                  >
                    <Maximize2 /> 放大预览
                  </button>
                </div>
              </div>
              <div
                className="aiViewport5"
                data-reveal={revealing === selected.key}
                onAnimationEnd={() => setRevealing(undefined)}
              >
                {view === "image" ? (
                  <img
                    key={selected.key}
                    className="aiCandidateReveal5"
                    src={selected.src}
                    alt="AI 原图"
                  />
                ) : valid ? (
                  <div
                    key={selected.key}
                    className="aiCandidateReveal5"
                    role="img"
                    aria-label="拼豆图纸预览"
                  >
                    <Preview g={valid.grid} w={size} />
                  </div>
                ) : (
                  <div className="aiWorking5">
                    {!previewError && <AIBusyArt />}
                    <p role="status">{previewError || "正在本机转图…"}</p>
                  </div>
                )}
              </div>
              <figcaption>
                {selected.run.demo ? "本机演示 · 固定示例" : "AI 生成"} · {size}{" "}
                × {size} 格{valid ? " · " + beadStats.length + " 色" : ""}
              </figcaption>
            </figure>
          ) : (
            <div className="aiCanvasEmpty5">
              <Layers aria-hidden="true" />
              <p>候选图将在这里变成拼豆图纸。</p>
            </div>
          )}
          <aside className="aiInspector5" aria-label="图纸参数">
            <div className="aiRailHead5">
              <h2>图纸参数</h2>
              <ScanLine size={17} aria-hidden />
            </div>
            <p>调整只在本机重新转图，不会再次调用 AI。</p>
            <NumberBox
              label="图纸格数"
              value={size}
              min={16}
              max={rings ? 36 : 128}
              on={(n) => change({ size: n })}
            />
            <NumberBox
              label="颜色上限"
              value={maxColors}
              min={2}
              max={36}
              on={(n) => change({ colors: n })}
            />
            <div className="aiCrop5" role="group" aria-label="图纸取景">
              <small>取景</small>
              <button
                aria-pressed={zoom === 1}
                onClick={() => change({ zoom: 1 })}
              >
                完整
              </button>
              <button
                aria-pressed={zoom !== 1}
                onClick={() => change({ zoom: 1.24 })}
              >
                靠近
              </button>
            </div>
            <label>
              <input
                type="checkbox"
                checked={snap}
                onChange={(e) => change({ snap: e.target.checked })}
              />{" "}
              像素网格对齐
            </label>
            <div className="aiFacts5">
              <b>
                <Shapes size={16} /> 制作概览
              </b>
              <span>
                {valid
                  ? beadStats.length +
                    " 色 · " +
                    valid.grid.filter((n) => n >= 0).length +
                    " 颗豆"
                  : "选中候选后计算"}
              </span>
              {risks && (
                <small>
                  {risks.parts.length} 块 · {risks.weak.length}{" "}
                  处细连接，制作前请核对实物。
                </small>
              )}
            </div>
            <small>进入编辑时才新建作品，会话中的候选仍保留。</small>
          </aside>
        </section>
      </div>
      {expanded && selected && (
        <Popup
          title="放大预览"
          close={() => {
            setExpanded(false);
            requestAnimationFrame(() =>
              expandButton.current?.focus({ preventScroll: true }),
            );
          }}
          wide
        >
          <div className="aiEnlarged5">
            <div
              className="aiViewToggle5"
              role="group"
              aria-label="放大预览模式"
            >
              <button
                aria-pressed={view === "chart"}
                onClick={() => setView("chart")}
              >
                拼豆预览
              </button>
              <button
                aria-pressed={view === "image"}
                onClick={() => setView("image")}
              >
                AI 原图
              </button>
            </div>
            <div className="aiViewport5 aiZoomCanvas5">
              {view === "image" ? (
                <img src={selected.src} alt="放大的 AI 原图" />
              ) : valid ? (
                <div role="img" aria-label="放大的拼豆图纸">
                  <Preview g={valid.grid} w={size} grid />
                </div>
              ) : (
                <p role="status">{previewError || "正在本机转图…"}</p>
              )}
            </div>
            <small>
              {size} × {size} 格{valid ? " · " + beadStats.length + " 色" : ""}
            </small>
          </div>
        </Popup>
      )}
      <dialog className="sheet5" aria-label="重命名会话">
        <form
          method="dialog"
          onSubmit={(e) => {
            const name = rename.current?.value.trim();
            if (
              (e.nativeEvent as SubmitEvent).submitter?.getAttribute(
                "value",
              ) === "save" &&
              name
            )
              change({ title: name });
          }}
        >
          <h2>重命名会话</h2>
          <input aria-label="会话名称" ref={rename} maxLength={36} />
          <div className="flow5">
            <button value="cancel">取消</button>
            <button value="save" className="solid5">
              保存名称
            </button>
          </div>
        </form>
      </dialog>
      {canConfigureAI && configure && (
        <AI settings settingsOnly close={closeSettings} apply={() => {}} />
      )}
    </section>
  );
}

let lastWrite: Promise<void> = Promise.resolve();
