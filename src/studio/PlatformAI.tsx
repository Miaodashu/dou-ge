import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Runner, reference } from "../algorithm/runner";
import { config, createWork, layer, type Work } from "./model";
import {
  devSession,
  PlatformError,
  platformSnapshot,
  safeAsset,
  statusText,
  submitPlatformJob,
  type Job,
  type Quota,
} from "./platform-ai-client";
import "./platform-ai.css";

const enabled =
  import.meta.env.VITE_DOUGE_PLATFORM === "1" &&
  import.meta.env.VITE_DOUGE_STATIC_PREVIEW !== "1";
const loopback = ["localhost", "127.0.0.1"].includes(window.location.hostname);
const pendingKey = "douge-platform-pending-v1";
type Pending = { id: string; prompt: string };

function pendingRead(): Pending | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (typeof value?.id === "string" && typeof value?.prompt === "string")
      return value;
  } catch {
    // Do not allow a new submit until the browser can remember its request ID.
  }
}

function pendingWrite(pending: Pending | undefined) {
  try {
    if (pending) sessionStorage.setItem(pendingKey, JSON.stringify(pending));
    else sessionStorage.removeItem(pendingKey);
    return true;
  } catch {
    return false;
  }
}

export function PlatformAI({ onCreate }: { onCreate: (work: Work) => void }) {
  if (!enabled) return null;
  return <PlatformPanel onCreate={onCreate} />;
}

function PlatformPanel({ onCreate }: { onCreate: (work: Work) => void }) {
  const [open, setOpen] = useState(false);
  const [quota, setQuota] = useState<Quota>();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selected, setSelected] = useState("");
  const [prompt, setPrompt] = useState("");
  const [confirmed, setConfirmed] = useState<number>();
  const [pending, setPending] = useState(pendingRead);
  const [busy, setBusy] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [notice, setNotice] = useState("");
  const [signedOut, setSignedOut] = useState(false);
  const [converting, setConverting] = useState(false);
  const [brokenAsset, setBrokenAsset] = useState("");
  const controls = useId();
  const lock = useRef(false);
  const refreshVersion = useRef(0);
  const conversion = useRef<Runner>(undefined);
  const current = jobs.find((j) => j.id === selected) ?? jobs[0];
  const asset =
    current?.status === "succeeded" ? safeAsset(current.assetUrl) : undefined;
  const active = jobs.some(
    (j) => j.status === "queued" || j.status === "running",
  );

  async function refresh(signal?: AbortSignal) {
    const version = ++refreshVersion.current;
    const stillCurrent = () =>
      !signal?.aborted && refreshVersion.current === version;
    try {
      const next = await platformSnapshot(signal);
      if (!stillCurrent()) return;
      setQuota(next.quota);
      setJobs(next.jobs);
      setSignedOut(false);
      setConnectError("");
    } catch (e) {
      if (!stillCurrent()) return;
      const noSession =
        e instanceof PlatformError && [401, 403].includes(e.status);
      setSignedOut(noSession);
      if (noSession) {
        setQuota(undefined);
        setJobs([]);
      }
      setConnectError(
        noSession
          ? "尚未连接平台测试会话。"
          : "暂时无法刷新账单和任务，请稍后刷新。",
      );
    }
  }

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void refresh(abort.signal);
    return () => abort.abort();
  }, [open]);
  useEffect(() => {
    if (!open || !active) return;
    const abort = new AbortController();
    const timer = window.setInterval(() => {
      if (!lock.current && document.visibilityState === "visible")
        void refresh(abort.signal);
    }, 2500);
    return () => {
      abort.abort();
      window.clearInterval(timer);
    };
  }, [open, active]);
  useEffect(
    () => () => {
      conversion.current?.dispose();
      conversion.current = undefined;
    },
    [],
  );

  async function connect() {
    if (lock.current || !loopback || pendingRead()) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      await devSession();
      await refresh();
    } catch {
      setNotice("未能创建本机测试会话。请确认平台测试服务已启用。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function forgetExpiredRequest() {
    if (!signedOut || !pendingWrite(undefined)) return;
    setPrompt(pending?.prompt ?? "");
    setPending(undefined);
    setNotice("旧任务没有确认；已放弃在本机继续重试，新会话不会恢复该任务。");
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    if (lock.current || !quota || signedOut) return;
    const saved = pendingRead();
    if (pending && !saved) {
      setNotice("待确认的请求记录不可用。请先刷新任务，避免重复提交。");
      return;
    }
    const newPrompt = prompt.trim();
    if (
      !saved &&
      (!newPrompt ||
        quota.price !== confirmed ||
        quota.available < quota.price ||
        connectError)
    )
      return;
    const request = saved ?? { id: crypto.randomUUID(), prompt: newPrompt };
    if (!pendingWrite(request)) {
      setNotice("浏览器不能保存请求编号，已停止发送以避免重复扣点。");
      return;
    }
    lock.current = true;
    setBusy(true);
    setPending(request);
    setConfirmed(undefined);
    setNotice("");
    try {
      const accepted = await submitPlatformJob(request.prompt, request.id);
      pendingWrite(undefined);
      setPending(undefined);
      setPrompt("");
      setSelected(accepted.id);
      setJobs((prev) => [
        accepted,
        ...prev.filter((j) => j.id !== accepted.id),
      ]);
      await refresh();
    } catch (err) {
      const insufficient =
        err instanceof PlatformError &&
        (err.status === 402 || err.code === "quota_insufficient");
      if (
        err instanceof PlatformError &&
        ([400, 413, 415, 422].includes(err.status) || insufficient)
      ) {
        pendingWrite(undefined);
        setPending(undefined);
        setPrompt(request.prompt);
        setNotice(
          insufficient
            ? "点数不足，未创建任务。"
            : "输入未通过校验，未创建任务。",
        );
      } else {
        setNotice(
          "未确认是否收到。请刷新记录或使用同一请求重试，不会主动发起第二笔任务。",
        );
      }
      await refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function useArtwork(source: string, title: string) {
    if (conversion.current) return;
    const runner = new Runner();
    conversion.current = runner;
    setNotice("");
    setConverting(true);
    try {
      const cfg = { ...config(64), max: 16, mini: false };
      const [result, refUrl] = await Promise.all([
        runner.run(source, cfg),
        reference(source, cfg).catch(() => undefined),
      ]);
      if (conversion.current !== runner) return;
      const grid = result.grids[7];
      if (!grid?.some((color) => color >= 0)) throw new Error("Empty chart");
      const work = createWork(title.slice(0, 50), cfg, grid, "AI 创作");
      work.mode = 7;
      if (refUrl) {
        work.ref = refUrl;
        work.layer = { ...layer(), visible: false };
      }
      onCreate(work);
    } catch {
      if (conversion.current === runner)
        setNotice("没能把图片转成图纸，原图和任务记录仍保留。");
    } finally {
      runner.dispose();
      if (conversion.current === runner) {
        conversion.current = undefined;
        setConverting(false);
      }
    }
  }

  const canConfirm = !!quota && quota.available >= quota.price && !connectError;
  return (
    <section className="platformAI5" aria-label="平台生成测试">
      <button
        type="button"
        className="line5"
        aria-expanded={open}
        aria-controls={controls}
        onClick={() => setOpen((v) => !v)}
      >
        平台生成 · 测试点数
      </button>
      <div id={controls} hidden={!open}>
        {open && (
          <>
            <p>
              独立于本机创作。仅将此处填写的提示词提交给平台，不上传参考图或对话记录。测试点数不是真金付款。
            </p>
            {quota && (
              <dl aria-label="测试点数" className="platformQuota5">
                <div>
                  <dt>可用</dt>
                  <dd>{quota.available}</dd>
                </div>
                <div>
                  <dt>预占</dt>
                  <dd>{quota.held}</dd>
                </div>
                <div>
                  <dt>已用</dt>
                  <dd>{quota.spent}</dd>
                </div>
                <div>
                  <dt>每次生成</dt>
                  <dd>{quota.price} 点</dd>
                </div>
              </dl>
            )}
            {connectError && <p role="status">{connectError}</p>}
            <div className="platformActions5">
              {loopback && signedOut && pending && (
                <button
                  className="line5"
                  type="button"
                  disabled={busy}
                  onClick={forgetExpiredRequest}
                >
                  放弃重试旧会话的请求
                </button>
              )}
              {loopback && signedOut && !pending && (
                <button
                  className="line5"
                  type="button"
                  disabled={busy}
                  onClick={() => void connect()}
                >
                  开启本机测试会话
                </button>
              )}
              <button
                className="line5"
                type="button"
                disabled={busy}
                onClick={() => void refresh()}
              >
                刷新点数和任务
              </button>
            </div>
            {quota && (
              <form onSubmit={send}>
                <label htmlFor={controls + "-prompt"}>平台生成提示词</label>
                <textarea
                  id={controls + "-prompt"}
                  rows={2}
                  maxLength={600}
                  placeholder="例如：适合做成拼豆挂件的橘猫"
                  value={pending?.prompt ?? prompt}
                  readOnly={!!pending || busy}
                  onChange={(event) => {
                    setPrompt(event.currentTarget.value);
                    setConfirmed(undefined);
                  }}
                />
                {pending ? (
                  <button className="line5" type="submit" disabled={busy}>
                    重试同一请求
                  </button>
                ) : (
                  <div className="platformActions5">
                    <label>
                      <input
                        type="checkbox"
                        disabled={!canConfirm || busy}
                        checked={confirmed === quota.price}
                        onChange={(e) =>
                          setConfirmed(
                            e.currentTarget.checked ? quota.price : undefined,
                          )
                        }
                      />{" "}
                      同意预占 {quota.price} 测试点数；生成成功后扣除
                    </label>
                    <button
                      className="solid5"
                      type="submit"
                      disabled={
                        busy ||
                        !prompt.trim() ||
                        !canConfirm ||
                        confirmed !== quota.price
                      }
                    >
                      确认生成 · {quota.price} 点
                    </button>
                  </div>
                )}
              </form>
            )}
            {notice && <p role="status">{notice}</p>}
            {jobs.length > 0 && (
              <div className="platformJobs5">
                <div>
                  <h3>平台任务</h3>
                  <ul aria-label="平台任务">
                    {jobs.map((j) => (
                      <li key={j.id}>
                        <button
                          type="button"
                          className="line5"
                          aria-pressed={current?.id === j.id}
                          onClick={() => setSelected(j.id)}
                        >
                          <span>{j.prompt}</span>
                          <small>{statusText[j.status]}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
                {current && (
                  <div
                    className="platformPreview5"
                    role="region"
                    aria-label="平台作品预览"
                  >
                    <h3>作品预览</h3>
                    <p aria-live="polite">{statusText[current.status]}</p>
                    {current.status === "unknown" && (
                      <p>服务还未确认结果。请刷新任务，不要重复生成。</p>
                    )}
                    {current.status === "failed" && (
                      <p>未生成图片。返还情况请查看点数记录。</p>
                    )}
                    {asset && brokenAsset !== asset ? (
                      <>
                        <img
                          src={asset}
                          alt="平台生成的作品"
                          onError={() => setBrokenAsset(asset)}
                        />
                        <button
                          className="solid5"
                          type="button"
                          disabled={converting}
                          onClick={() => void useArtwork(asset, current.prompt)}
                        >
                          {converting ? "本机转图中…" : "转为图纸并打开编辑器"}
                        </button>
                      </>
                    ) : current.status === "succeeded" ? (
                      <p>暂时无法显示作品图片。</p>
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
