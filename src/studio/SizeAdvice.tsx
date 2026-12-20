import { useEffect, useRef, useState } from "react";
import { Runner, type Config } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import { structure } from "../algorithm/structure";
import {
  chartComparison,
  chooseSize,
  sizeTrials,
  type Dimensions,
  type SizedChart,
} from "../algorithm/size-advice";
import { colors } from "../render/render";
import { Preview } from "./common";
import "./size-advice.css";

type Analysis = ReturnType<typeof chooseSize>;
const compare = chartComparison(colors);
const percent = (x: number) => Math.round(x * 100) + "%";
export function SizeAdvice({
  src,
  cfg,
  mode,
  join,
  apply,
}: {
  src: string;
  cfg: Config;
  mode: number;
  join: boolean;
  apply: (dims: Dimensions) => void;
}) {
  const [job, setJob] = useState<{
    kind: "busy" | "error" | "result";
    analysis?: Analysis;
    progress?: number;
  } | null>(null);
  const [wantSinglePiece, setWantSinglePiece] = useState(false);
  const singlePiece = !!cfg.mini && wantSinglePiece;
  const runner = useRef<Runner | null>(null);
  useEffect(() => {
    setJob(null);
    return () => {
      runner.current?.dispose();
      runner.current = null;
    };
  }, [src, cfg, mode, join, singlePiece]);
  function cancel() {
    const active = runner.current;
    runner.current = null;
    active?.dispose();
    setJob(null);
  }
  async function run() {
    if (runner.current || !src) return;
    const engine = new Runner();
    runner.current = engine;
    setJob({ kind: "busy", progress: 0 });
    try {
      const { sizes, reference } = sizeTrials(cfg, !!cfg.mini);
      const ref = await engine.run(src, { ...cfg, ...reference, mini: false });
      if (runner.current !== engine) return;
      const measure = compare({ ...reference, grid: ref.grids[7] });
      if (!measure || !sizes.length) {
        setJob({ kind: "result", analysis: null });
        return;
      }
      const scored: SizedChart[] = [];
      for (const [i, size] of sizes.entries()) {
        const res = await engine.run(src, { ...cfg, ...size });
        if (runner.current !== engine) return;
        const output = res.grids[mode] ?? res.grids[7];
        if (!output) throw Error("missing output");
        const grid =
          cfg.mini && mode === 9 && join
            ? connectShort(output, size.w, [])
            : output;
        const chart = { ...size, grid };
        scored.push({ ...chart, metrics: measure(chart) });
        setJob({ kind: "busy", progress: i + 1 });
      }
      setJob({ kind: "result", analysis: chooseSize(scored, { singlePiece }) });
    } catch {
      if (runner.current === engine) setJob({ kind: "error" });
    } finally {
      if (runner.current === engine) {
        runner.current = null;
        engine.dispose();
      }
    }
  }
  const a = job?.analysis;
  let options: { label: string; trial: SizedChart }[] = [];
  if (a) {
    options = [
      ...(a.recommended
        ? [
            {
              label: a.meetsFloor ? "推荐平衡" : "相对最好",
              trial: a.recommended,
            },
          ]
        : []),
      ...(a.compact === a.recommended
        ? []
        : [{ label: "更紧凑", trial: a.compact }]),
      ...(a.detail === a.recommended || a.detail === a.compact
        ? []
        : [{ label: "细节优先", trial: a.detail }]),
    ];
  }
  return (
    <section className="sizeAdvice5" aria-label="尺寸推荐">
      {cfg.mini && (
        <label>
          <input
            type="checkbox"
            checked={singlePiece}
            onChange={(e) => setWantSinglePiece(e.target.checked)}
          />{" "}
          只推荐一体挂件尺寸
        </label>
      )}
      <button
        type="button"
        aria-busy={job?.kind === "busy"}
        disabled={job?.kind === "busy"}
        onClick={() => void run()}
      >
        {job?.kind === "result" ? "重新比较尺寸" : "比较推荐尺寸"}
      </button>
      {job?.kind === "busy" && (
        <>
          <span role="status">
            {job.progress
              ? "已比较 " + job.progress + " 个尺寸"
              : "正在生成本机参考图纸"}
          </span>
          <button type="button" onClick={cancel}>
            取消尺寸比较
          </button>
        </>
      )}
      {job?.kind === "error" && (
        <p role="status">
          暂时无法比较，当前图纸不受影响。可以重试或直接选尺寸。
        </p>
      )}
      {job?.kind === "result" && !a && (
        <p role="status">
          这个取景没有可比较的主体。可以调整取景，或关闭去白底再试。
        </p>
      )}
      {a && (
        <>
          <p role="status">
            {!a.recommended
              ? "没有保持一体的尺寸，需手动修补或按多片制作；以下仅供比较。"
              : a.meetsFloor
                ? "尺寸对比完成。"
                : "没有尺寸达到预设保留阈值，建议并排核对或调整取景。"}
            以同取景、同色数的较大图纸为参考。
          </p>
          {options.map(({ label, trial }) => {
            const risk = cfg.mini ? structure(trial.grid, trial.w) : null;
            const selected = cfg.w === trial.w && cfg.h === trial.h;
            return (
              <div className="sizeOption5" key={trial.w + "x" + trial.h}>
                <strong>
                  {label} · {trial.w} × {trial.h} 格
                </strong>
                <div className="sizeThumb5" aria-hidden="true">
                  <Preview g={trial.grid} w={trial.w} />
                </div>
                <small>
                  {trial.metrics.beads} 颗 · 轮廓一致{" "}
                  {percent(trial.metrics.silhouette)}
                  {trial.metrics.details !== null
                    ? " · 高对比细节一致 " + percent(trial.metrics.details)
                    : ""}
                </small>
                {risk && (
                  <small>
                    {risk.parts.length} 块
                    {singlePiece && risk.parts.length > 1 ? "（需修补）" : ""}
                    {" · "}
                    {risk.weak.length} 处细连接（需试拼）
                  </small>
                )}
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => apply({ w: trial.w, h: trial.h })}
                >
                  {selected
                    ? "已用 " + trial.w + " × " + trial.h
                    : "使用 " + trial.w + " × " + trial.h}
                </button>
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}
