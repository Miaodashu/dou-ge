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
import { Runner, reference, type Config } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import { structure } from "../algorithm/structure";
import { washSummary } from "../algorithm/wash";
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
import {
  config,
  createWork,
  imageFile,
  layer,
  stockedPaletteIds,
  uid,
  type DB,
  type Work,
} from "./model";
import {
  RestylePanel,
  SpellPopup,
  type RestyleCachedAi,
  type RestyleOutcome,
} from "./RestylePanel";
import { WashPanel, type WashResult } from "./WashPanel";
import { restyleCard, type RestyleCardId } from "./prompt-registry";
import {
  WashCancelledError,
  applyWashCandidate,
  normalizeModelImage,
  prepareRestyleDataUrl,
  restylePipelineKey,
  runWashPipeline,
} from "./wash-runner";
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
export function AIStudio({
  onCreate,
  db,
}: {
  onCreate: (work: Work) => void;
  db?: DB;
}) {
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
  // Which job the left column is doing. Blank sessions start on the free local
  // wash (the product's primary entry); restored sessions with candidates fall
  // back to the original idea generator so old history opens where it left off.
  const [job, setJob] = useState<"wash" | "restyle" | "create">("wash");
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
  const [washName, setWashName] = useState("");
  const [washResult, setWashResult] = useState<WashResult | null>(null);
  const washResultRef = useRef<WashResult | null>(null);
  washResultRef.current = washResult;
  const [washView, setWashView] = useState<"after" | "before" | "source">(
    "after",
  );
  const [stockedOnly, setStockedOnly] = useState(false);
  const washExpandButton = useRef<HTMLButtonElement>(null);
  const [restyleTarget, setRestyleTarget] = useState<Target>("pendant");
  const restyleTargetRef = useRef<Target>("pendant");
  const [restyleSize, setRestyleSize] = useState(24);
  const [restyleColors, setRestyleColors] = useState(10);
  const [restyleImage, setRestyleImage] = useState("");
  const [restyleName, setRestyleName] = useState("");
  const [restyleCardId, setRestyleCardId] =
    useState<RestyleCardId>("pet-chibi");
  const [restyleNote, setRestyleNote] = useState("");
  const [restyleBusy, setRestyleBusy] = useState(false);
  const [restyleOutcome, setRestyleOutcome] =
    useState<RestyleOutcome | null>(null);
  const restyleOutcomeRef = useRef<RestyleOutcome | null>(null);
  const [restyleCachedAi, setRestyleCachedAi] =
    useState<RestyleCachedAi | null>(null);
  const [enteringEditor, setEnteringEditor] = useState(false);
  const enteringRef = useRef(false);
  const [washBusy, setWashBusy] = useState(false);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [restyleView, setRestyleView] = useState<"after" | "before" | "ai">(
    "after",
  );
  const [restylePlan, setRestylePlan] = useState<number | null>(null);
  const [restyleLoading, setRestyleLoading] = useState(false);
  const [restyleError, setRestyleError] = useState("");
  const [enterError, setEnterError] = useState("");
  const [spellOpen, setSpellOpen] = useState(false);
  const restyleRun = useRef(0);
  const restyleKeyRef = useRef("");
  const restyleExpandButton = useRef<HTMLButtonElement>(null);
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
  const stocked = useMemo(
    () => (db ? stockedPaletteIds(db.stock) : []),
    [db],
  );
  const allowed = useMemo(
    () => (stockedOnly && stocked.length >= 2 ? stocked : undefined),
    [stockedOnly, stocked],
  );
  const allowedKey = allowed?.join(",") ?? "";
  const allowedKeyRef = useRef("");
  allowedKeyRef.current = allowedKey;
  const cfg = useMemo(() => {
    const c = config(size);
    return {
      ...c,
      max: maxColors,
      mini: rings,
      snap,
      frame: { ...c.frame, zoom },
      ...(allowed ? { allowed } : {}),
    };
  }, [size, maxColors, rings, zoom, snap, allowed]);

  function update(p: AISnapshot) {
    current.current = p;
    setProject(p);
  }
  function updateRestyleOutcome(next: RestyleOutcome | null) {
    restyleOutcomeRef.current = next;
    setRestyleOutcome(next);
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
    setWashImage("");
    setWashName("");
    setWashResult(null);
    setWashView("after");
    setRemixFrom(undefined);
    setMemoryInput("");
    setMessage("");
    setFailure("");
    setPanel(undefined);
    setMobileView("chat");
    restyleRun.current++;
    restyleTargetRef.current = "pendant";
    setRestyleTarget("pendant");
    setRestyleSize(24);
    setRestyleColors(10);
    setRestyleImage("");
    setRestyleName("");
    setRestyleCardId("pet-chibi");
    setRestyleNote("");
    setRestyleBusy(false);
    setWashBusy(false);
    setHandoffBusy(false);
    updateRestyleOutcome(null);
    setRestyleCachedAi(null);
    setRestyleView("after");
    setRestylePlan(null);
    setRestyleLoading(false);
    setRestyleError("");
    setEnterError("");
    setJob(p.runs.length || p.prompt.trim() ? "create" : "wash");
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
      snap +
      "-" +
      allowedKey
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

  const restyleActive = job === "restyle";
  const restyleRings = restyleTarget === "pendant";
  const restyleKey = restylePipelineKey(
    restyleSize,
    restyleColors,
    restyleRings,
  );
  restyleKeyRef.current = restyleKey;
  useEffect(() => {
    setEnterError("");
    if (
      job !== "restyle" ||
      !restyleImage ||
      !restyleOutcome ||
      (restyleOutcome.key === restyleKey &&
        (restyleOutcome.allowedKey ?? "") === allowedKey)
    ) {
      setRestyleLoading(false);
      if (
        restyleOutcome?.key === restyleKey &&
        (restyleOutcome.allowedKey ?? "") === allowedKey
      )
        setRestyleError("");
      return;
    }
    let cancelled = false;
    const runId = ++restyleRun.current;
    const ctrl = new AbortController();
    const startOutcome = restyleOutcome;
    setRestyleLoading(true);
    setRestyleError("");
    const timer = window.setTimeout(() => {
      const live = () =>
        !cancelled && runId === restyleRun.current && !ctrl.signal.aborted;
      runWashPipeline({
        beforeSource: restyleImage,
        afterSource: restyleOutcome.aiImage,
        size: restyleSize,
        maxColors: restyleColors,
        allowed,
        isPendant: restyleRings,
        signal: ctrl.signal,
        isCancelled: () => !live(),
      })
        .then((result) => {
          if (!live()) return;
          const prev = restyleOutcomeRef.current;
          // P2-01: only merge into the exact outcome this recompute started
          // from. A newer outcome landing mid-flight must never be overwritten
          // by an older, slower reading.
          if (prev !== startOutcome) {
            setRestyleLoading(false);
            return;
          }
          if (prev)
            updateRestyleOutcome({
              ...prev,
              result,
              key: restyleKey,
              allowedKey,
            });
          setRestylePlan(null);
          setRestyleView("after");
          setRestyleLoading(false);
        })
        .catch((e) => {
          if (!live()) return;
          if (!(e instanceof WashCancelledError))
            setRestyleError(
              e instanceof Error ? e.message : "本机重算失败，请重试",
            );
          setRestyleLoading(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      ctrl.abort();
      setRestyleLoading(false);
    };
  }, [
    job,
    restyleImage,
    restyleOutcome,
    restyleKey,
    restyleSize,
    restyleColors,
    restyleRings,
    allowed,
    allowedKey,
  ]);

  function setRestylePhoto(data: string, photoName: string) {
    restyleRun.current++;
    setHandoffBusy(false);
    setRestyleImage(data);
    setRestyleName(photoName);
    updateRestyleOutcome(null);
    setRestyleCachedAi(null);
    setRestylePlan(null);
    setRestyleView("after");
    setRestyleLoading(false);
    setRestyleError("");
    setEnterError("");
  }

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
    const live = currentAIService();
    if (!demo && !live.connected) {
      setFailure("请先连接服务，或切换到本机演示。");
      return;
    }
    if (!demo && referenceImage && !live.capabilities.referenceImage) {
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
          live.name +
          "，可能计费。确认生成？",
      )
    )
      return;
    const pinnedEpoch = live.epoch;
    setFailure("");
    setMessage(demo ? "正在准备本机演示…" : "正在生成原图…");
    setRunning(true);
    const ctrl = new AbortController();
    task.current = ctrl;
    try {
      const useTransparent =
        rings && !demo && live.capabilities.transparentBg;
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
            await normalizeModelImage(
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
                  pinnedEpoch,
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

  const restyleCandidates = restyleOutcome?.result.candidates ?? [];
  const restyleWinnerIndex = restyleOutcome
    ? Math.max(
        0,
        restyleCandidates.findIndex(
          (candidate) => candidate.grid === restyleOutcome.result.after,
        ),
      )
    : 0;
  const restyleSelectedIndex = restylePlan ?? restyleWinnerIndex;
  const restyleSelectedIndexRef = useRef(restyleSelectedIndex);
  restyleSelectedIndexRef.current = restyleSelectedIndex;
  const restyleCandidate =
    restyleCandidates[restyleSelectedIndex] ?? restyleCandidates[0];
  const restyleGridW = restyleCandidate?.cfg.w ?? restyleSize;
  const restyleDisplayGrid =
    restyleView === "before"
      ? restyleOutcome?.result.before
      : restyleView === "after"
        ? restyleCandidate?.grid
        : undefined;
  const restyleDisplayColours = restyleDisplayGrid
    ? stats(restyleDisplayGrid).length
    : 0;
  const restyleDisplayBeads = restyleDisplayGrid
    ? restyleDisplayGrid.filter((n) => n >= 0).length
    : 0;
  const restyleSummary =
    restyleOutcome && restyleCandidate
      ? washSummary(restyleOutcome.result.beforeScore, restyleCandidate.score)
      : "";
  const restyleFresh =
    !!restyleOutcome &&
    restyleOutcome.key === restyleKey &&
    (restyleOutcome.allowedKey ?? "") === allowedKey &&
    !restyleLoading &&
    !restyleError;
  const washActive = job === "wash";
  const washSelectedIndex = washResult
    ? Math.max(
        0,
        washResult.candidates.findIndex(
          (candidate) => candidate.grid === washResult.after,
        ),
      )
    : 0;
  const washDisplayGrid =
    washResult && washView === "before"
      ? washResult.before
      : washResult && washView === "after"
        ? washResult.after
        : undefined;
  const washDisplayColours = washDisplayGrid
    ? stats(washDisplayGrid).length
    : 0;
  const washDisplayBeads = washDisplayGrid
    ? washDisplayGrid.filter((n) => n >= 0).length
    : 0;
  const anyBusy =
    running ||
    restyleBusy ||
    restyleLoading ||
    washBusy ||
    handoffBusy ||
    enteringEditor;
  const canEnterRestyle =
    restyleFresh &&
    !!restyleCandidate &&
    restyleCandidate.grid.some((n) => n >= 0) &&
    !enteringEditor &&
    !anyBusy;
  const canEnterWash =
    !!washResult &&
    washResult.after.some((n) => n >= 0) &&
    !enteringEditor &&
    !anyBusy;
  const activeSessionId = project.id;

  function chooseRestylePlan(index: number) {
    if (enteringEditor || restyleLoading || restyleBusy) return;
    const candidate = restyleCandidates[index];
    if (!candidate) return;
    setEnterError("");
    setRestylePlan(index);
    setRestyleView("after");
  }
  async function enterRestyleEditor() {
    if (anyBusy) return;
    if (
      !restyleFresh ||
      !restyleOutcome ||
      !restyleCandidate ||
      enteringRef.current
    )
      return;
    const grid = restyleCandidate.grid;
    if (!grid.some((n) => n >= 0)) return;
    const startSessionId = current.current.id;
    const startOutcome = restyleOutcome;
    const startPlanIndex = restyleSelectedIndexRef.current;
    const startKey = restyleKey;
    const startAllowedKey = allowedKey;
    enteringRef.current = true;
    setEnteringEditor(true);
    setEnterError("");
    try {
      let alignedRef: string;
      try {
        alignedRef = await reference(
          restyleOutcome.aiImage,
          restyleCandidate.cfg,
        );
      } catch {
        if (
          mounted.current &&
          current.current.id === startSessionId &&
          restyleOutcomeRef.current === startOutcome &&
          restyleKeyRef.current === startKey &&
          allowedKeyRef.current === startAllowedKey
        )
          setEnterError("生成对齐垫图失败，请重试");
        return;
      }
      if (
        !mounted.current ||
        current.current.id !== startSessionId ||
        restyleOutcomeRef.current !== startOutcome ||
        restyleSelectedIndexRef.current !== startPlanIndex ||
        restyleKeyRef.current !== startKey ||
        allowedKeyRef.current !== startAllowedKey
      )
        return;
      const work = createWork(
        "萌化重构草稿",
        restyleCandidate.cfg,
        grid,
        "AI 创作",
      );
      work.mode = restyleCandidate.plan.mode;
      work.join = restyleRings;
      work.ms = restyleOutcome.result.elapsed;
      work.ref = alignedRef;
      work.layer = { ...layer(), visible: false };
      onCreate(work);
    } finally {
      enteringRef.current = false;
      if (mounted.current) setEnteringEditor(false);
    }
  }
  async function enterWashEditor(
    grid: number[],
    ms: number,
    winningCfg: Config,
    winningMode: number,
  ) {
    if (enteringRef.current || anyBusy) return;
    if (!grid.some((n) => n >= 0)) return;
    const startSessionId = current.current.id;
    const source = washImage;
    const startWashResult = washResultRef.current;
    enteringRef.current = true;
    setEnteringEditor(true);
    setEnterError("");
    try {
      let alignedRef = "";
      if (source) {
        try {
          alignedRef = await reference(source, winningCfg);
        } catch {
          if (
            mounted.current &&
            current.current.id === startSessionId &&
            washResultRef.current === startWashResult
          )
            setEnterError("生成对齐垫图失败，请重试");
          return;
        }
      }
      if (
        !mounted.current ||
        current.current.id !== startSessionId ||
        washResultRef.current !== startWashResult
      )
        return;
      const work = createWork("洗图草稿", winningCfg, grid, "图片转图");
      work.mode = winningMode;
      work.join = rings;
      work.ms = ms;
      if (alignedRef) {
        work.ref = alignedRef;
        work.layer = { ...layer(), visible: false };
      }
      onCreate(work);
    } finally {
      enteringRef.current = false;
      if (mounted.current) setEnteringEditor(false);
    }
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
              disabled={anyBusy}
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
              disabled={anyBusy || !ready}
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
                  disabled={anyBusy}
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
                  disabled={anyBusy}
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
                  disabled={anyBusy}
                  onClick={removeCurrent}
                >
                  <Trash2 />
                </button>
              </div>
            )}
          </div>
          <div className="aiResults5">
            <div className="aiJobBar5">
              <div className="aiJobTabs5" role="group" aria-label="洗图方式">
                <button
                  type="button"
                  disabled={anyBusy}
                  aria-pressed={job === "wash"}
                  onClick={() => setJob("wash")}
                >
                  洗图（免费）
                </button>
                <button
                  type="button"
                  disabled={anyBusy}
                  aria-pressed={job === "restyle"}
                  onClick={() => setJob("restyle")}
                >
                  照片萌化重构
                </button>
                <button
                  type="button"
                  disabled={anyBusy}
                  aria-pressed={job === "create"}
                  onClick={() => setJob("create")}
                >
                  从想法生成
                </button>
              </div>
              <button
                type="button"
                className="aiSpellTrigger5"
                disabled={anyBusy}
                onClick={() => setSpellOpen(true)}
              >
                <Sparkles /> 咒语锦囊
              </button>
            </div>
            {job === "wash" && (
              <WashPanel
                key={activeSessionId}
                image={washImage}
                name={washName}
                size={size}
                maxColors={maxColors}
                allowed={allowed}
                isPendant={rings}
                ready={ready}
                busy={running || enteringEditor || handoffBusy}
                result={washResult}
                onResult={(next) => {
                  if (current.current.id !== activeSessionId) return;
                  washResultRef.current = next;
                  setWashResult(next);
                  if (!next) setWashView("after");
                }}
                onTarget={(target) => {
                  if (current.current.id !== activeSessionId) return;
                  change({ target, ...settings(target), zoom: 1 });
                  washResultRef.current = null;
                  setWashResult(null);
                  setWashView("after");
                }}
                onImage={(data, photoName) => {
                  if (current.current.id !== activeSessionId) return;
                  setWashImage(data);
                  setWashName(photoName);
                }}
                onOpenSpell={() => setSpellOpen(true)}
                onBusyChange={setWashBusy}
                onSwitchRestyle={(data, photoName) => {
                  if (current.current.id !== activeSessionId) return;
                  setJob("restyle");
                  const token = ++restyleRun.current;
                  setHandoffBusy(true);
                  setRestyleImage("");
                  setRestyleName("");
                  updateRestyleOutcome(null);
                  setRestyleCachedAi(null);
                  setRestylePlan(null);
                  setRestyleView("after");
                  setRestyleLoading(false);
                  setRestyleError("");
                  setEnterError("");
                  void prepareRestyleDataUrl(data)
                    .then((cleanData) => {
                      if (token !== restyleRun.current) return;
                      setRestyleImage(cleanData);
                      setRestyleName(photoName);
                    })
                    .catch((e) => {
                      if (token !== restyleRun.current) return;
                      setRestyleError(
                        e instanceof Error ? e.message : "读取照片失败",
                      );
                    })
                    .finally(() => {
                      if (token === restyleRun.current) setHandoffBusy(false);
                    });
                }}
                onAccept={(grid, ms, winningCfg, winningMode) => {
                  void enterWashEditor(grid, ms, winningCfg, winningMode);
                }}
              />
            )}
            {job === "restyle" && (
              <RestylePanel
                key={activeSessionId}
                image={restyleImage}
                name={restyleName}
                cardId={restyleCardId}
                note={restyleNote}
                size={restyleSize}
                isPendant={restyleRings}
                maxColors={restyleColors}
                allowed={allowed}
                demo={demo}
                service={service}
                ready={ready}
                busy={running || enteringEditor || handoffBusy || restyleLoading}
                cachedAi={restyleCachedAi}
                onCachedAi={setRestyleCachedAi}
                onImage={(data, photoName) => {
                  if (current.current.id !== activeSessionId) return;
                  setRestylePhoto(data, photoName);
                }}
                onClearImage={() => {
                  if (current.current.id !== activeSessionId) return;
                  setRestylePhoto("", "");
                }}
                onCardId={setRestyleCardId}
                onNote={setRestyleNote}
                onOpenSpell={() => setSpellOpen(true)}
                onBusyChange={setRestyleBusy}
                onTarget={(target) => {
                  if (restyleTargetRef.current === target) return;
                  restyleTargetRef.current = target;
                  setRestyleTarget(target);
                  setRestyleSize(target === "pendant" ? 24 : 64);
                }}
                onDemo={(value) => {
                  setDemo(value);
                  setRestyleError("");
                }}
                onColors={(value) => setRestyleColors(value)}
                onStart={() => {
                  restyleRun.current++;
                  setRestyleLoading(false);
                  setRestyleError("");
                  setEnterError("");
                }}
                onResult={(outcome) => {
                  restyleRun.current++;
                  setRestyleLoading(false);
                  updateRestyleOutcome({ ...outcome, allowedKey });
                  const index = outcome.result.candidates.findIndex(
                    (candidate) => candidate.grid === outcome.result.after,
                  );
                  setRestylePlan(index >= 0 ? index : null);
                  setRestyleView("after");
                  setRestyleError("");
                  setEnterError("");
                }}
              />
            )}
            {job !== "create"
              ? null
              : realPending &&
                selected && (
                  <p className="aiPendingBanner5">
                    <AIStatusSpark /> 正在生成新候选，当前稿仍可查看。
                  </p>
                )}
            {job !== "create" ? null : selected ? (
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
                {restyleActive
                  ? restyleOutcome
                    ? "照片萌化重构 · " +
                      restyleCandidates.length +
                      " 组本机方案"
                    : "上传照片并完成萌化重构"
                  : washActive
                    ? washResult
                      ? "本机洗图 · " +
                        washResult.candidates.length +
                        " 组本机方案"
                      : "上传图片并开始洗图"
                    : selected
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
              disabled={
                restyleActive
                  ? !canEnterRestyle
                  : washActive
                    ? !canEnterWash
                    : !valid || running || !valid.grid.some((n) => n >= 0)
              }
              onClick={() => {
                if (restyleActive) void enterRestyleEditor();
                else if (washActive) {
                  if (washResult)
                    void enterWashEditor(
                      washResult.after,
                      washResult.elapsed,
                      washResult.afterCfg,
                      washResult.afterMode,
                    );
                } else enterEditor();
              }}
            >
              <Layers /> 进入像素编辑 <ArrowRight />
            </button>
          </div>
          {restyleActive ? (
            restyleOutcome && restyleCandidate ? (
              <figure
                className="aiViewer5 restyleViewer5"
                aria-label="萌化重构预览"
              >
                <div className="aiPreviewBar5">
                  <div
                    className="aiViewToggle5"
                    role="group"
                    aria-label="萌化前后对比"
                  >
                    <button
                      type="button"
                      aria-pressed={restyleView === "after"}
                      onClick={() => setRestyleView("after")}
                    >
                      重构后豆稿
                    </button>
                    <button
                      type="button"
                      aria-pressed={restyleView === "before"}
                      onClick={() => setRestyleView("before")}
                    >
                      普通直转
                    </button>
                    <button
                      type="button"
                      aria-pressed={restyleView === "ai"}
                      onClick={() => setRestyleView("ai")}
                    >
                      AI 重构原图
                    </button>
                  </div>
                  <div className="flow5">
                    <button
                      type="button"
                      className="line5 aiExpand5"
                      ref={restyleExpandButton}
                      onClick={() => setExpanded(true)}
                    >
                      <Maximize2 /> 放大预览
                    </button>
                  </div>
                </div>
                <div className="aiViewport5">
                  {restyleView === "ai" ? (
                    <img
                      key="restyle-ai"
                      src={restyleOutcome.aiImage}
                      alt="AI 重构原图"
                    />
                  ) : restyleDisplayGrid ? (
                    <div
                      key={"restyle-" + restyleView}
                      role="img"
                      aria-label={
                        restyleView === "before" ? "普通直转" : "重构后豆稿"
                      }
                    >
                      <Preview g={restyleDisplayGrid} w={restyleGridW} />
                    </div>
                  ) : (
                    <div className="aiWorking5">
                      <p role="status">正在本机转图…</p>
                    </div>
                  )}
                </div>
                <figcaption>
                  {restyleView === "ai"
                    ? "AI 重构原图 · 未落格"
                    : restyleCard(restyleOutcome.cardId).title +
                      " · " +
                      (restyleView === "before"
                        ? "普通直转"
                        : restyleCandidate.plan.label) +
                      " · " +
                      restyleGridW +
                      " × " +
                      restyleGridW +
                      " 格 · " +
                      restyleDisplayColours +
                      " 色 · " +
                      restyleDisplayBeads +
                      " 颗豆"}
                </figcaption>
                <div
                  className="restyleScore5"
                  role="region"
                  aria-label="可拼性体检"
                >
                  <b>CraftScore 可拼性体检</b>
                  <span className="restyleTotals5">
                    普通直转 {restyleOutcome.result.beforeScore.total} → 重构后{" "}
                    {restyleCandidate.score.total}
                  </span>
                  <p>{restyleSummary}</p>
                  <div className="restyleFacts5">
                    <span>
                      有效豆数{" "}
                      {restyleCandidate.grid.filter((n) => n >= 0).length}
                    </span>
                    <span>
                      色号 {stats(restyleCandidate.grid).length} 种
                    </span>
                    <span>连通块 {restyleCandidate.score.partsCount} 块</span>
                    <span>细连接 {restyleCandidate.score.weakBridges} 处</span>
                    <span>杂豆 {restyleCandidate.score.confettiCount} 颗</span>
                    <span>
                      {restyleOutcome.result.trimmed
                        ? "已自动满框"
                        : "未触发自动满框"}
                    </span>
                  </div>
                </div>
                <div
                  className="washPlans5 restylePlans5"
                  role="group"
                  aria-label="萌化落格方案"
                >
                  {restyleCandidates.map((candidate, i) => (
                    <button
                      key={candidate.plan.id}
                      type="button"
                      disabled={enteringEditor || restyleLoading || restyleBusy}
                      aria-pressed={
                        restyleSelectedIndex === i
                      }
                      onClick={() => chooseRestylePlan(i)}
                      title={candidate.plan.note}
                    >
                      <Preview g={candidate.grid} w={candidate.cfg.w} />
                      <span>
                        {candidate.plan.label} · {candidate.score.total}
                      </span>
                    </button>
                  ))}
                </div>
                {restyleLoading && (
                  <p role="status" className="aiMessage5">
                    正在按新参数本机重算，不会再次调用 AI。
                  </p>
                )}
                {restyleError && (
                  <p role="alert" className="aiNotice5">
                    {restyleError}
                  </p>
                )}
                {enterError && (
                  <p role="alert" className="aiNotice5">
                    {enterError}
                  </p>
                )}
              </figure>
            ) : (
              <div className="aiCanvasEmpty5">
                {restyleLoading ? (
                  <>
                    <AIBusyArt />
                    <p role="status">正在本机裁边并择优落格…</p>
                  </>
                ) : (
                  <>
                    <Layers aria-hidden="true" />
                    <p>
                      {restyleError ||
                        "上传照片并完成萌化重构后，这里会显示前后对比与可拼性体检。"}
                    </p>
                  </>
                )}
              </div>
            )
          ) : washActive ? (
            washResult ? (
              <figure className="aiViewer5 washViewer5" aria-label="洗图预览">
                <div className="aiPreviewBar5">
                  <div
                    className="aiViewToggle5"
                    role="group"
                    aria-label="洗图大屏对比"
                  >
                    <button
                      type="button"
                      aria-pressed={washView === "after"}
                      onClick={() => setWashView("after")}
                    >
                      洗图后图纸
                    </button>
                    <button
                      type="button"
                      aria-pressed={washView === "before"}
                      onClick={() => setWashView("before")}
                    >
                      洗图前图纸
                    </button>
                    <button
                      type="button"
                      aria-pressed={washView === "source"}
                      onClick={() => setWashView("source")}
                    >
                      待洗原图
                    </button>
                  </div>
                  <div className="flow5">
                    <button
                      type="button"
                      className="line5 aiExpand5"
                      ref={washExpandButton}
                      onClick={() => setExpanded(true)}
                    >
                      <Maximize2 /> 放大预览
                    </button>
                  </div>
                </div>
                <div className="aiViewport5">
                  {washView === "source" ? (
                    washImage ? (
                      <img key="wash-source" src={washImage} alt="待洗原图" />
                    ) : (
                      <div className="aiWorking5">
                        <p role="status">尚未选择待洗原图</p>
                      </div>
                    )
                  ) : washDisplayGrid ? (
                    <div
                      key={"wash-" + washView}
                      role="img"
                      aria-label={
                        washView === "before"
                          ? "洗图前豆稿预览"
                          : "洗图后豆稿预览"
                      }
                    >
                      <Preview g={washDisplayGrid} w={washResult.afterCfg.w} />
                    </div>
                  ) : (
                    <div className="aiWorking5">
                      <p role="status">正在本机洗图…</p>
                    </div>
                  )}
                </div>
                <figcaption>
                  {washView === "source"
                    ? "待洗原图 · 未落格"
                    : (washView === "before" ? "普通直转" : washResult.planLabel) +
                      " · " +
                      washResult.afterCfg.w +
                      " × " +
                      washResult.afterCfg.h +
                      " 格 · " +
                      washDisplayColours +
                      " 色 · " +
                      washDisplayBeads +
                      " 颗豆"}
                </figcaption>
                <div
                  className="restyleScore5"
                  role="region"
                  aria-label="洗图可拼性体检"
                >
                  <b>CraftScore 可拼性体检</b>
                  <span className="restyleTotals5">
                    普通直转 {washResult.beforeScore.total} → 洗图后{" "}
                    {washResult.afterScore.total}
                  </span>
                  <p>{washResult.summary}</p>
                  <div className="restyleFacts5">
                    <span>
                      有效豆数{" "}
                      {washResult.after.filter((n) => n >= 0).length}
                    </span>
                    <span>
                      色号 {stats(washResult.after).length} 种
                    </span>
                    <span>连通块 {washResult.afterScore.partsCount} 块</span>
                    <span>细连接 {washResult.afterScore.weakBridges} 处</span>
                    <span>杂豆 {washResult.afterScore.confettiCount} 颗</span>
                    <span>
                      {washResult.trimmed ? "已自动满框" : "未触发自动满框"}
                    </span>
                  </div>
                </div>
                <div
                  className="washPlans5 restylePlans5"
                  role="group"
                  aria-label="洗图大屏方案"
                >
                  {washResult.candidates.map((candidate, i) => (
                    <button
                      key={candidate.plan.id}
                      type="button"
                      disabled={enteringEditor}
                      aria-pressed={washSelectedIndex === i}
                      onClick={() => {
                        setWashResult(applyWashCandidate(washResult, i));
                        setWashView("after");
                      }}
                      title={candidate.plan.note}
                    >
                      <Preview g={candidate.grid} w={candidate.cfg.w} />
                      <span>
                        {candidate.plan.label} · {candidate.score.total}
                      </span>
                    </button>
                  ))}
                </div>
                {enterError && (
                  <p role="alert" className="aiNotice5">
                    {enterError}
                  </p>
                )}
              </figure>
            ) : (
              <div className="aiCanvasEmpty5">
                <Layers aria-hidden="true" />
                <p>
                  {washImage
                    ? "在左栏点击「开始洗图」，这里会显示大屏预览与可拼性体检。"
                    : "上传一张图片并开始免费洗图，这里会显示大屏预览与可拼性体检。"}
                </p>
              </div>
            )
          ) : selected ? (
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
              value={restyleActive ? restyleSize : size}
              min={16}
              max={(restyleActive ? restyleRings : rings) ? 36 : 128}
              disabled={enteringEditor}
              on={(n) => {
                if (enteringEditor) return;
                if (restyleActive) setRestyleSize(n);
                else change({ size: n });
              }}
            />
            <NumberBox
              label="颜色上限"
              value={restyleActive ? restyleColors : maxColors}
              min={2}
              max={36}
              disabled={enteringEditor}
              on={(n) => {
                if (enteringEditor) return;
                if (restyleActive) setRestyleColors(n);
                else change({ colors: n });
              }}
            />
            {stocked.length >= 2 && (
              <label>
                <input
                  type="checkbox"
                  checked={stockedOnly}
                  disabled={enteringEditor}
                  onChange={(e) => setStockedOnly(e.target.checked)}
                />{" "}
                仅用豆仓有货色号（已盘点 {stocked.length} 色）
              </label>
            )}
            {job === "create" && (
              <>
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
              </>
            )}
            <div className="aiFacts5">
              <b>
                <Shapes size={16} /> 制作概览
              </b>
              {restyleActive ? (
                <>
                  <span>
                    {restyleCandidate
                      ? stats(restyleCandidate.grid).length +
                        " 色 · " +
                        restyleCandidate.grid.filter((n) => n >= 0).length +
                        " 颗豆"
                      : "完成重构后计算"}
                  </span>
                  {restyleCandidate && (
                    <small>
                      {restyleCandidate.score.partsCount} 块 ·{" "}
                      {restyleCandidate.score.weakBridges}{" "}
                      处细连接，制作前请核对实物。
                    </small>
                  )}
                </>
              ) : washActive ? (
                <>
                  <span>
                    {washResult
                      ? stats(washResult.after).length +
                        " 色 · " +
                        washResult.after.filter((n) => n >= 0).length +
                        " 颗豆"
                      : "完成洗图后计算"}
                  </span>
                  {washResult && (
                    <small>
                      {washResult.afterScore.partsCount} 块 ·{" "}
                      {washResult.afterScore.weakBridges}{" "}
                      处细连接，制作前请核对实物。
                    </small>
                  )}
                </>
              ) : (
                <>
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
                </>
              )}
            </div>
            <small>进入编辑时才新建作品，会话中的候选仍保留。</small>
          </aside>
        </section>
      </div>
      {expanded && job === "create" && selected && (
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
      {expanded &&
        job === "restyle" &&
        restyleOutcome &&
        restyleCandidate && (
          <Popup
            title="放大预览"
            close={() => {
              setExpanded(false);
              requestAnimationFrame(() =>
                restyleExpandButton.current?.focus({ preventScroll: true }),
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
                  type="button"
                  aria-pressed={restyleView === "after"}
                  onClick={() => setRestyleView("after")}
                >
                  重构后豆稿
                </button>
                <button
                  type="button"
                  aria-pressed={restyleView === "before"}
                  onClick={() => setRestyleView("before")}
                >
                  普通直转
                </button>
                <button
                  type="button"
                  aria-pressed={restyleView === "ai"}
                  onClick={() => setRestyleView("ai")}
                >
                  AI 重构原图
                </button>
              </div>
              <div className="aiViewport5 aiZoomCanvas5">
                {restyleView === "ai" ? (
                  <img src={restyleOutcome.aiImage} alt="放大的 AI 重构原图" />
                ) : restyleDisplayGrid ? (
                  <div
                    role="img"
                    aria-label={
                      restyleView === "before"
                        ? "放大的普通直转"
                        : "放大的重构后豆稿"
                    }
                  >
                    <Preview g={restyleDisplayGrid} w={restyleGridW} grid />
                  </div>
                ) : (
                  <p role="status">正在本机转图…</p>
                )}
              </div>
              <small>
                {restyleGridW} × {restyleGridW} 格
                {restyleDisplayGrid
                  ? " · " + restyleDisplayColours + " 色"
                  : ""}
              </small>
            </div>
          </Popup>
        )}
      {expanded && job === "wash" && washResult && (
        <Popup
          title="放大预览"
          close={() => {
            setExpanded(false);
            requestAnimationFrame(() =>
              washExpandButton.current?.focus({ preventScroll: true }),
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
                type="button"
                aria-pressed={washView === "after"}
                onClick={() => setWashView("after")}
              >
                洗图后图纸
              </button>
              <button
                type="button"
                aria-pressed={washView === "before"}
                onClick={() => setWashView("before")}
              >
                洗图前图纸
              </button>
              <button
                type="button"
                aria-pressed={washView === "source"}
                onClick={() => setWashView("source")}
              >
                待洗原图
              </button>
            </div>
            <div className="aiViewport5 aiZoomCanvas5">
              {washView === "source" ? (
                washImage ? (
                  <img src={washImage} alt="放大的待洗原图" />
                ) : (
                  <p role="status">尚未选择待洗原图</p>
                )
              ) : washDisplayGrid ? (
                <div
                  role="img"
                  aria-label={
                    washView === "before"
                      ? "放大的洗图前豆稿预览"
                      : "放大的洗图后豆稿预览"
                  }
                >
                  <Preview
                    g={washDisplayGrid}
                    w={washResult.afterCfg.w}
                    grid
                  />
                </div>
              ) : (
                <p role="status">正在本机洗图…</p>
              )}
            </div>
            <small>
              {washResult.afterCfg.w} × {washResult.afterCfg.h} 格
              {washDisplayGrid ? " · " + washDisplayColours + " 色" : ""}
            </small>
          </div>
        </Popup>
      )}
      {spellOpen && (
        <SpellPopup
          size={restyleActive ? restyleSize : size}
          disabled={anyBusy}
          onSize={(n) => {
            if (anyBusy) return;
            if (restyleActive) {
              setRestyleSize(n);
              if (n > 36 && restyleTargetRef.current === "pendant") {
                restyleTargetRef.current = "pattern";
                setRestyleTarget("pattern");
              }
            } else {
              change({
                size: n,
                ...(n > 36 && current.current.target === "pendant"
                  ? { target: "pattern" }
                  : {}),
              });
            }
          }}
          close={() => setSpellOpen(false)}
        />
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
