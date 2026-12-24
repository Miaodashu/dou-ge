// Mode B: controlled Img2Img restyle.
//
// The user brings a photo, picks one of three fixed reconstruction cards, and
// optionally types one line of "keep this" (a collar, an ear marking). The
// model returns a flat redraw; this panel then hands it to the same local wash
// pipeline as Mode A so the final grid is auto-trimmed and CraftScore-picked.
//
// Reference photos stay in React state only. They are sent to the configured
// provider when the user confirms, and never written to IndexedDB or storage.

import { useEffect, useRef, useState } from "react";
import { ImagePlus, Sparkles, Wand2, X } from "lucide-react";
import { callAI, canConfigureAI, currentAIService } from "./AI";
import { Popup, pickFile } from "./common";
import { demoRestyleCandidate } from "./ai-demo";
import {
  EXTERNAL_SPELLS,
  RESTYLE_CARDS,
  externalSpell,
  restyleCard,
  type PromptDialect,
  type RestyleCardId,
  type SpellTarget,
} from "./prompt-registry";
import {
  WashCancelledError,
  chooseRestyleDialect,
  normalizeModelImage,
  prepareRestyleDataUrl,
  prepareRestyleImage,
  restylePipelineKey,
  runWashPipeline,
  type WashPipelineResult,
} from "./wash-runner";

type ServiceInfo = {
  connected: boolean;
  name: string;
  model?: string;
  capabilities: {
    referenceImage: boolean;
    transparentBg: boolean;
    negativePrompt?: boolean;
  };
  epoch: number;
};

export type RestyleOutcome = {
  aiImage: string;
  result: WashPipelineResult;
  cardId: RestyleCardId;
  key: string;
  // Identity of the stocked-palette filter the result was produced with, so a
  // filter toggle triggers the same local recompute as a size change.
  allowedKey?: string;
};

// The paid model redraw, held in the parent so it survives a tab switch (which
// unmounts this panel) until the local landing succeeds. Never persisted.
export type RestyleCachedAi = {
  source: string;
  aiImage: string;
  cardId: RestyleCardId;
};

export function SpellPopup({
  size,
  onSize,
  close,
  disabled = false,
}: {
  size: number;
  onSize?: (n: number) => void;
  close: () => void;
  disabled?: boolean;
}) {
  const [target, setTarget] = useState<SpellTarget>("cartoonify");
  const [copied, setCopied] = useState<"idle" | "copied" | "selected">(
    "idle",
  );
  const textRef = useRef<HTMLTextAreaElement>(null);
  const copySeqRef = useRef(0);
  const text = externalSpell(target, size, size);
  const targets = Object.keys(EXTERNAL_SPELLS) as SpellTarget[];

  useEffect(() => {
    copySeqRef.current++;
    setCopied("idle");
  }, [target, size]);

  async function copy() {
    const seq = ++copySeqRef.current;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    // The scene or grid size may have changed while the clipboard write was
    // pending; a late resolution must not label the new spell as copied.
    if (seq !== copySeqRef.current) return;
    if (!ok) {
      const el = textRef.current;
      if (el) {
        el.focus();
        el.select();
        try {
          ok = document.execCommand?.("copy") ?? false;
        } catch {
          ok = false;
        }
      }
      // The select fallback leaves the prompt ready for a manual copy even when
      // clipboard permission is denied, but we must not claim it was copied.
      if (!ok) {
        setCopied(textRef.current ? "selected" : "idle");
        return;
      }
    }
    setCopied("copied");
  }

  return (
    <Popup title="豆包 / 即梦拼豆生图咒语锦囊" close={close} wide>
      <div className="spell5">
        <div
          className="spellTargets5"
          role="group"
          aria-label="咒语场景"
        >
          {targets.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={target === item}
              onClick={() => setTarget(item)}
            >
              {EXTERNAL_SPELLS[item].label}
            </button>
          ))}
        </div>
        <p>{EXTERNAL_SPELLS[target].blurb}</p>
        {onSize && (
          <div
            className="spellSizes5"
            role="group"
            aria-label="目标格数"
          >
            {[24, 29, 32, 52].map((n) => (
              <button
                key={n}
                type="button"
                disabled={disabled}
                aria-pressed={size === n}
                onClick={() => onSize(n)}
              >
                {n} × {n}
              </button>
            ))}
          </div>
        )}
        <small>
          当前 {size} 列 × {size} 行 · 直接粘贴到豆包 / 即梦并附上照片
        </small>
        <textarea
          ref={textRef}
          readOnly
          rows={8}
          aria-label="拼豆生图咒语"
          value={text}
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          className="solid5"
          onClick={() => void copy()}
        >
          {copied === "copied"
            ? "已复制"
            : copied === "selected"
              ? "已全选，请手动复制"
              : "复制咒语"}
        </button>
      </div>
    </Popup>
  );
}

export function RestylePanel({
  image,
  name,
  cardId,
  note,
  size,
  isPendant,
  maxColors,
  allowed,
  demo,
  service,
  ready,
  busy,
  cachedAi,
  onCachedAi,
  onImage,
  onClearImage,
  onCardId,
  onNote,
  onOpenSpell,
  onBusyChange,
  onTarget,
  onDemo,
  onColors,
  onStart,
  onResult,
}: {
  image: string;
  name: string;
  cardId: RestyleCardId;
  note: string;
  size: number;
  isPendant: boolean;
  maxColors: number;
  allowed?: number[];
  demo: boolean;
  service: ServiceInfo;
  ready: boolean;
  busy: boolean;
  cachedAi: RestyleCachedAi | null;
  onCachedAi: (value: RestyleCachedAi | null) => void;
  onImage: (data: string, name: string) => void;
  onClearImage: () => void;
  onCardId: (id: RestyleCardId) => void;
  onNote: (value: string) => void;
  onOpenSpell: () => void;
  onBusyChange?: (busy: boolean) => void;
  onTarget: (target: "pendant" | "pattern") => void;
  onDemo: (value: boolean) => void;
  onColors: (value: number) => void;
  onStart: () => void;
  onResult: (outcome: RestyleOutcome) => void;
}) {
  const [running, setRunning] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [failure, setFailure] = useState("");
  const [message, setMessage] = useState("");
  const task = useRef<AbortController>(undefined);
  const pickVersion = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    onBusyChange?.(running || preparing);
    return () => onBusyChange?.(false);
  }, [running, preparing, onBusyChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pickVersion.current++;
      task.current?.abort();
    };
  }, []);

  async function adopt(file: File, id: number) {
    setPreparing(true);
    setFailure("");
    setMessage("");
    try {
      const data = await prepareRestyleImage(file);
      if (!mountedRef.current || id !== pickVersion.current) return;
      onImage(data, file.name);
    } catch (e) {
      if (mountedRef.current && id === pickVersion.current)
        setFailure(e instanceof Error ? e.message : "读取图片失败");
    } finally {
      if (mountedRef.current && id === pickVersion.current)
        setPreparing(false);
    }
  }

  function choose() {
    if (!ready || running || busy || preparing) return;
    // Allocate the sequence before the picker opens so a late onchange after
    // unmount (new session / tab switch) is discarded at the entry.
    const id = ++pickVersion.current;
    pickFile(
      (file) => {
        if (!mountedRef.current || id !== pickVersion.current)
          return Promise.resolve();
        return adopt(file, id);
      },
      (err) => {
        if (mountedRef.current && id === pickVersion.current) setFailure(err);
      },
    );
  }

  const controlsLocked = running || busy || preparing || !ready;
  const needsReal = !demo;
  const unsupported =
    needsReal && service.connected && !service.capabilities.referenceImage;
  const disconnected = needsReal && !service.connected;
  const canRun =
    !!image &&
    ready &&
    !running &&
    !preparing &&
    !busy &&
    (!needsReal || (service.connected && service.capabilities.referenceImage));

  function stop() {
    task.current?.abort();
    task.current = undefined;
    setRunning(false);
    setMessage("已停止等待。若请求已发出，服务商仍可能计费。");
  }

  async function land(
    beforeSource: string,
    aiImage: string,
    nextCardId: RestyleCardId,
    ctrl: AbortController,
    doneMessage: string,
    { clearCache }: { clearCache: boolean },
  ) {
    setMessage("正在本机裁边并择优落格…");
    const result = await runWashPipeline({
      beforeSource,
      afterSource: aiImage,
      size,
      maxColors,
      allowed,
      isPendant,
      signal: ctrl.signal,
      isCancelled: () => ctrl.signal.aborted,
    });
    if (ctrl.signal.aborted) return;
    onResult({
      aiImage,
      result,
      cardId: nextCardId,
      key: restylePipelineKey(size, maxColors, isPendant),
    });
    if (clearCache) onCachedAi(null);
    setMessage(doneMessage);
  }

  async function run() {
    if (!image || controlsLocked) return;
    const liveService = currentAIService();
    if (needsReal && !liveService.connected) {
      setFailure("请先连接服务，或切换到本机演示。");
      return;
    }
    if (needsReal && !liveService.capabilities.referenceImage) {
      setFailure(
        "当前模型不支持参考图改绘，请更换支持改绘的模型，或开启本机演示。",
      );
      return;
    }
    if (
      needsReal &&
      !confirm(
        "将把「" +
          (name || "参考照片") +
          "」参考图及「" +
          restyleCard(cardId).title +
          "」重构指令发送给 " +
          liveService.name +
          "，可能计费。确认生成？",
      )
    )
      return;
    const pinnedEpoch = liveService.epoch;
    setRunning(true);
    setFailure("");
    setMessage(demo ? "正在准备本机演示…" : "正在重构照片…");
    onStart();
    const ctrl = new AbortController();
    task.current = ctrl;
    try {
      const card = restyleCard(cardId);
      const dialect: PromptDialect = demo
        ? "affirmative"
        : chooseRestyleDialect(liveService.capabilities.negativePrompt);
      let aiImage: string;
      let beforeImage = image;
      if (demo) {
        aiImage = demoRestyleCandidate(cardId);
      } else {
        // Defence in depth: whichever entry point supplied the photo, the image
        // leaving the browser is always a bounded PNG with EXIF stripped.
        const cleanImage = await prepareRestyleDataUrl(image);
        if (ctrl.signal.aborted) return;
        if (currentAIService().epoch !== pinnedEpoch)
          throw Error("服务连接已变更，请重新确认后再生成");
        beforeImage = cleanImage;
        const built = card.buildPrompts({
          size,
          isPendant,
          keepNote: note,
          dialect,
        });
        const body: Record<string, unknown> = {
          prompt: built.prompt,
          strength: built.strength,
          image: cleanImage,
          confirm: true,
        };
        if (dialect === "split_negative" && built.negativePrompt)
          body.negativePrompt = built.negativePrompt;
        const out = await callAI("generate", body, ctrl.signal, pinnedEpoch);
        if (ctrl.signal.aborted) return;
        aiImage = await normalizeModelImage(out.image);
      }
      if (ctrl.signal.aborted) return;
      // Keep a previously paid redraw cached until this round lands locally, so
      // a later 429 / cancel / epoch error never loses the free local retry.
      // A local demo must never overwrite or clear that paid cache.
      if (!demo) onCachedAi({ source: beforeImage, aiImage, cardId });
      await land(
        beforeImage,
        aiImage,
        cardId,
        ctrl,
        demo
          ? "本机演示重构完成 · 已自动裁边并择优落格"
          : "重构完成 · 已自动裁边并择优落格",
        { clearCache: !demo },
      );
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setFailure(
          e instanceof Error ? e.message : "重构失败，请检查服务后重试。",
        );
        setMessage("");
      } else if (!(e instanceof WashCancelledError)) {
        // stop() already wrote the user-facing "已停止等待" message.
      }
    } finally {
      if (task.current === ctrl) {
        setRunning(false);
        task.current = undefined;
      }
    }
  }

  async function retryLocal() {
    const cache = cachedAi;
    if (!cache || controlsLocked) return;
    setRunning(true);
    setFailure("");
    onStart();
    const ctrl = new AbortController();
    task.current = ctrl;
    try {
      await land(
        cache.source,
        cache.aiImage,
        cache.cardId,
        ctrl,
        "本机落格完成 · 已自动裁边并择优落格",
        { clearCache: true },
      );
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setFailure(
          e instanceof Error ? e.message : "本机落格失败，请检查参数后重试。",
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

  return (
    <section className="wash5 restyle5" aria-label="照片萌化重构">
      <div className="washHead5">
        <div>
          <span className="aiKicker5">
            <Sparkles size={14} /> 受控图生图 · 保留特征
          </span>
          <h3>照片萌化重构</h3>
          <p>
            上传宠物、人像或糊图，选一张风格卡。模型重画成平涂底稿后，豆格自动裁边并择优落格。
          </p>
        </div>
        <button
          type="button"
          className="line5"
          disabled={controlsLocked}
          onClick={choose}
        >
          <ImagePlus /> {image ? "更换照片" : "选择照片"}
        </button>
      </div>
      {preparing && (
        <p role="status" className="aiMessage5">
          正在本机压缩照片并剥离拍摄信息…
        </p>
      )}
      {name && image && (
        <span className="aiRef5">
          <img src={image} alt="" />
          <span>{name}</span>
          <button
            type="button"
            aria-label="移除参考照片"
            disabled={controlsLocked}
            onClick={() => {
              pickVersion.current++;
              setPreparing(false);
              onClearImage();
              setFailure("");
              setMessage("");
            }}
          >
            <X />
          </button>
        </span>
      )}
      {!image && (
        <button
          type="button"
          className="solid5"
          disabled={controlsLocked}
          onClick={choose}
        >
          <ImagePlus /> 选择本机照片开始重构
        </button>
      )}
      <div className="aiInputHead5">
        <div role="group" aria-label="作品用途">
          {(["pendant", "pattern"] as const).map((target) => (
            <button
              key={target}
              type="button"
              disabled={controlsLocked}
              aria-pressed={isPendant === (target === "pendant")}
              onClick={() => onTarget(target)}
            >
              {target === "pendant" ? "小挂件" : "普通图纸"}
            </button>
          ))}
        </div>
        {canConfigureAI && (
          <label>
            <input
              type="checkbox"
              disabled={!service.connected || controlsLocked}
              checked={demo}
              onChange={(e) => {
                onDemo(e.target.checked);
                setFailure("");
                setMessage("");
              }}
            />{" "}
            本机演示
          </label>
        )}
      </div>
      <div
        className="restyleCards5"
        role="group"
        aria-label="萌化风格卡"
      >
        {RESTYLE_CARDS.map((card) => (
          <button
            key={card.id}
            type="button"
            disabled={controlsLocked}
            aria-pressed={cardId === card.id}
            onClick={() => {
              onCardId(card.id);
              onColors(card.recommendedMaxColors);
            }}
          >
            <b>{card.title}</b>
            <small>{card.subtitle}</small>
            <span>
              推荐 {card.recommendedMaxColors} 色 · 重绘力度 {card.strength}
            </span>
          </button>
        ))}
      </div>
      <label className="restyleNote5">
        保留特征备注（可选）
        <input
          aria-label="保留特征备注"
          maxLength={80}
          disabled={controlsLocked}
          placeholder="例如：保留红项圈和左耳白斑"
          value={note}
          onChange={(e) => onNote(e.target.value)}
        />
      </label>
      <button
        type="button"
        className="line5"
        disabled={controlsLocked}
        onClick={onOpenSpell}
      >
        没有 API Key？打开豆包 / 即梦拼豆生图咒语锦囊
      </button>
      {unsupported && (
        <p role="alert" className="aiNotice5">
          当前模型不支持参考图改绘，请更换支持改绘的模型，或开启本机演示。
        </p>
      )}
      {disconnected && canConfigureAI && (
        <p className="aiMessage5">
          请先连接服务，或在上面勾选本机演示。
        </p>
      )}
      {image &&
        (running ? (
          <button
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
            type="button"
            className="solid5"
            disabled={!canRun}
            onClick={() => void run()}
            aria-busy={running}
          >
            <Wand2 /> 开始萌化重构
          </button>
        ))}
      {failure && (
        <p role="alert" className="aiNotice5">
          {failure}
        </p>
      )}
      {cachedAi && !demo && (
        <button
          type="button"
          className="line5"
          disabled={controlsLocked}
          onClick={() => void retryLocal()}
        >
          仅重试本机落格（不重调模型）
        </button>
      )}
      {running && (
        <p role="status" className="aiMessage5">
          {message}
        </p>
      )}
      {!running && message && (
        <p role="status" className="aiMessage5">
          {message}
        </p>
      )}
    </section>
  );
}
