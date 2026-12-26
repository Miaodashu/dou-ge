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

const defaultCapabilities = (model: string, service?: string): AICapabilities => {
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
};

// Monotonic generation counter for the connected provider session. A request
// captures this value before the user confirms; if the session is cleared or
// reconnected while the request is being prepared, the stale capture is refused
// instead of silently sending the photo to a different vendor.
let sessionEpoch = 0;
const sessionListeners = new Set<(expired: boolean) => void>();
export function onAIServiceChange(listener: (expired: boolean) => void) {
  sessionListeners.add(listener);
  return () => { sessionListeners.delete(listener); };
}
function sessionChanged(expired = false) {
  sessionEpoch++;
  for (const listener of sessionListeners) listener(expired);
}

// Production builds serve /api/studio through server/serve.mjs and enforce the
// origin allowlist server-side, so the UI stays available on the public HTTPS
// domain. Static-preview builds still hide the configuration entry.
export const canConfigureAI =
  import.meta.env.VITE_DOUGE_STATIC_PREVIEW !== "1";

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
  if (res.status === 401 && (action === "analyze" || action === "generate" || action === "patch") &&
      !signal?.aborted && token && session.token === token && sessionEpoch === epoch) {
    session.token = "";
    sessionChanged(true);
    throw Error("AI 会话已失效，请重新连接");
  }
  if (!res.headers.get("content-type")?.includes("application/json"))
    throw Error("本机 AI 服务不可用，可使用演示");
  const doc = await res.json();
  if (!res.ok) throw Error(doc.error || "连接失败");
  return doc;
}

export const currentAIService = () => ({
  connected: !!session.token,
  service: session.service,
  name: session.label || session.service,
  model: session.model,
  visionModel: session.visionModel || session.model,
  capabilities: session.capabilities,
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
        visionModels: [
          { id: "gpt-4o-mini", label: "GPT-4o mini（视觉分析）" },
        ],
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
          if (found && !visionModel)
            VM(found.defaultVisionModel || "");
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
            : visionModel.trim() ||
              activeProvider?.defaultVisionModel ||
              model;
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
        };
        sessionChanged();
        M(resolvedModel);
        VM(resolvedVision);
        N("已连接，本次会话有效期 30 分钟");
      }
      if (action === "clear") {
        session.token = "";
        sessionChanged();
        N("连接已清除");
      }
    } catch (e) {
      if (!ctrl.signal.aborted) N((e as Error).message);
    } finally {
      if (ctrl === task.current) stop();
    }
  }

  return (
    <Popup title="AI 服务设置" close={close}>
      <div className="stack5">
        <div className="row5">
          <b>
            {session.token
              ? session.model && session.capabilities.imageGenerate !== false
                ? `${session.label || session.service} · ${session.model}`
                : `${session.label || session.service} · 视觉 ${session.visionModel}（纯视觉分析）`
              : "尚未连接服务"}
          </b>
        </div>
        <p>
          仅在本机服务会话中使用密钥。测试连接只验证厂商与模型权限，刷新页面需重新连接。
        </p>
        {providers.length ? (
          <>
            <select
              disabled={busy}
              aria-label="服务商"
              value={service}
              onChange={(e) => {
                const nextId = e.target.value;
                V(nextId);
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
            {activeProvider && (
              <div
                className="stack5"
                role="group"
                aria-label="视觉分析模型配置"
              >
                <b>视觉分析模型（主 · AI 智能识别 / 视觉精校）</b>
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
                纯视觉分析服务：仅支持 AI 智能识别与视觉精校，不提供图像生成接口
              </p>
            ) : (
              activeProvider && (
                <div
                  className="stack5"
                  role="group"
                  aria-label="图像重绘模型配置"
                >
                  <b>图像重绘模型（可选增强 · AI 修图）</b>
                  <div className="flow5" role="group" aria-label="预设模型">
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={model.trim() === ""}
                      onClick={() => M("")}
                    >
                      仅视觉分析（不启用重绘）
                    </button>
                    {activeProvider.models.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        disabled={busy}
                        aria-pressed={model === m.id}
                        onClick={() => M(m.id)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <input
                    disabled={busy || activeProvider?.allowCustomModel === false}
                    aria-label="模型"
                    value={model}
                    onChange={(e) => M(e.target.value)}
                    placeholder="选填：图像重绘模型 ID 或 ep- 接入点，未开通可点「仅视觉分析」或留空"
                  />
                </div>
              )
            )}
            <small>
              当前能力：
              {currentCaps.imageGenerate === false
                ? "纯视觉分析模式（支持 AI 智能识别与视觉精校 · 未启用图像重绘）"
                : `视觉分析 + ${
                    currentCaps.referenceImage ? "支持参考图改绘" : "仅文字生图"
                  }${currentCaps.transparentBg ? " · 支持原生透明底" : ""}`}
            </small>
            <BeamPanel size="line" active={busy} borderRadius={12}>
              <div className="stack5">
                <input
                  ref={key}
                  disabled={busy}
                  aria-label="API Key"
                  type={reveal ? "text" : "password"}
                  autoComplete="off"
                  placeholder="API Key"
                />
                <div className="flow5">
                  <button onClick={() => R(!reveal)}>
                    {reveal ? "隐藏" : "显示"}密钥
                  </button>
                  <button
                    disabled={busy}
                    className="solid5"
                    onClick={() => run("test")}
                  >
                    测试连接
                  </button>
                  <button disabled={busy} onClick={() => run("clear")}>
                    清除配置
                  </button>
                </div>
              </div>
            </BeamPanel>
          </>
        ) : (
          <p>本机服务未就绪，可稍后重试或使用离线识别。</p>
        )}
        {busy && (
          <div className="flow5">
            <span className="fxInlineStatus5" aria-live="polite">
              <AiOrbBadge state="connecting" size={20} />
              <span>正在验证服务与模型权限…</span>
            </span>
            <button
              onClick={() => {
                stop();
                N("已停止等待。已发送的请求仍可能计费。");
              }}
            >
              取消请求
            </button>
          </div>
        )}
        {msg && <p role="status">{msg}</p>}
      </div>
    </Popup>
  );
}
