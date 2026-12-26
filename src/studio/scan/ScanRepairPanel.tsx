import type { RepairOutcome } from "../scan-repair-ai";
import { externalSpell } from "../prompt-registry";

export function ScanRepairPanel({
  cols,
  rows,
  analyzing,
  busy,
  canCancel,
  hasWarp,
  repaired,
  repairKind,
  repairDisabledReason,
  visionOnlySession,
  hasAnalysis,
  connected,
  repairError,
  setRepairError,
  runAnalyze,
  invalidate,
  runLocalRepair,
  runRepair,
  retune,
  copiedSpell,
  setCopiedSpell,
  externalBusy,
  importExternalChart,
}: {
  cols: number;
  rows: number;
  analyzing: boolean;
  busy: boolean;
  canCancel: boolean;
  hasWarp: boolean;
  repaired: RepairOutcome | null;
  repairKind: "ai" | "local" | null;
  repairDisabledReason: string;
  visionOnlySession: boolean;
  hasAnalysis: boolean;
  connected: boolean;
  repairError: string;
  setRepairError: (error: string) => void;
  runAnalyze: () => void;
  invalidate: () => void;
  runLocalRepair: () => void;
  runRepair: () => void;
  retune: () => void;
  copiedSpell: boolean;
  setCopiedSpell: (copied: boolean) => void;
  externalBusy: boolean;
  importExternalChart: (file?: File) => void;
}) {
  return (
    <>
      <div className="scan-repair">
        <button
          type="button"
          className="line5"
          onClick={runAnalyze}
          disabled={analyzing}
        >
          {analyzing ? "视觉分析中…" : "AI 视觉精校"}
        </button>
        {analyzing && (
          <button type="button" className="line5" onClick={invalidate}>
            取消分析
          </button>
        )}
        <button type="button" className="line5" onClick={runLocalRepair}>
          本机结构修补
        </button>
        <button
          type="button"
          className="line5"
          onClick={runRepair}
          disabled={busy || !hasWarp || !!repairDisabledReason}
          title={repairDisabledReason || undefined}
        >
          {busy
            ? "AI 修图中…"
            : repaired && repairKind === "ai"
              ? "再修一次"
              : "AI 修图"}
        </button>
        {busy && canCancel && (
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
          <button type="button" className="line5" onClick={retune}>
            {repairKind === "local" ? "撤销修补" : "撤销修图"}
          </button>
        )}
        <span className="scan-hint">
          {visionOnlySession
            ? hasAnalysis
              ? "当前连接为纯视觉模型，已完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
              : "当前连接为纯视觉模型，可点击「AI 视觉精校」完成智能尺寸与配色精校；如需图像重绘可切换火山豆包 SeedEdit / OpenAI / Gemini"
            : repairDisabledReason && connected
              ? repairDisabledReason
              : repaired
                ? repairKind === "local"
                  ? "已在本机补洞、折叠近色；不联网，可随时撤销"
                  : repaired.fellBack
                    ? "AI 结果不如本地识别，已保留本地豆稿；可再试一次"
                    : `已按 AI 结果重排豆稿${repaired.candidates > 1 ? `（比较了 ${repaired.candidates} 张）` : ""}；调灵敏度会退回本地结果`
                : "本机结构修补免费离线；AI 修图需连接服务并可能计费"}
        </span>
      </div>
      {repairError && (
        <p className="scan-error" role="alert">
          {repairError}
        </p>
      )}
      {/* No API key? The same instructions still work pasted into a chat
                app, so this hands the user the exact prompt for their board
                size instead of leaving them to write one. */}
      <details className="scan-spell">
        <summary>没有 API Key？复制咒语到豆包 / 即梦手动跑</summary>
        <p className="scan-hint">
          下方文本已按当前 {cols} × {rows} 格生成，含格数与「不要美化」约束。
          把实拍图连同这段文字一起粘贴到支持改图的应用即可。
        </p>
        <textarea
          readOnly
          rows={5}
          value={externalSpell("repair", cols, rows)}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="外部生图咒语"
        />
        <button
          type="button"
          className="line5"
          onClick={() => {
            const text = externalSpell("repair", cols, rows);
            navigator.clipboard?.writeText(text).then(
              () => setCopiedSpell(true),
              () => setCopiedSpell(false),
            );
          }}
        >
          {copiedSpell ? "已复制" : "复制咒语"}
        </button>
        <label className="line5 scan-import5">
          <input
            type="file"
            accept="image/*"
            aria-label="导入外部白底平涂图"
            hidden
            onChange={(e) => {
              void importExternalChart(e.target.files?.[0]);
              e.currentTarget.value = "";
            }}
          />
          {externalBusy ? "正在落格…" : "导入白底平涂图落格"}
        </label>
      </details>
    </>
  );
}
