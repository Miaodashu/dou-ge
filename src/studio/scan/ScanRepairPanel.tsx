import type { RepairOutcome, RepairScope } from "../scan-repair-ai";
import { externalSpell } from "../prompt-registry";
import { BeamAction, BeamPanel } from "../fx";

export type ExternalImportMode = "align_subject" | "full_canvas";

export function ScanRepairPanel({
  cols,
  rows,
  analyzing,
  patching,
  busy,
  canCancel,
  hasWarp,
  repaired,
  repairKind,
  repairDepth = 0,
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
  busy: boolean;
  canCancel: boolean;
  hasWarp: boolean;
  repaired: RepairOutcome | null;
  repairKind: "ai" | "ai_patch" | "local" | null;
  repairDepth?: number;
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
  const anyWorking = analyzing || patching || busy || externalBusy;
  const spellText = externalSpell("repair", cols, rows, confirmedColorLabels);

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
                : "允许整盘重排（人工锁定的空位与色号仍保持不变）"}
            </span>
          </div>

          <div className="scan-repair">
            <button
              type="button"
              className="line5"
              onClick={runAnalyze}
              disabled={anyWorking}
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
              onClick={runLocalRepair}
            >
              本机结构修补
            </button>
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
            </BeamAction>
            <button
              type="button"
              className="line5"
              onClick={runRepair}
              disabled={anyWorking || !hasWarp || !!repairDisabledReason}
              title={repairDisabledReason || undefined}
            >
              {busy
                ? "AI 修图中…"
                : repaired && repairKind === "ai"
                  ? "再修一次"
                  : "AI 修图"}
            </button>
            {(busy || patching || externalBusy) && canCancel && (
              <button
                type="button"
                className="line5"
                onClick={() => {
                  invalidate();
                  setRepairError("已取消等待。若请求已发出，服务商仍可能计费。");
                }}
              >
                取消请求
              </button>
            )}
            {repaired && (
              <>
                <button type="button" className="line5" onClick={undoLastRepair}>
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
              {repaired && repairKind === "ai_patch"
                ? `已按 AI 语义补丁精确修正 ${repaired.changedCells.length} 格（0 几何漂移）；调灵敏度会退回本地结果`
                : visionOnlySession
                  ? hasAnalysis
                    ? "当前连接为纯视觉模型，已完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
                    : "当前连接为纯视觉模型，可点击「AI 视觉精校」完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
                  : repairDisabledReason && connected
                    ? repairDisabledReason
                    : repaired
                      ? repairKind === "local"
                        ? "已在本机补洞、折叠近色；不联网，可随时撤销"
                        : repaired.fellBack
                          ? "AI 结果不如当前稿，已保留当前豆稿；可再试一次"
                          : `已按导入或 AI 结果更新 ${repaired.changedCells.length} 格${repaired.candidates > 1 ? `（比较了 ${repaired.candidates} 张）` : ""}；调灵敏度会退回本地结果`
                      : "推荐「AI 补丁精修」（零漂移秒回）；「本机结构修补」免费离线"}
            </span>
          </div>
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
