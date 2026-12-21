import { useState, useEffect, useRef } from "react";
import { Popup, pickFile } from "./common";
import { imageFile } from "./model";
import { scene } from "./art";
let session = { service: "OpenAI", model: "gpt-image-1", token: "" };
export const canConfigureAI =
  import.meta.env.VITE_DOUGE_STATIC_PREVIEW !== "1" &&
  import.meta.env.VITE_DOUGE_AI_CORE !== "1" &&
  ["127.0.0.1", "localhost"].includes(window.location.hostname);

export async function callAI(
  action: string,
  body: unknown,
  signal?: AbortSignal,
) {
  if (!canConfigureAI) throw Error("此预览仅支持本机演示");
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
  name: session.service,
  model: session.model,
});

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
    [services, S] = useState<string[]>([]),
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
  function stop() {
    task.current?.abort();
    task.current = undefined;
    B(false);
  }
  useEffect(() => {
    if (!canConfigureAI) return;
    const ac = new AbortController();
    callAI("options", {}, ac.signal)
      .then((v) => S(v.services))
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
          session.service +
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
        session = { service, model, token: v.token };
        E(false);
        G("");
        A(false);
        N("已连接，本次会话有效期 30 分钟");
        if (!settingsOnly) C(false);
      }
      if (action === "clear") {
        session.token = "";
        G("");
        N("连接已清除");
        A(true);
      }
      if (action === "generate") {
        const im = new Image();
        if (
          typeof v.image !== "string" ||
          !v.image.startsWith("data:image/png;base64,")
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
              ? session.service + " · " + session.model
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
              仅在本机服务会话中使用密钥。测试连接只查询模型，刷新页面需重新连接。
            </p>
            {services.length ? (
              <>
                <select
                  disabled={busy}
                  aria-label="服务商"
                  value={service}
                  onChange={(e) => V(e.target.value)}
                >
                  {services.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <input
                  disabled={busy}
                  aria-label="模型"
                  value={model}
                  onChange={(e) => M(e.target.value)}
                  placeholder="图像模型 ID"
                />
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
                  busy || (!demo && session.model.startsWith("dall-e-3"))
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
                  if (!e.target.checked && session.model.startsWith("dall-e-3"))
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
