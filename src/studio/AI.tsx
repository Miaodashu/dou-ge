import { useState, useEffect, useRef } from "react";
import { Popup, pickFile } from "./common";
import { imageFile } from "./model";
import { scene } from "./art";

export type ProviderModelOption = {
  id: string;
  label: string;
  referenceImage: boolean;
  transparentBg: boolean;
};

export type ProviderOption = {
  id: string;
  label: string;
  defaultModel: string;
  allowCustomModel: boolean;
  models: ProviderModelOption[];
};

export type AICapabilities = {
  referenceImage: boolean;
  transparentBg: boolean;
  // Whether this vendor accepts a separate `negative_prompt` field. When false
  // the caller has to fold negatives into the prompt text or they are lost.
  negativePrompt?: boolean;
};

const defaultCapabilities = (model: string): AICapabilities => {
  const lower = model.toLowerCase();
  return {
    referenceImage:
      !lower.startsWith("dall-e-3") &&
      !lower.startsWith("imagen-") &&
      !lower.startsWith("wanx") &&
      !lower.includes("t2i") &&
      !lower.includes("schnell"),
    transparentBg: lower.startsWith("gpt-image-"),
  };
};

let session = {
  service: "OpenAI",
  label: "OpenAI",
  model: "gpt-image-1",
  token: "",
  capabilities: defaultCapabilities("gpt-image-1"),
};

// Monotonic generation counter for the connected provider session. A request
// captures this value before the user confirms; if the session is cleared or
// reconnected while the request is being prepared, the stale capture is refused
// instead of silently sending the photo to a different vendor.
let sessionEpoch = 0;

export const canConfigureAI =
  import.meta.env.VITE_DOUGE_STATIC_PREVIEW !== "1" &&
  ["127.0.0.1", "localhost"].includes(window.location.hostname);

export async function callAI(
  action: string,
  body: unknown,
  signal?: AbortSignal,
  expectedEpoch?: number,
) {
  if (!canConfigureAI) throw Error("此预览仅支持本机演示");
  if (expectedEpoch !== undefined && expectedEpoch !== sessionEpoch)
    throw Error("服务连接已变更，请重新确认后再生成");
  const res = await fetch("/api/studio/" + action, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Douge": "studio",
      "X-Studio-Session": session.token,
    },
    body: JSON.stringify(body),
    signal,
  });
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
      }));
  }
  return [];
}

export function AI({
  close,
  apply,
  reference,
  settings,
  settingsOnly = false,
}: {
  close: () => void;
  apply: (url: string, trace: boolean) => void;
  reference?: string;
  settings: boolean;
  settingsOnly?: boolean;
}) {
  const [config, C] = useState(settings),
    [providers, P] = useState<ProviderOption[]>([]),
    [service, V] = useState(session.service),
    [model, M] = useState(session.model),
    [reveal, R] = useState(false),
    [edit, E] = useState(false),
    [img, I] = useState(reference || ""),
    [desc, D] = useState(""),
    [generated, G] = useState(""),
    [msg, N] = useState(""),
    [busy, B] = useState(false),
    [demo, A] = useState(!session.token);
  const key = useRef<HTMLInputElement>(null),
    task = useRef<AbortController>(undefined);

  const activeProvider =
    providers.find((p) => p.id === service) ?? providers[0];
  const selectedPreset = activeProvider?.models.find((m) => m.id === model);
  const currentCaps: AICapabilities = selectedPreset
    ? {
        referenceImage: selectedPreset.referenceImage,
        transparentBg: selectedPreset.transparentBg,
      }
    : defaultCapabilities(model);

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
        }
      })
      .catch(() => {});
    return () => {
      ac.abort();
      task.current?.abort();
    };
  }, []);

  async function run(action: string) {
    if (
      action === "generate" &&
      !confirm(
        "将向 " +
          (session.label || session.service) +
          " 发送下方提示词" +
          (edit ? "和所选图片" : "") +
          "，可能产生费用。确认调用？",
      )
    )
      return;
    if (action === "generate") G("");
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
          ? { service, model, key: secret }
          : action === "clear"
            ? {}
            : { prompt: desc, image: edit ? img : undefined, confirm: true },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (action === "test") {
        const caps: AICapabilities =
          v.capabilities && typeof v.capabilities.referenceImage === "boolean"
            ? {
                referenceImage: !!v.capabilities.referenceImage,
                transparentBg: !!v.capabilities.transparentBg,
                // Absent means "unknown", and the safe assumption is that the
                // vendor does not support it: folding negatives into the prompt
                // always works, while a rejected field fails the whole request.
                negativePrompt: v.capabilities.negativePrompt === true,
              }
            : currentCaps;
        session = {
          service,
          label: activeProvider?.label ?? service,
          model,
          token: v.token,
          capabilities: caps,
        };
        sessionEpoch++;
        E(false);
        G("");
        A(false);
        N("已连接，本次会话有效期 30 分钟");
        if (!settingsOnly) C(false);
      }
      if (action === "clear") {
        session.token = "";
        sessionEpoch++;
        G("");
        N("连接已清除");
        A(true);
      }
      if (action === "generate") {
        const im = new Image();
        if (
          typeof v.image !== "string" ||
          !/^data:image\/(?:png|jpeg|webp);base64,/.test(v.image)
        )
          throw Error("服务未返回图片");
        im.src = v.image;
        await im.decode();
        if (!ctrl.signal.aborted) G(v.image);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) N((e as Error).message);
    } finally {
      if (ctrl === task.current) stop();
    }
  }

  return (
    <Popup title={config ? "AI 服务设置" : "AI 创作"} close={close}>
      <div className="stack5">
        <div className="row5">
          <b>
            {session.token
              ? (session.label || session.service) + " · " + session.model
              : "尚未连接服务"}
          </b>
          {!settingsOnly && (
            <button
              className="line5"
              disabled={busy}
              onClick={() => C(!config)}
            >
              {config ? "返回创作" : "配置服务"}
            </button>
          )}
        </div>
        {config ? (
          <>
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
                    if (found) M(found.defaultModel);
                  }}
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                {activeProvider && activeProvider.models.length > 0 && (
                  <div className="flow5" role="group" aria-label="预设模型">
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
                )}
                <input
                  disabled={busy || activeProvider?.allowCustomModel === false}
                  aria-label="模型"
                  value={model}
                  onChange={(e) => M(e.target.value)}
                  placeholder="图像模型 ID（如 gpt-image-1 或火山 ep- 接入点）"
                />
                <small>
                  当前能力：
                  {currentCaps.referenceImage ? "支持参考图改绘" : "仅文字生图"}
                  {currentCaps.transparentBg ? " · 支持原生透明底" : ""}
                </small>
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
              </>
            ) : (
              <p>本机服务未就绪，请返回创作体验演示。</p>
            )}
          </>
        ) : (
          <>
            <div className="flow5">
              <button
                disabled={busy}
                aria-pressed={!edit}
                onClick={() => E(false)}
              >
                文字生图
              </button>
              <button
                disabled={
                  busy || (!demo && !session.capabilities.referenceImage)
                }
                aria-pressed={edit}
                onClick={() => E(true)}
              >
                参考图改绘
              </button>
            </div>
            {edit && (
              <>
                <button
                  className="line5"
                  disabled={busy}
                  onClick={() =>
                    pickFile(async (f) => I(await imageFile(f)), N)
                  }
                >
                  选择参考图
                </button>
                {img && <img className="aiImage5" src={img} />}
              </>
            )}
            <textarea
              disabled={busy}
              placeholder="描述主体、配色和风格，例如海边灯塔，暖色像素画"
              maxLength={1500}
              rows={4}
              value={desc}
              onChange={(e) => D(e.target.value)}
            />
            <label>
              <input
                type="checkbox"
                disabled={!session.token || busy}
                checked={demo}
                onChange={(e) => {
                  A(e.target.checked);
                  if (!e.target.checked && !session.capabilities.referenceImage)
                    E(false);
                  G("");
                }}
              />{" "}
              本机演示 · 固定示意图，不调用模型
            </label>
            {demo ? (
              <button
                className="solid5"
                onClick={() => {
                  const c = document.createElement("canvas");
                  scene(c, false, true);
                  G(c.toDataURL());
                }}
              >
                查看模拟结果
              </button>
            ) : (
              <button
                className="solid5"
                disabled={busy || !desc.trim() || (edit && !img)}
                onClick={() => run("generate")}
              >
                确认内容并生成 · 可能计费
              </button>
            )}
            {generated && (
              <>
                <b>{demo ? "模拟结果" : "生成结果"}</b>
                <img className="aiImage5" src={generated} />
                <div className="flow5">
                  <button onClick={() => apply(generated, true)}>
                    设为垫图
                  </button>
                  <button onClick={() => apply(generated, false)}>
                    另开转图草稿
                  </button>
                </div>
              </>
            )}
          </>
        )}
        {busy && (
          <button
            onClick={() => {
              stop();
              N("已停止等待。已发送的请求仍可能计费。");
            }}
          >
            取消请求
          </button>
        )}
        {msg && <p role="status">{msg}</p>}
      </div>
    </Popup>
  );
}
