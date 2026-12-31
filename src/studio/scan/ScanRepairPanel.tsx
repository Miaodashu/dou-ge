import { useEffect, useState } from "react";
import { paletteCodes, paletteHex } from "../../algorithm/color";
import type { PipelineClusterItem, PipelineStepState } from "../AI";
import type { RepairOutcome, RepairScope } from "../scan-repair-ai";
import { externalSpell } from "../prompt-registry";
import { BeamAction, BeamPanel } from "../fx";

export type ExternalImportMode = "align_subject" | "full_canvas";

export function ScanRepairPanel({
  cols,
  rows,
  analyzing,
  patching,
  pipelining = false,
  busy,
  canCancel,
  hasWarp,
  repaired,
  repairKind,
  repairDepth = 0,
  reviewFinal,
  setReviewFinal,
  repairScope,
  setRepairScope,
  suspectCount,
  confirmedColorLabels,
  repairDisabledReason,
  patchDisabledReason,
  visionOnlySession,
  hasAnalysis,
  connected,
  repairError,
  setRepairError,
  pipelineSteps = [],
  pipelineSummary = "",
  pipelineWarning = "",
  pipelineClusters = [],
  onRecolorCluster,
  runPipeline,
  runReview,
  runAnalyze,
  runPatch,
  invalidate,
  runLocalRepair,
  runRepair,
  undoLastRepair,
  retune,
  copiedSpell,
  setCopiedSpell,
  externalBusy,
  externalImportMode = "align_subject",
  setExternalImportMode,
  importExternalChart,
}: {
  cols: number;
  rows: number;
  analyzing: boolean;
  patching: boolean;
  pipelining?: boolean;
  busy: boolean;
  canCancel: boolean;
  hasWarp: boolean;
  repaired: RepairOutcome | null;
  repairKind: "ai_pipeline" | "ai" | "ai_patch" | "local" | "import" | null;
  repairDepth?: number;
  reviewFinal: boolean;
  setReviewFinal: (value: boolean) => void;
  repairScope: RepairScope;
  setRepairScope: (scope: RepairScope) => void;
  suspectCount: number;
  confirmedColorLabels?: readonly string[];
  repairDisabledReason: string;
  patchDisabledReason: string;
  visionOnlySession: boolean;
  hasAnalysis: boolean;
  connected: boolean;
  repairError: string;
  setRepairError: (error: string) => void;
  pipelineSteps?: readonly PipelineStepState[];
  pipelineSummary?: string;
  pipelineWarning?: string;
  pipelineClusters?: readonly PipelineClusterItem[];
  onRecolorCluster?: (clusterId: number, nextCode: string) => void;
  runPipeline?: () => void;
  runReview?: () => void;
  runAnalyze: () => void;
  runPatch: () => void;
  invalidate: () => void;
  runLocalRepair: () => void;
  runRepair: () => void;
  undoLastRepair: () => void;
  retune: () => void;
  copiedSpell: boolean;
  setCopiedSpell: (copied: boolean) => void;
  externalBusy: boolean;
  externalImportMode?: ExternalImportMode;
  setExternalImportMode?: (mode: ExternalImportMode) => void;
  importExternalChart: (file?: File) => void;
}) {
  const anyWorking =
    analyzing || patching || pipelining || busy || externalBusy;
  const spellText = externalSpell("repair", cols, rows, confirmedColorLabels);
  const [selectedClusterId, setSelectedClusterId] = useState<number | null>(
    null,
  );
  const [customClusterCode, setCustomClusterCode] = useState("H7");

  useEffect(() => {
    setSelectedClusterId(null);
  }, [repaired]);

  const activeCluster =
    pipelineClusters.find((c) => c.clusterId === selectedClusterId) ?? null;

  const statusSymbol = (st: PipelineStepState["status"]) => {
    switch (st) {
      case "done":
        return "✓";
      case "running":
        return "●";
      case "skipped":
        return "↷";
      case "fallback":
      case "degraded":
        return "!";
    }
  };

  return (
    <>
      <BeamPanel
        size="md"
        colorVariant="ocean"
        strength={0.85}
        borderRadius={12}
        active={anyWorking}
        className="scan-repair-panel-wrap"
      >
        <div className="scan-repair-card">
          {!patchDisabledReason && (
            <div className="scan-review-options">
              <span>
                {repairScope === "local_guarded"
                  ? `局部精修 · 可调整 ${suspectCount} 格`
                  : "全盘仅合色 · 保留占格与手动锁定格"}
              </span>
              <label>
                <input
                  type="checkbox"
                  checked={reviewFinal}
                  disabled={anyWorking}
                  onChange={(e) => setReviewFinal(e.target.checked)}
                />
                完成后对照原图复核（最多增加 1 次视觉调用）
              </label>
            </div>
          )}
          <div className="scan-repair">
            <BeamAction
              active={Boolean(
                connected && !patchDisabledReason && hasWarp && !anyWorking,
              )}
              strength={0.7}
            >
              <button
                type="button"
                className={
                  connected && !patchDisabledReason ? "solid5" : "line5"
                }
                onClick={runPipeline ?? runPatch}
                disabled={anyWorking || !hasWarp || !!patchDisabledReason}
                title={patchDisabledReason || undefined}
              >
                {pipelining
                  ? "深度还原中…"
                  : repaired && repairKind === "ai_pipeline"
                    ? "重新深度还原"
                    : "AI 深度还原"}
              </button>
            </BeamAction>
            {runReview && connected && !patchDisabledReason && (
              <button
                type="button"
                onClick={runReview}
                disabled={anyWorking || !hasWarp}
              >
                仅复核原图（只标疑点）
              </button>
            )}
            <button
              type="button"
              className={patchDisabledReason ? "solid5" : "line5"}
              onClick={runLocalRepair}
            >
              本机结构修补
            </button>
            {(busy || patching || pipelining || externalBusy) && canCancel && (
              <button
                type="button"
                className="line5"
                onClick={() => {
                  invalidate();
                  setRepairError(
                    "已取消等待。若请求已发出，服务商仍可能计费。",
                  );
                }}
              >
                取消请求
              </button>
            )}
            {repaired && (
              <>
                <button
                  type="button"
                  className="line5"
                  onClick={undoLastRepair}
                >
                  {repairKind === "local" ? "撤销修补" : "撤销修图"}
                </button>
                {repairDepth > 1 && (
                  <button type="button" className="line5" onClick={retune}>
                    退回初稿
                  </button>
                )}
              </>
            )}
            <span className="scan-hint">
              {repaired && repairKind === "ai_pipeline"
                ? `${pipelineSummary || `已完成多节点深度还原（修正 ${repaired.changedCells.length} 格）`}；调参保留已确认修改，可撤销`
                : repaired && repairKind === "ai_patch"
                  ? `已按 AI 语义补丁精确修正 ${repaired.changedCells.length} 格（0 几何漂移）；调参保留已确认修改，可撤销`
                  : repaired
                    ? repairKind === "local"
                      ? "已在本机补洞、折叠近色；不联网，可随时撤销"
                      : repaired.fellBack
                        ? "AI 结果不如当前稿，已保留当前豆稿；可再试一次"
                        : `已按导入或 AI 结果更新 ${repaired.changedCells.length} 格${repaired.candidates > 1 ? `（比较了 ${repaired.candidates} 张）` : ""}；调参保留已确认修改，可撤销`
                    : patchDisabledReason
                      ? "本机可离线修补。连接视觉模型后可辅助检查光影、近色和细节。"
                      : "AI 默认只建议调整待修格，确认采纳后更新。高级工具可切换至全盘合色。"}
            </span>
          </div>

          {(pipelining || pipelineSteps.length > 0) && (
            <div
              className="scan-pipeline-trace"
              role="status"
              aria-label="AI 流水线节点进度"
            >
              <div className="scan-pipeline-steps">
                {pipelineSteps.map((st) => (
                  <span
                    key={st.id}
                    className={`scan-step-pill is-${st.status}`}
                    data-step-id={st.id}
                    data-step-status={st.status}
                    title={st.summary}
                  >
                    <b>
                      {statusSymbol(st.status)} {st.label}
                    </b>
                    {st.status === "skipped" && <small>{st.summary}</small>}
                    {st.ms > 0 && <small>{(st.ms / 1000).toFixed(1)}s</small>}
                  </span>
                ))}
              </div>
              {pipelineWarning && !pipelining && (
                <p className="scan-pipeline-warn">{pipelineWarning}</p>
              )}
            </div>
          )}

          {!pipelining &&
            repaired &&
            repairKind === "ai_pipeline" &&
            pipelineClusters.length > 0 &&
            onRecolorCluster && (
              <div
                className="scan-cluster-recolor"
                role="region"
                aria-label="色簇一键换色"
              >
                <div className="scan-cluster-head">
                  <strong>色簇一键换色</strong>
                  <small>点击色簇秒换相邻标准色号（0 计费 · 支持撤销）</small>
                </div>
                <div
                  className="scan-chips"
                  role="group"
                  aria-label="确认色簇列表"
                >
                  {pipelineClusters.map((cl) => {
                    const isSel = activeCluster?.clusterId === cl.clusterId;
                    return (
                      <button
                        key={cl.clusterId}
                        type="button"
                        className="scan-cluster-chip"
                        aria-pressed={isSel}
                        aria-label={`换色簇 #${cl.clusterId} ${cl.mardCode}`}
                        onClick={() => {
                          if (isSel) {
                            setSelectedClusterId(null);
                          } else {
                            setSelectedClusterId(cl.clusterId);
                            setCustomClusterCode(cl.mardCode);
                          }
                        }}
                      >
                        <i
                          className="scan-palette-dot"
                          style={{ background: cl.hex }}
                          aria-hidden="true"
                        />
                        <span>
                          #{cl.clusterId} {cl.mardCode}
                        </span>
                        <small>{cl.cellCount}颗</small>
                      </button>
                    );
                  })}
                </div>
                {activeCluster && (
                  <div
                    className="scan-cluster-picker"
                    role="group"
                    aria-label={`色簇 #${activeCluster.clusterId} 候选色号`}
                  >
                    <div className="scan-chips">
                      {activeCluster.topCandidates.map((code) => {
                        const pid = paletteCodes.indexOf(code);
                        const hex = pid >= 0 ? paletteHex[pid] : "#888888";
                        return (
                          <button
                            key={code}
                            type="button"
                            aria-pressed={code === activeCluster.mardCode}
                            aria-label={`将色簇 #${activeCluster.clusterId} 换为 ${code}`}
                            disabled={anyWorking}
                            onClick={() => {
                              setSelectedClusterId(null);
                              onRecolorCluster(activeCluster.clusterId, code);
                            }}
                          >
                            <i
                              className="scan-palette-dot"
                              style={{ background: hex }}
                              aria-hidden="true"
                            />
                            <span>{code}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="scan-row">
                      <select
                        aria-label="色簇全色卡选择"
                        value={customClusterCode}
                        onChange={(e) => setCustomClusterCode(e.target.value)}
                      >
                        {paletteCodes.map((code) => (
                          <option key={code} value={code}>
                            {code}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="line5"
                        disabled={anyWorking}
                        onClick={() => {
                          setSelectedClusterId(null);
                          onRecolorCluster(
                            activeCluster.clusterId,
                            customClusterCode,
                          );
                        }}
                      >
                        整簇换为 {customClusterCode}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

          <details className="scan-advanced-tools">
            <summary>高级单步工具（单步补丁 / 整图重绘 / 范围切换）</summary>
            <div className="scan-advanced-body">
              <div className="scan-row scan-scope-row">
                <span className="scan-scope-label">精修范围</span>
                <div className="scan-chips" role="group" aria-label="精修范围">
                  <button
                    type="button"
                    aria-pressed={repairScope === "local_guarded"}
                    disabled={anyWorking}
                    onClick={() => setRepairScope("local_guarded")}
                  >
                    局部受控精修
                  </button>
                  <button
                    type="button"
                    aria-pressed={repairScope === "full_redraw"}
                    disabled={anyWorking}
                    onClick={() => setRepairScope("full_redraw")}
                  >
                    全图重绘
                  </button>
                </div>
                <span className="scan-hint">
                  {repairScope === "local_guarded"
                    ? `锁定高置信格 · 连同周围一起检查 ${suspectCount} 格`
                    : "深度还原仅提议合色。单步重绘的增删须逐格确认。"}
                </span>
              </div>

              <div className="scan-repair">
                <button
                  type="button"
                  className="line5"
                  onClick={runAnalyze}
                  disabled={anyWorking || !!patchDisabledReason || !!repaired}
                  title={
                    repaired
                      ? "先撤销精修再调整底稿"
                      : patchDisabledReason || undefined
                  }
                >
                  {analyzing ? "视觉分析中…" : "AI 视觉精校"}
                </button>
                {analyzing && (
                  <button type="button" className="line5" onClick={invalidate}>
                    取消分析
                  </button>
                )}
                <button
                  type="button"
                  className="line5"
                  onClick={runPatch}
                  disabled={anyWorking || !hasWarp || !!patchDisabledReason}
                  title={patchDisabledReason || undefined}
                >
                  {patching
                    ? "补丁精修中…"
                    : repaired && repairKind === "ai_patch"
                      ? "再补一次"
                      : "AI 补丁精修"}
                </button>
                <button
                  type="button"
                  className="line5"
                  onClick={runRepair}
                  disabled={anyWorking || !hasWarp || !!repairDisabledReason}
                  title={repairDisabledReason || undefined}
                >
                  {busy
                    ? "AI 修图中…"
                    : repaired &&
                        (repairKind === "ai" || repairKind === "import")
                      ? "再修一次"
                      : "AI 修图"}
                </button>
                {visionOnlySession && (
                  <span className="scan-hint">
                    {hasAnalysis
                      ? "当前连接为纯视觉模型，已完成光照、水印和配色分析；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
                      : "当前连接为纯视觉模型，可点击「AI 视觉精校」完成光照、水印和配色分析；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"}
                  </span>
                )}
                {!visionOnlySession && repairDisabledReason && connected && (
                  <span className="scan-hint">{repairDisabledReason}</span>
                )}
              </div>
            </div>
          </details>
        </div>
      </BeamPanel>
      {repairError && (
        <p className="scan-error" role="alert">
          {repairError}
        </p>
      )}
      <details className="scan-spell">
        <summary>没有 API Key？复制咒语到豆包 / 即梦手动跑</summary>
        <p className="scan-hint">
          下方文本已按当前 {cols} × {rows} 格生成，含格数与「不要美化」约束。
          把实拍图连同这段文字一起粘贴到支持改图的应用即可。
        </p>
        <textarea
          readOnly
          rows={5}
          value={spellText}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="外部生图咒语"
        />
        {setExternalImportMode && (
          <div className="scan-row scan-import-mode-row">
            <span>导入落格方式</span>
            <div
              className="scan-chips"
              role="group"
              aria-label="外部图纸落格方式"
            >
              <button
                type="button"
                disabled={anyWorking}
                aria-pressed={externalImportMode === "align_subject"}
                onClick={() => setExternalImportMode("align_subject")}
              >
                对齐当前主体框（修补同构图）
              </button>
              <button
                type="button"
                disabled={anyWorking}
                aria-pressed={externalImportMode === "full_canvas"}
                onClick={() => setExternalImportMode("full_canvas")}
              >
                全幅独立导入（全新构图）
              </button>
            </div>
          </div>
        )}
        <div className="scan-row">
          <button
            type="button"
            className="line5"
            onClick={() => {
              navigator.clipboard?.writeText(spellText).then(
                () => setCopiedSpell(true),
                () => setCopiedSpell(false),
              );
            }}
          >
            {copiedSpell ? "已复制" : "复制咒语"}
          </button>
          <label
            className={
              "line5 scan-import5" + (anyWorking ? " is-disabled" : "")
            }
          >
            <input
              type="file"
              accept="image/*"
              aria-label="导入外部白底平涂图"
              disabled={anyWorking}
              hidden
              onChange={(e) => {
                void importExternalChart(e.target.files?.[0]);
                e.currentTarget.value = "";
              }}
            />
            {externalBusy ? "正在落格…" : "导入白底平涂图落格"}
          </label>
        </div>
      </details>
    </>
  );
}
