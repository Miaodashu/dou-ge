// Mode A: the local wash. Free, instant, no model call.
//
// This component exists because the AI Studio was built around a chat box --
// "describe a chart, get candidates" -- while the thing people actually do is
// arrive with an image and need it to survive conversion. A chat box is the wrong
// shape for that: there is nothing to describe, only something to fix.
//
// So this panel takes a picture and shows two things side by side: what the plain
// conversion produces, and what the best of four wash plans produces. The user
// does not have to judge conversion quality by eye -- `washPlans`/`pickWash` score
// every candidate on five buildability axes and the winner is chosen for them.
//
// Everything here runs on the main thread in a `Runner` worker. No network.

import { useEffect, useRef, useState } from "react";
import { ImagePlus, Sparkles, Wand2, X } from "lucide-react";
import type { Config } from "../algorithm/runner";
import { washNeedsWork } from "../algorithm/wash";
import { stats } from "../render/render";
import { Preview, pickFile } from "./common";
import { imageFile } from "./model";
import {
  WashCancelledError,
  applyWashCandidate,
  runWashPipeline,
  type WashPipelineResult,
} from "./wash-runner";

export type WashResult = WashPipelineResult;

export function WashPanel({
  image,
  name,
  size,
  maxColors,
  allowed,
  isPendant,
  ready,
  onImage,
  onAccept,
  onSwitchRestyle,
  onOpenSpell,
  onTarget,
  busy,
  onBusyChange,
  result: controlledResult,
  onResult,
}: {
  // The uploaded source, as a data URL. Owned by the parent so the AI-restyle
  // mode can share it.
  image: string;
  // The file name is owned by the parent too, so switching tabs and coming back
  // does not lose the label or the remove button.
  name: string;
  size: number;
  maxColors: number;
  allowed?: number[];
  isPendant: boolean;
  ready: boolean;
  onImage: (data: string, name: string) => void;
  // "Enter the editor with this grid."
  onAccept: (grid: number[], ms: number, cfg: Config, mode: number) => void;
  // Hand the already-uploaded photo to Mode B without a second upload/network.
  onSwitchRestyle?: (image: string, name: string) => void;
  onOpenSpell?: () => void;
  onTarget?: (target: "pendant" | "pattern") => void;
  busy: boolean;
  onBusyChange?: (busy: boolean) => void;
  // Controlled result so the parent can mirror the same wash on its large stage.
  result?: WashResult | null;
  onResult?: (result: WashResult | null) => void;
}) {
  const [running, setRunning] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [failure, setFailure] = useState("");
  const [localResult, setLocalResult] = useState<WashResult | null>(null);
  const controlled = onResult !== undefined;
  const result = controlled ? (controlledResult ?? null) : localResult;
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  function applyResult(next: WashResult | null) {
    if (onResultRef.current) onResultRef.current(next);
    else setLocalResult(next);
  }
  const [choice, setChoice] = useState<"after" | "before">("after");
  const attempt = useRef(0);
  const pickSeq = useRef(0);
  const mountedRef = useRef(true);
  const taskRef = useRef<AbortController | null>(null);
  const allowedKey = allowed?.join(",") ?? "";

  useEffect(() => {
    onBusyChange?.(running || adopting);
    return () => onBusyChange?.(false);
  }, [running, adopting, onBusyChange]);

  // Any change to the source or the grid invalidates the wash: the scores were
  // measured on a different reading. Abort the running pipeline too so the
  // running flag can never stick after a mid-wash parameter change.
  useEffect(() => {
    attempt.current++;
    taskRef.current?.abort();
    taskRef.current = null;
    setRunning(false);
    applyResult(null);
    setFailure("");
    setChoice("after");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [image, size, maxColors, isPendant, allowedKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attempt.current++;
      pickSeq.current++;
      taskRef.current?.abort();
      taskRef.current = null;
    };
  }, []);

  async function adopt(file: File, seq: number) {
    setAdopting(true);
    try {
      const data = await imageFile(file);
      if (!mountedRef.current || seq !== pickSeq.current) return;
      setFailure("");
      onImage(data, file.name);
    } catch (e) {
      if (mountedRef.current && seq === pickSeq.current)
        setFailure(e instanceof Error ? e.message : "读取图片失败");
    } finally {
      if (mountedRef.current && seq === pickSeq.current) setAdopting(false);
    }
  }

  function choose() {
    if (!ready || running || busy || adopting) return;
    // Allocate the sequence before the picker opens: if the panel unmounts or
    // the user picks again while this dialog is still open, a late onchange
    // callback is dropped at the entry instead of landing in a wrong session.
    const seq = ++pickSeq.current;
    pickFile(
      (file) => {
        if (!mountedRef.current || seq !== pickSeq.current)
          return Promise.resolve();
        return adopt(file, seq);
      },
      (err) => {
        if (mountedRef.current && seq === pickSeq.current) setFailure(err);
      },
    );
  }

  async function run() {
    if (!image || running) return;
    const id = ++attempt.current;
    const ctrl = new AbortController();
    taskRef.current = ctrl;
    setRunning(true);
    setFailure("");
    try {
      const next = await runWashPipeline({
        beforeSource: image,
        afterSource: image,
        size,
        maxColors,
        allowed,
        isPendant,
        signal: ctrl.signal,
        isCancelled: () => id !== attempt.current,
      });
      if (id !== attempt.current) return;
      applyResult(next);
      setChoice("after");
    } catch (e) {
      if (id === attempt.current && !(e instanceof WashCancelledError))
        setFailure(
          e instanceof Error ? e.message : "本机洗图失败，请换一张图片",
        );
    } finally {
      if (taskRef.current === ctrl) {
        taskRef.current = null;
        setRunning(false);
      }
    }
  }

  function usePlan(index: number) {
    if (!result) return;
    const candidate = result.candidates[index];
    if (!candidate) return;
    applyResult(applyWashCandidate(result, index));
    setChoice("after");
  }

  const shown = choice === "after" ? result?.after : result?.before;
  const shownScore =
    choice === "after" ? result?.afterScore : result?.beforeScore;
  const colours = shown ? stats(shown).length : 0;
  const beads = shown ? shown.filter((n) => n >= 0).length : 0;
  const bestIndex = result
    ? result.candidates.findIndex((c) => c.grid === result.after)
    : -1;

  return (
    <section className="wash5" aria-label="本机洗图">
      <div className="washHead5">
        <div>
          <span className="aiKicker5">
            <Sparkles size={14} /> 免费 · 本机运算
          </span>
          <h3>伪像素 / 网图极速洗图</h3>
          <p>
            上传待转换的图片。豆格会跑四组参数，按可拼性自动挑最干净的一组图纸给你。
          </p>
        </div>
        <button
          type="button"
          className="line5"
          disabled={!ready || running || busy || adopting}
          onClick={choose}
        >
          <ImagePlus /> {image ? "更换图片" : "选择图片"}
        </button>
      </div>
      {onTarget && (
        <div className="aiInputHead5">
          <div role="group" aria-label="作品用途">
            {(["pendant", "pattern"] as const).map((target) => (
              <button
                key={target}
                type="button"
                disabled={running || busy || adopting}
                aria-pressed={isPendant === (target === "pendant")}
                onClick={() => onTarget(target)}
              >
                {target === "pendant" ? "小挂件" : "普通图纸"}
              </button>
            ))}
          </div>
        </div>
      )}
      {onOpenSpell && (
        <button
          type="button"
          className="line5"
          disabled={running || busy || adopting}
          onClick={onOpenSpell}
        >
          还没有图？打开豆包 / 即梦拼豆生图咒语锦囊
        </button>
      )}
      {image && (
        <span className="aiRef5">
          <img src={image} alt="" />
          <span>{name || "已选图片"}</span>
          <button
            type="button"
            aria-label="移除待洗图片"
            disabled={running || busy}
            onClick={() => {
              attempt.current++;
              pickSeq.current++;
              taskRef.current?.abort();
              taskRef.current = null;
              setAdopting(false);
              setRunning(false);
              onImage("", "");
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
          disabled={!ready || running || busy || adopting}
          onClick={choose}
        >
          <ImagePlus /> 选择本机图片开始洗图
        </button>
      )}
      {image && (
        <button
          type="button"
          className="solid5"
          disabled={!ready || running || busy}
          onClick={() => void run()}
          aria-busy={running}
        >
          <Wand2 />{" "}
          {running ? "正在比较四组方案…" : result ? "重新洗图" : "开始洗图"}
        </button>
      )}
      {failure && (
        <p role="alert" className="aiNotice5">
          {failure}
        </p>
      )}
      {running && (
        <p role="status" className="aiMessage5">
          本机运行，不调用模型。
        </p>
      )}
      {result && (
        <>
          <div className="washCompare5">
            <div
              className="aiViewToggle5"
              role="group"
              aria-label="洗图前后对比"
            >
              <button
                aria-pressed={choice === "before"}
                onClick={() => setChoice("before")}
              >
                洗图前
              </button>
              <button
                aria-pressed={choice === "after"}
                onClick={() => setChoice("after")}
              >
                洗图后
              </button>
            </div>
            <figure aria-label="洗图结果预览">
              <div
                role="img"
                aria-label={choice === "after" ? "洗图后图纸" : "洗图前图纸"}
              >
                {shown && <Preview g={shown} w={result.afterCfg.w} />}
              </div>
              <figcaption>
                {choice === "after" ? result.planLabel : "普通直转"} ·{" "}
                {result.afterCfg.w} × {result.afterCfg.h} 格 · {colours} 色 ·{" "}
                {beads} 颗豆
              </figcaption>
            </figure>
          </div>
          <p className="washSummary5" role="status">
            {result.summary}
            {result.elapsed ? ` · 本机用时 ${result.elapsed} ms` : ""}
          </p>
          <div className="washPlans5" role="group" aria-label="洗图方案">
            {result.candidates.map((candidate, i) => (
              <button
                key={candidate.plan.id}
                type="button"
                disabled={running || busy}
                aria-pressed={i === bestIndex}
                onClick={() => usePlan(i)}
                title={candidate.plan.note}
              >
                <Preview g={candidate.grid} w={candidate.cfg.w} />
                <span>
                  {candidate.plan.label} · {candidate.score.total}
                </span>
              </button>
            ))}
          </div>
          {washNeedsWork(result.afterScore) && (
            <div className="washNeeds5">
              <p className="aiMessage5">
                这张图纸的可拼性只有 {result.afterScore.total}{" "}
                分，结构问题本机改不动。 可以换「照片萌化重构」让模型重画轮廓。
              </p>
              {onSwitchRestyle && (
                <button
                  type="button"
                  className="line5"
                  disabled={running || busy}
                  onClick={() =>
                    onSwitchRestyle(image, name || "待重构照片")
                  }
                >
                  换照片萌化重构
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            className="solid5"
            disabled={running || busy || !result.after.some((n) => n >= 0)}
            onClick={() =>
              onAccept(
                result.after,
                result.elapsed,
                result.afterCfg,
                result.afterMode,
              )
            }
          >
            进入像素编辑
          </button>
        </>
      )}
    </section>
  );
}
