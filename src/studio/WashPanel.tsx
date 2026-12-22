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

import { useEffect, useMemo, useRef, useState } from "react";
import { ImagePlus, Sparkles, Wand2, X } from "lucide-react";
import { Runner, load, type Config } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import {
  pickWash,
  scoreWashCandidate,
  washNeedsWork,
  washPlans,
  washSummary,
  type WashCandidate,
} from "../algorithm/wash";
import {
  autoTrimSubjectFrame,
  evaluateCraftScore,
} from "../algorithm/craft-harness";
import { stats } from "../render/render";
import { Preview, pickFile } from "./common";
import { imageFile } from "./model";

export type WashResult = {
  before: number[];
  after: number[];
  afterCfg: Config;
  afterMode: number;
  trimmed: boolean;
  beforeScore: ReturnType<typeof evaluateCraftScore>;
  afterScore: ReturnType<typeof evaluateCraftScore>;
  planLabel: string;
  summary: string;
  // Every candidate, so the UI can offer the runner-up without re-running.
  candidates: Array<WashCandidate & { cfg: Config }>;
};

export function WashPanel({
  image,
  size,
  isPendant,
  onImage,
  onAccept,
  busy,
}: {
  // The uploaded source, as a data URL. Owned by the parent so the AI-restyle
  // mode can share it.
  image: string;
  size: number;
  isPendant: boolean;
  onImage: (data: string, name: string) => void;
  // "Enter the editor with this grid."
  onAccept: (grid: number[], ms: number, cfg: Config, mode: number) => void;
  busy: boolean;
}) {
  const [name, setName] = useState("");
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<WashResult | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [choice, setChoice] = useState<"after" | "before">("after");
  const attempt = useRef(0);
  const runner = useRef<Runner | null>(null);

  // Any change to the source or the grid invalidates the wash: the scores were
  // measured on a different reading.
  useEffect(() => {
    attempt.current++;
    setResult(null);
    setFailure("");
    setChoice("after");
  }, [image, size, isPendant]);

  useEffect(
    () => () => {
      runner.current?.dispose();
      runner.current = null;
    },
    [],
  );

  const base = useMemo<Config>(() => {
    const w = size;
    return {
      w,
      h: w,
      max: isPendant ? 8 : 16,
      ink: 65,
      remove: true,
      outline: true,
      shadows: true,
      mini: isPendant,
      frame: { zoom: 1, x: 0.5, y: 0.5 },
    };
  }, [size, isPendant]);

  async function adopt(file: File) {
    const id = attempt.current;
    try {
      const data = await imageFile(file);
      if (id !== attempt.current) return;
      setFailure("");
      setName(file.name);
      onImage(data, file.name);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "读取图片失败");
    }
  }

  function choose() {
    pickFile(adopt, setFailure);
  }

  async function run() {
    if (!image || running) return;
    const id = attempt.current;
    setRunning(true);
    setFailure("");
    const started = performance.now();
    const engine = new Runner();
    runner.current = engine;
    try {
      // 1. Decode a bounded working raster to compute auto-trim framing and
      // detect whether the input is a pseudo-pixel image needing walk-cut snap.
      const decoded = await load(image);
      if (id !== attempt.current) return;
      const probeScale = Math.min(
        1,
        512 /
          Math.max(
            1,
            decoded.naturalWidth || decoded.width,
            decoded.naturalHeight || decoded.height,
          ),
      );
      const pw = Math.max(
        1,
        Math.round((decoded.naturalWidth || decoded.width) * probeScale),
      );
      const ph = Math.max(
        1,
        Math.round((decoded.naturalHeight || decoded.height) * probeScale),
      );
      const probeCanvas = document.createElement("canvas");
      probeCanvas.width = pw;
      probeCanvas.height = ph;
      const probeCtx = probeCanvas.getContext("2d", {
        willReadFrequently: true,
      });
      const trim = probeCtx
        ? (() => {
            probeCtx.drawImage(decoded, 0, 0, pw, ph);
            const rgba = probeCtx.getImageData(0, 0, pw, ph).data;
            return autoTrimSubjectFrame(rgba, pw, ph, base.w, base.h);
          })()
        : {
            trimmed: false,
            occupancyBefore: 1,
            frame: base.frame,
            detectedGrid: undefined,
          };

      // The "before" reading is the mode-7 conversion with the plainest possible
      // config (untrimmed full frame, zero extra tolerance).
      const plain: Config = { ...base, bgTolerance: 0, minBeads: 0, max: 64 };
      const plainRun = await engine.run(image, plain);
      if (id !== attempt.current) return;
      const before = plainRun.grids[7] ?? [];
      if (!before.length) throw Error("没有得到图纸");

      // Run each plan with the auto-trimmed frame (and grid snap if pseudo-pixel detected).
      const candidates: Array<WashCandidate & { cfg: Config }> = [];
      for (const plan of washPlans({ mini: isPendant })) {
        const cfg: Config = {
          ...base,
          frame: trim.frame,
          snap: trim.detectedGrid ? true : plan.patch.snap,
          ...plan.patch,
        };
        if (plan.patch.max !== undefined) cfg.max = plan.patch.max;
        const out = await engine.run(image, cfg);
        if (id !== attempt.current) return;
        const raw = out.grids[plan.mode] ?? [];
        if (!raw.length) continue;
        const grid =
          isPendant && plan.mode === 9 ? connectShort(raw, cfg.w, []) : raw;
        candidates.push({
          ...scoreWashCandidate(plan, grid, cfg.w, cfg.h, {
            isPendant,
            removeBg: true,
          }),
          cfg,
        });
      }
      if (id !== attempt.current) return;
      if (!candidates.length) throw Error("所有洗图方案都没能生成图纸");

      const picked = pickWash(candidates);
      const best =
        candidates.find((c) => c.plan.id === picked?.plan.id) ?? candidates[0];
      const beforeScore = evaluateCraftScore(before, base.w, base.h, {
        isPendant,
        removeBg: true,
      });
      setResult({
        before,
        after: best.grid,
        afterCfg: best.cfg,
        afterMode: best.plan.mode,
        trimmed: trim.trimmed,
        beforeScore,
        afterScore: best.score,
        planLabel: best.plan.label,
        summary: washSummary(beforeScore, best.score),
        candidates,
      });
      setElapsed(Math.round(performance.now() - started));
      setChoice("after");
    } catch (e) {
      if (id === attempt.current)
        setFailure(
          e instanceof Error ? e.message : "本机洗图失败，请换一张图片",
        );
    } finally {
      if (id === attempt.current) {
        setRunning(false);
        runner.current = null;
        engine.dispose();
      }
    }
  }

  function usePlan(index: number) {
    if (!result) return;
    const candidate = result.candidates[index];
    if (!candidate) return;
    setResult({
      ...result,
      after: candidate.grid,
      afterCfg: candidate.cfg,
      afterMode: candidate.plan.mode,
      afterScore: candidate.score,
      planLabel: candidate.plan.label,
      summary: washSummary(result.beforeScore, candidate.score),
    });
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
          disabled={running || busy}
          onClick={choose}
        >
          <ImagePlus /> {image ? "更换图片" : "选择图片"}
        </button>
      </div>
      {name && image && (
        <span className="aiRef5">
          <img src={image} alt="" />
          <span>{name}</span>
          <button
            type="button"
            aria-label="移除待洗图片"
            disabled={running}
            onClick={() => {
              attempt.current++;
              setName("");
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
          disabled={running || busy}
          onClick={choose}
        >
          <ImagePlus /> 选择本机图片开始洗图
        </button>
      )}
      {image && (
        <button
          type="button"
          className="solid5"
          disabled={running || busy}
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
                {shown && <Preview g={shown} w={size} />}
              </div>
              <figcaption>
                {choice === "after" ? result.planLabel : "普通直转"} · {size} ×{" "}
                {size} 格 · {colours} 色 · {beads} 颗豆
              </figcaption>
            </figure>
          </div>
          <p className="washSummary5" role="status">
            {result.summary}
            {elapsed ? ` · 本机用时 ${elapsed} ms` : ""}
          </p>
          <div className="washPlans5" role="group" aria-label="洗图方案">
            {result.candidates.map((candidate, i) => (
              <button
                key={candidate.plan.id}
                type="button"
                aria-pressed={i === bestIndex}
                onClick={() => usePlan(i)}
                title={candidate.plan.note}
              >
                <Preview g={candidate.grid} w={size} />
                <span>
                  {candidate.plan.label} · {candidate.score.total}
                </span>
              </button>
            ))}
          </div>
          {washNeedsWork(result.afterScore) && (
            <p className="aiMessage5">
              这张图纸的可拼性只有 {result.afterScore.total}{" "}
              分，结构问题本机改不动。 可以换「照片萌化重构」让模型重画轮廓。
            </p>
          )}
          <button
            type="button"
            className="solid5"
            disabled={running || busy || !result.after.some((n) => n >= 0)}
            onClick={() =>
              onAccept(result.after, elapsed, result.afterCfg, result.afterMode)
            }
          >
            进入像素编辑
          </button>
        </>
      )}
    </section>
  );
}
