import { draftRevision, requireComplete } from "../../server/scan-contract.mjs";
import { useState, useEffect, useRef } from "react";
import { Popup } from "./common";
import { AiOrbBadge, BeamPanel } from "./fx";

export type ProviderModelOption = {
  id: string;
  label: string;
  referenceImage: boolean;
  transparentBg: boolean;
};

export type ProviderVisionModelOption = {
  id: string;
  label: string;
};

export type ProviderOption = {
  id: string;
  label: string;
  visionOnly?: boolean;
  defaultModel: string;
  defaultVisionModel?: string | null;
  allowCustomModel: boolean;
  models: ProviderModelOption[];
  visionModels?: ProviderVisionModelOption[];
};

export type AICapabilities = {
  visionAnalyze?: boolean;
  imageGenerate?: boolean;
  referenceImage: boolean;
  transparentBg: boolean;
  // Whether this vendor accepts a separate `negative_prompt` field. When false
  // the caller has to fold negatives into the prompt text or they are lost.
  negativePrompt?: boolean;
  mode?: string;
};

const visionOnlyCapabilities = (): AICapabilities => ({
  visionAnalyze: true,
  imageGenerate: false,
  referenceImage: false,
  transparentBg: false,
  negativePrompt: false,
  mode: "vision_only",
});

const defaultCapabilities = (
  model: string,
  service?: string,
): AICapabilities => {
  if (!model || !model.trim()) return visionOnlyCapabilities();
  const lower = model.trim().toLowerCase();
  // Keep custom IDs in sync with createDashScopeAdapter until the probe returns.
  if (service === "DashScope") {
    return {
      visionAnalyze: true,
      imageGenerate: true,
      referenceImage: !/^(?:z-image|wanx?\d*(?:\.\d+)?-t2i)/.test(lower),
      transparentBg: false,
      negativePrompt: /^(?:qwen-image-3\.|wan2\.[12]-t2i|wanx)/.test(lower),
      mode: /^wanx?2\.[012]-t2i/.test(lower) ? "async_poll" : "sync",
    };
  }
  return {
    visionAnalyze: true,
    imageGenerate: true,
    referenceImage:
      !lower.startsWith("dall-e-3") &&
      !lower.startsWith("imagen-") &&
      !lower.startsWith("z-image") &&
      !lower.includes("t2i") &&
      !lower.includes("schnell"),
    transparentBg: lower.startsWith("gpt-image-"),
  };
};

let session = {
  service: "OpenAI",
  label: "OpenAI",
  model: "gpt-image-1",
  visionModel: "gpt-4o-mini",
  token: "",
  capabilities: defaultCapabilities("gpt-image-1"),
  imageVerified: false,
};

// Monotonic generation counter for the connected provider session. A request
// captures this value before the user confirms; if the session is cleared or
// reconnected while the request is being prepared, the stale capture is refused
// instead of silently sending the photo to a different vendor.
let sessionEpoch = 0;
const sessionListeners = new Set<(expired: boolean) => void>();
export function onAIServiceChange(listener: (expired: boolean) => void) {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}
function sessionChanged(expired = false) {
  sessionEpoch++;
  for (const listener of sessionListeners) listener(expired);
}

// Production builds serve /api/studio through server/serve.mjs and enforce the
// origin allowlist server-side, so the UI stays available on the public HTTPS
// domain. Static-preview builds still hide the configuration entry.
const staticPreviewEnv =
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_DOUGE_STATIC_PREVIEW === "1";
export const canConfigureAI = !staticPreviewEnv;

export function isLoopbackHostname(hostname: string): boolean {
  const clean = String(hostname ?? "")
    .trim()
    .toLowerCase();
  return (
    clean === "127.0.0.1" ||
    clean === "localhost" ||
    clean === "::1" ||
    clean === "[::1]" ||
    clean.endsWith(".localhost")
  );
}

export type DeploymentPrivacyInfo = {
  mode: "static_preview" | "loopback" | "public_https";
  aiDialogCopy: string;
  uploadStepCopy: string;
  settingsCopy: string;
};

export function describeDeploymentPrivacy(
  hostname = typeof window !== "undefined"
    ? window.location.hostname
    : "127.0.0.1",
  isStaticPreview = !canConfigureAI,
): DeploymentPrivacyInfo {
  if (isStaticPreview) {
    return {
      mode: "static_preview",
      aiDialogCopy:
        "当前为静态预览环境，不接受 API Key，也不会上传任何照片或提示词；请直接使用离线识别。",
      uploadStepCopy:
        "当前为静态预览，自动数行列与离线识别完全在当前浏览器内完成，不会上传任何照片。",
      settingsCopy:
        "此处为静态预览，不接受 API Key，也不会外发照片或提示词。要连接 AI 服务，请运行完整服务端。",
    };
  }
  if (isLoopbackHostname(hostname)) {
    return {
      mode: "loopback",
      aiDialogCopy:
        "仅在本机回环会话内存中使用密钥（有效期 30 分钟，不落盘，刷新页面需重连）。测试连接仅验证厂商与模型列表，不会自动发起收费生图。",
      uploadStepCopy:
        "离线识别与本机结构修补完全不联网；仅在确认调用 AI 时经本机回环网关发往所选模型服务商，照片与密钥均不落盘。",
      settingsCopy:
        "可选连接自己的多模态 AI 服务；离线识别完全留在浏览器本机，调用 AI 时经本机回环进程转发且密钥不落盘。",
    };
  }
  return {
    mode: "public_https",
    aiDialogCopy:
      "离线识别与本机修补完全留在当前浏览器；确认调用 AI 或测试连接时，照片/格图与密钥将经本站 HTTPS 网关转发至您所选的模型服务商（服务端仅内存暂存会话最多 30 分钟，不落盘存储照片或密钥）。",
    uploadStepCopy:
      "离线识别与本机结构修补完全在当前浏览器本地完成、不上传照片；仅在您确认调用 AI 时，照片或格图会经本站 HTTPS 网关转发至所选模型服务商（服务端不落盘保存照片与密钥）。",
    settingsCopy:
      "离线识别与本机结构修补完全留在当前浏览器；仅在您确认调用 AI 时，照片/格图与密钥会经本站 HTTPS 网关转发至所选模型服务商（服务端仅内存暂存会话，不落盘）。",
  };
}

export function classifyNonJsonGatewayError(
  status: number,
  hostname = typeof window !== "undefined"
    ? window.location.hostname
    : "127.0.0.1",
): string {
  if (status === 413) {
    return "上传图片体积超出服务网关上限（HTTP 413），已保留当前豆稿，请裁剪图片后重试";
  }
  if (status === 502 || status === 503 || status === 504) {
    return `服务网关或上游响应异常（HTTP ${status}），已保留当前豆稿，可稍后重试或继续使用离线识别`;
  }
  if (status === 403) {
    return "当前访问域名未获 AI 网关授权（HTTP 403），已保留当前豆稿，可继续使用离线识别";
  }
  if (status >= 500) {
    return `服务端响应异常（HTTP ${status}），已保留当前豆稿，可稍后重试或继续使用离线识别`;
  }
  if (isLoopbackHostname(hostname)) {
    return "本机 AI 服务未就绪，请确认后端服务已启动，或继续使用离线识别";
  }
  return "当前站点未启用 AI 网关服务，已保留当前豆稿，可直接使用浏览器离线识别";
}

export function providerKeySourceHint(providerId: string): string {
  switch (providerId) {
    case "DeepSeek":
      return "密钥来源：DeepSeek 开放平台（platform.deepseek.com）API Key，请勿混填火山方舟密钥";
    case "Volcengine":
      return "密钥来源：火山引擎方舟控制台（console.volcengine.com/ark）API Key；若仅开通视觉模型，请点下方「仅视觉分析（不启用重绘）」";
    case "DashScope":
      return "密钥来源：阿里云百炼控制台（bailian.console.aliyun.com）API Key";
    case "OpenAI":
      return "密钥来源：OpenAI Platform（platform.openai.com）API Key";
    case "Gemini":
      return "密钥来源：Google AI Studio（aistudio.google.com）API Key";
    case "SiliconFlow":
      return "密钥来源：硅基流动控制台（cloud.siliconflow.cn）API Key";
    default:
      return "密钥来源：请填入当前所选服务商对应的 API Key";
  }
}

export type CapabilityBadge = {
  id: "vision" | "patch" | "redraw";
  title: string;
  status: string;
  tone: "ok" | "warn" | "off" | "pending";
};

export function computeCapabilityBadges(input: {
  connected: boolean;
  visionOnlyProvider: boolean;
  model: string;
  capabilities: AICapabilities;
  imageVerified: boolean;
}): CapabilityBadge[] {
  const visionSupported = input.capabilities.visionAnalyze !== false;
  const visionBadge: CapabilityBadge = !visionSupported
    ? { id: "vision", title: "看图识别", status: "不支持", tone: "off" }
    : input.connected
      ? { id: "vision", title: "看图识别", status: "可用", tone: "ok" }
      : {
          id: "vision",
          title: "看图识别",
          status: "待连接验证",
          tone: "pending",
        };

  const patchBadge: CapabilityBadge = !visionSupported
    ? { id: "patch", title: "局部补丁修正", status: "不支持", tone: "off" }
    : input.connected
      ? { id: "patch", title: "局部补丁修正", status: "可用", tone: "ok" }
      : {
          id: "patch",
          title: "局部补丁修正",
          status: "待连接验证",
          tone: "pending",
        };

  let redrawBadge: CapabilityBadge;
  if (input.visionOnlyProvider) {
    redrawBadge = {
      id: "redraw",
      title: "整图重绘",
      status: "不支持（纯视觉渠道）",
      tone: "off",
    };
  } else if (
    !input.model.trim() ||
    input.capabilities.imageGenerate === false
  ) {
    redrawBadge = {
      id: "redraw",
      title: "整图重绘",
      status: "未启用（仅视觉模式）",
      tone: "off",
    };
  } else if (!input.capabilities.referenceImage) {
    redrawBadge = {
      id: "redraw",
      title: "整图重绘",
      status: "不支持参考图改绘",
      tone: "warn",
    };
  } else if (input.connected && input.imageVerified) {
    redrawBadge = {
      id: "redraw",
      title: "整图重绘",
      status: "已验证可用",
      tone: "ok",
    };
  } else {
    redrawBadge = {
      id: "redraw",
      title: "整图重绘",
      status: "未验证（需开通图像模型权限）",
      tone: "warn",
    };
  }

  return [visionBadge, patchBadge, redrawBadge];
}

export type PipelineStepStatus =
  "running" | "done" | "skipped" | "fallback" | "degraded";

export type PipelineStepState = {
  id:
    | "triage"
    | "cleanse"
    | "workbench"
    | "palette_unify"
    | "micro_repair"
    | "review";
  index: number;
  total: number;
  label: string;
  status: PipelineStepStatus;
  summary: string;
  ms: number;
};

export type PipelineClusterItem = {
  clusterId: number;
  mardCode: string;
  paletteId: number;
  hex: string;
  cellCount: number;
  cellIndices: number[];
  topCandidates: string[];
  mergedFrom: number[];
};

export type ReviewIssue = {
  cellIndex: number;
  kind: "color" | "missing" | "extra" | "occluded" | "alignment";
};

export type PipelineResultDoc = {
  keepSeparate?: [number, number][];
  draftRevision?: string;
  reviewIssues?: ReviewIssue[];
  reviewRoundsUsed?: number;
  lowConfidenceCells?: number[];
  type?: "result";
  ok: boolean;
  degraded: boolean;
  partialWarning: string;
  cols: number;
  rows: number;
  grid: number[];
  confirmedPaletteIds: number[];
  clusters: PipelineClusterItem[];
  analysis?: Record<string, unknown>;
  stats: {
    ignoredCellsCleared: number;
    mergedClusterGroups: number;
    recoloredClusters: number;
    microPatchedCells: number;
    scoreBefore: number;
    scoreAfter: number;
  };
  steps: PipelineStepState[];
  summary: string;
};

export async function callAI(
  action: string,
  body: unknown,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  if (!canConfigureAI) throw Error("此预览仅支持本机演示");
  if (expectedEpoch !== undefined && expectedEpoch !== sessionEpoch)
    throw Error("服务连接已变更，请重新确认后再生成");
  const token = session.token;
  const epoch = sessionEpoch;
  const res = await fetch("/api/studio/" + action, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Douge": "studio",
      "X-Studio-Session": token,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (
    res.status === 401 &&
    (action === "analyze" ||
      action === "generate" ||
      action === "patch" ||
      action === "pipeline") &&
    !signal?.aborted &&
    token &&
    session.token === token &&
    sessionEpoch === epoch
  ) {
    session.token = "";
    session.imageVerified = false;
    sessionChanged(true);
    throw Error("AI 会话已失效，请重新连接");
  }
  if (!res.headers.get("content-type")?.includes("application/json")) {
    throw Error(classifyNonJsonGatewayError(res.status));
  }
  const doc = await res.json();
  if (!res.ok) throw Error(doc.error || "连接失败");
  if (action === "patch" || action === "analyze" || action === "generate")
    requireComplete(doc);
  if (
    action === "generate" &&
    token &&
    session.token === token &&
    sessionEpoch === epoch
  ) {
    session.imageVerified = true;
  }
  return doc;
}

export async function callPipelineAI(
  body: Record<string, unknown>,
  options: {
    signal?: AbortSignal;
    expectedEpoch?: number;
    onStep?: (step: PipelineStepState) => void;
  } = {},
): Promise<PipelineResultDoc> {
  if (!canConfigureAI) throw Error("此预览仅支持本机演示");
  const { signal, expectedEpoch, onStep } = options;
  if (expectedEpoch !== undefined && expectedEpoch !== sessionEpoch) {
    throw Error("服务连接已变更，请重新确认后再生成");
  }
  const token = session.token;
  const epoch = sessionEpoch;
  const revision = draftRevision(body);
  function checked(doc: PipelineResultDoc) {
    requireComplete(doc);
    const wanted = body.reviewOnly
      ? ["review"]
      : [
          "triage",
          "cleanse",
          "workbench",
          "palette_unify",
          "micro_repair",
          ...(body.reviewFinal ? ["review"] : []),
        ];
    if (
      signal?.aborted ||
      token !== session.token ||
      epoch !== sessionEpoch ||
      doc?.type !== "result" ||
      doc.draftRevision !== revision ||
      doc.ok !== true ||
      "error" in doc ||
      !Array.isArray(doc.clusters) ||
      !Array.isArray(doc.confirmedPaletteIds) ||
      doc.degraded !== false ||
      doc.partialWarning !== "" ||
      doc.reviewRoundsUsed !== Number(body.reviewFinal) ||
      !Array.isArray(doc.steps) ||
      doc.steps.length !== wanted.length ||
      wanted.some((id, i) => {
        const s = doc.steps[i];
        return (
          s?.id !== id ||
          s.index !== i + 1 ||
          s.total !== wanted.length ||
          !(id === "cleanse"
            ? s.status === "skipped"
            : s.status === "done" ||
              (id === "micro_repair" && s.status === "skipped"))
        );
      }) ||
      (body.reviewFinal && !Array.isArray(doc.reviewIssues))
    )
      throw Error("AI 还原未完整完成，已保留调用前原稿。");
    return doc;
  }
  const res = await fetch("/api/studio/pipeline", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Douge": "studio",
      "X-Studio-Session": token,
    },
    body: JSON.stringify({ ...body, draftRevision: revision, stream: true }),
    signal,
  });

  if (!res.ok)
    throw Error(
      res.status === 401
        ? "AI 会话已失效，请重新连接"
        : "AI 请求失败，已保留调用前原稿。",
    );
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/x-ndjson") && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let finalDoc: PipelineResultDoc | null = null;

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      if (finalDoc) throw Error("终稿后出现多余数据，已保留调用前原稿。");
      const evt = JSON.parse(line) as
        | { type: "step"; step: PipelineStepState }
        | { type: "error"; status?: number; error?: string }
        | PipelineResultDoc;
      if (evt.type === "step" && "step" in evt && evt.step) {
        onStep?.(evt.step);
      } else if (evt.type === "error") {
        throw Error(("error" in evt && evt.error) || "AI 深度还原失败");
      } else if ("grid" in evt && Array.isArray(evt.grid)) {
        finalDoc = evt;
      } else throw Error("响应格式无效，已保留调用前原稿。");
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleLine(line);
          nl = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) throw Error("响应截断，已保留调用前原稿。");
    } finally {
      reader.releaseLock();
    }

    if (!finalDoc) {
      throw Error("AI 深度还原连接中断，已保留当前豆稿");
    }
    return checked(finalDoc);
  }

  if (!contentType.includes("application/json")) {
    throw Error(classifyNonJsonGatewayError(res.status));
  }
  const doc = await res.json();
  if (!res.ok) throw Error(doc.error || "AI 深度还原失败");
  if (Array.isArray(doc.steps)) {
    for (const s of doc.steps as PipelineStepState[]) onStep?.(s);
  }
  return checked(doc);
}

export const currentAIService = () => ({
  connected: !!session.token,
  service: session.service,
  name: session.label || session.service,
  model: session.model,
  visionModel: session.visionModel || session.model,
  capabilities: session.capabilities,
  imageVerified: session.imageVerified,
  epoch: sessionEpoch,
});

function normalizeProviders(doc: {
  services?: unknown;
  providers?: unknown;
}): ProviderOption[] {
  if (Array.isArray(doc.providers) && doc.providers.length > 0) {
    return doc.providers.filter(
      (p): p is ProviderOption =>
        !!p && typeof p.id === "string" && typeof p.label === "string",
    );
  }
  if (Array.isArray(doc.services)) {
    return doc.services
      .filter((s): s is string => typeof s === "string" && s.length > 0)
      .map((s) => ({
        id: s,
        label: s,
        defaultModel: "gpt-image-1",
        defaultVisionModel: "gpt-4o-mini",
        allowCustomModel: true,
        models: [
          {
            id: "gpt-image-1",
            label: "GPT Image 1（支持参考图 · 原生透明底）",
            referenceImage: true,
            transparentBg: true,
          },
          {
            id: "dall-e-3",
            label: "DALL·E 3（纯文生图）",
            referenceImage: false,
            transparentBg: false,
          },
        ],
        visionModels: [{ id: "gpt-4o-mini", label: "GPT-4o mini（视觉分析）" }],
      }));
  }
  return [];
}

// The AI service configuration dialog. It only manages the in-memory provider
// session (30-minute TTL, key never persisted); the photo-recovery wizard opens
// it without unmounting its own state, so uploading a photo then connecting a
// key does not lose the image or the corner alignment.
export function AI({ close }: { close: () => void }) {
  const [providers, P] = useState<ProviderOption[]>([]),
    [service, V] = useState(session.service),
    [model, M] = useState(session.model),
    [visionModel, VM] = useState(session.visionModel),
    [cleanseTouched, CT] = useState(false),
    [reveal, R] = useState(false),
    [msg, N] = useState(""),
    [busy, B] = useState(false);
  const key = useRef<HTMLInputElement>(null),
    task = useRef<AbortController>(undefined);

  const activeProvider =
    providers.find((p) => p.id === service) ?? providers[0];
  const providerId = activeProvider?.id ?? service;
  const selectedPreset = activeProvider?.models.find((m) => m.id === model);
  const currentCaps: AICapabilities =
    activeProvider?.visionOnly || !model.trim()
      ? visionOnlyCapabilities()
      : selectedPreset
        ? {
            ...defaultCapabilities(model, providerId),
            referenceImage: selectedPreset.referenceImage,
            transparentBg: selectedPreset.transparentBg,
          }
        : defaultCapabilities(model, providerId);

  function stop() {
    task.current?.abort();
    task.current = undefined;
    B(false);
  }

  useEffect(() => {
    if (!canConfigureAI) return;
    const ac = new AbortController();
    callAI("options", {}, ac.signal)
      .then((v) => {
        const list = normalizeProviders(v);
        P(list);
        if (list.length && !list.some((p) => p.id === service)) {
          V(list[0].id);
          M(list[0].defaultModel);
          VM(list[0].defaultVisionModel || "");
        } else if (list.length) {
          const found = list.find((p) => p.id === service);
          if (found && !visionModel) VM(found.defaultVisionModel || "");
        }
      })
      .catch(() => {});
    return () => {
      ac.abort();
      task.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function run(action: "test" | "clear") {
    const ctrl = new AbortController();
    task.current = ctrl;
    B(true);
    N("");
    try {
      const secret = key.current?.value.trim();
      if (key.current) key.current.value = "";
      const v = await callAI(
        action,
        action === "test"
          ? {
              service,
              model: activeProvider?.visionOnly ? "" : model,
              visionModel: visionModel.trim() || undefined,
              allowVisionFallback: !cleanseTouched,
              key: secret,
            }
          : {},
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (action === "test") {
        const caps: AICapabilities =
          v.capabilities && typeof v.capabilities.referenceImage === "boolean"
            ? {
                visionAnalyze: v.capabilities.visionAnalyze !== false,
                imageGenerate:
                  typeof v.capabilities.imageGenerate === "boolean"
                    ? v.capabilities.imageGenerate
                    : !!model.trim() && !activeProvider?.visionOnly,
                referenceImage: !!v.capabilities.referenceImage,
                transparentBg: !!v.capabilities.transparentBg,
                // Absent means "unknown", and the safe assumption is that the
                // vendor does not support it: folding negatives into the prompt
                // always works, while a rejected field fails the whole request.
                negativePrompt: v.capabilities.negativePrompt === true,
                mode:
                  typeof v.capabilities.mode === "string"
                    ? v.capabilities.mode
                    : undefined,
              }
            : currentCaps;
        const resolvedVision =
          typeof v.visionModel === "string" && v.visionModel
            ? v.visionModel
            : visionModel.trim() || activeProvider?.defaultVisionModel || model;
        const resolvedModel =
          typeof v.model === "string"
            ? v.model
            : activeProvider?.visionOnly
              ? ""
              : model;
        session = {
          service,
          label: activeProvider?.label ?? service,
          model: resolvedModel,
          visionModel: resolvedVision,
          token: v.token,
          capabilities: caps,
          imageVerified: false,
        };
        sessionChanged();
        M(resolvedModel);
        VM(resolvedVision);
        N("已连接，本次会话有效期 30 分钟");
      }
      if (action === "clear") {
        session.token = "";
        session.imageVerified = false;
        sessionChanged();
        N("连接已清除");
      }
    } catch (e) {
      if (!ctrl.signal.aborted) N((e as Error).message);
    } finally {
      if (ctrl === task.current) stop();
    }
  }

  const privacy = describeDeploymentPrivacy();
  const isConnectedSameSelection =
    !!session.token &&
    session.service === service &&
    session.model === (activeProvider?.visionOnly ? "" : model) &&
    session.visionModel ===
      (visionModel.trim() || activeProvider?.defaultVisionModel || model);
  const badges = computeCapabilityBadges({
    connected: isConnectedSameSelection,
    visionOnlyProvider: !!activeProvider?.visionOnly,
    model: activeProvider?.visionOnly ? "" : model,
    capabilities: isConnectedSameSelection ? session.capabilities : currentCaps,
    imageVerified: isConnectedSameSelection && session.imageVerified,
  });

  return (
    <Popup title="AI 服务设置" close={close}>
      <div className="stack5 ai-config-stack5">
        <div className="row5">
          <b>
            {session.token
              ? session.model && session.capabilities.imageGenerate !== false
                ? `${session.label || session.service} · ${session.model}`
                : `${session.label || session.service} · 视觉 ${session.visionModel}（纯视觉分析）`
              : "尚未连接服务"}
          </b>
        </div>
        <p className="scan-hint">{privacy.aiDialogCopy}</p>
        {providers.length ? (
          <>
            <div className="stack5 ai-field-group5">
              <b>密钥来自哪个渠道</b>
              <select
                disabled={busy}
                aria-label="服务商"
                value={service}
                onChange={(e) => {
                  const nextId = e.target.value;
                  V(nextId);
                  CT(false);
                  const found = providers.find((p) => p.id === nextId);
                  if (found) {
                    M(found.visionOnly ? "" : found.defaultModel);
                    VM(found.defaultVisionModel || "");
                  }
                }}
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
            <small className="scan-hint">
              {providerKeySourceHint(providerId)}
            </small>
            <div
              className="ai-cap-badges5"
              role="group"
              aria-label="模型能力状态"
            >
              {badges.map((b) => (
                <span
                  key={b.id}
                  className={`ai-cap-badge5 is-${b.tone}`}
                  data-cap={b.id}
                  data-tone={b.tone}
                >
                  <b>{b.title}</b>
                  <small>{b.status}</small>
                </span>
              ))}
            </div>
            {activeProvider && (
              <div
                className="stack5 ai-field-group5"
                role="group"
                aria-label="视觉分析模型配置"
              >
                <b>多模态视觉模型（主脑 · 完整激活 AI 深度还原流水线）</b>
                {activeProvider.visionModels &&
                  activeProvider.visionModels.length > 0 && (
                    <div
                      className="flow5"
                      role="group"
                      aria-label="预设视觉模型"
                    >
                      {activeProvider.visionModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          disabled={busy}
                          aria-pressed={visionModel === m.id}
                          onClick={() => VM(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  )}
                <input
                  disabled={busy || activeProvider?.allowCustomModel === false}
                  aria-label="视觉模型"
                  value={visionModel}
                  onChange={(e) => VM(e.target.value)}
                  placeholder="视觉分析模型 ID（支持自定义模型 ID 或火山 ep-... 接入点）"
                />
              </div>
            )}
            {activeProvider?.visionOnly ? (
              <p className="scan-hint">
                纯视觉分析服务：已支持完整 AI
                深度还原流水线、智能识格与补丁精修，无需配置生图模型
              </p>
            ) : (
              activeProvider && (
                <details
                  className="ai-optional-cleanse5"
                  onToggle={() => CT(true)}
                >
                  <summary>
                    高级可选：配置重度反光/糊图光学净化模型
                    {model.trim()
                      ? `（默认关联 ${model}）`
                      : "（当前仅用视觉模型）"}
                  </summary>
                  <div
                    className="stack5 ai-field-group5 ai-optional-cleanse-body5"
                    role="group"
                    aria-label="图像重绘模型配置"
                  >
                    <b>前置光学去反光/去阴影图像模型（可选增强）</b>
                    <div className="flow5" role="group" aria-label="预设模型">
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={model.trim() === ""}
                        onClick={() => {
                          CT(true);
                          M("");
                        }}
                      >
                        仅视觉分析（不启用重绘）
                      </button>
                      {activeProvider.models.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          disabled={busy}
                          aria-pressed={model === m.id}
                          onClick={() => {
                            CT(true);
                            M(m.id);
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <input
                      disabled={
                        busy || activeProvider?.allowCustomModel === false
                      }
                      aria-label="模型"
                      value={model}
                      onChange={(e) => {
                        CT(true);
                        M(e.target.value);
                      }}
                      placeholder="选填：图像编辑模型 ID 或 ep- 接入点，未开通可点「仅视觉分析」或留空"
                    />
                  </div>
                </details>
              )
            )}
            <small>
              当前能力：
              {currentCaps.imageGenerate === false
                ? "纯视觉分析模式（支持看图识别与局部补丁修正 · 未启用整图重绘）"
                : `视觉分析 + ${
                    currentCaps.referenceImage
                      ? "整图重绘（未实际生图前需确认图像模型已开通权限）"
                      : "仅文字生图（不支持参考图改绘）"
                  }${currentCaps.transparentBg ? " · 支持原生透明底" : ""}`}
            </small>
            <BeamPanel size="line" active={busy} borderRadius={12}>
              <div className="stack5 ai-field-group5">
                <input
                  ref={key}
                  disabled={busy}
                  aria-label="API Key"
                  type={reveal ? "text" : "password"}
                  autoComplete="off"
                  placeholder="API Key"
                />
                {busy && (
                  <div className="flow5">
                    <span className="fxInlineStatus5" aria-live="polite">
                      <AiOrbBadge state="connecting" size={20} />
                      <span>正在验证服务与模型权限…</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        stop();
                        N("已停止等待。已发送的请求仍可能计费。");
                      }}
                    >
                      取消请求
                    </button>
                  </div>
                )}
                {msg && (
                  <p role="status" className="ai-connect-status5">
                    {msg}
                  </p>
                )}
                <div className="flow5">
                  <button type="button" onClick={() => R(!reveal)}>
                    {reveal ? "隐藏" : "显示"}密钥
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    className="solid5"
                    onClick={() => run("test")}
                  >
                    测试连接
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run("clear")}
                  >
                    清除配置
                  </button>
                </div>
              </div>
            </BeamPanel>
          </>
        ) : (
          <>
            <p>
              {privacy.mode === "public_https"
                ? "AI 网关暂未就绪，可稍后重试或直接使用离线识别。"
                : "本机服务未就绪，可稍后重试或使用离线识别。"}
            </p>
            {msg && (
              <p role="status" className="ai-connect-status5">
                {msg}
              </p>
            )}
          </>
        )}
      </div>
    </Popup>
  );
}
