import { useEffect, useMemo, useRef, useState } from "react";
import { paletteCodes, paletteHex } from "../algorithm/color";
import { parsePaletteCodePool } from "../algorithm/board-scan";

export function PreselectedPaletteBar({
  enabled,
  onToggleEnabled,
  poolIds,
  countsByColor,
  spotlightId,
  onSpotlightChange,
  onRemoveColor,
  onAddColor,
  onReplacePool,
  onAutoExtractFromDraft,
  onResetAiPool,
  hasAiPool,
  hasWatermarkRegions,
  watermarkRepair,
  onToggleWatermarkRepair,
  inspectWatermarkRegions = true,
  onToggleInspectWatermarkRegions,
  inpaintedCount,
}: {
  enabled: boolean;
  onToggleEnabled: (next: boolean) => void;
  poolIds: readonly number[];
  countsByColor: ReadonlyMap<number, number>;
  spotlightId: number | null;
  onSpotlightChange: (id: number | null) => void;
  onRemoveColor: (id: number) => void;
  onAddColor: (id: number) => void;
  onReplacePool: (ids: number[]) => void;
  onAutoExtractFromDraft: () => void;
  onResetAiPool?: () => void;
  hasAiPool: boolean;
  hasWatermarkRegions: boolean;
  watermarkRepair: boolean;
  onToggleWatermarkRepair: (next: boolean) => void;
  inspectWatermarkRegions?: boolean;
  onToggleInspectWatermarkRegions?: (next: boolean) => void;
  inpaintedCount: number;
}) {
  const [pinnedId, setPinnedId] = useState<number | null>(null);
  const [addCode, setAddCode] = useState("H7");
  const [codeInput, setCodeInput] = useState("");
  const [unknownCodes, setUnknownCodes] = useState<string[]>([]);
  const suppressHoverRef = useRef(false);
  const lastRemovePosRef = useRef<{ x: number; y: number } | null>(null);

  const poolCodeText = useMemo(
    () =>
      poolIds
        .map((id) => paletteCodes[id])
        .filter(Boolean)
        .join(" "),
    [poolIds],
  );

  useEffect(() => {
    setCodeInput([poolCodeText,...unknownCodes].filter(Boolean).join(" "));
  }, [poolCodeText,unknownCodes]);

  useEffect(() => {
    if (pinnedId !== null && !poolIds.includes(pinnedId)) {
      setPinnedId(null);
      onSpotlightChange(null);
    }
  }, [poolIds, pinnedId, onSpotlightChange]);

  const sortedPoolIds = useMemo(() => {
    return [...poolIds].sort(
      (a, b) =>
        (countsByColor.get(b) ?? 0) - (countsByColor.get(a) ?? 0) || a - b,
    );
  }, [poolIds, countsByColor]);

  function applyCodeText() {
    const parsed = parsePaletteCodePool(codeInput);
    setUnknownCodes(parsed.unknown);
    if (parsed.ids.length > 0) {
      onReplacePool(parsed.ids);
      onToggleEnabled(true);
    } else if (!codeInput.trim()) {
      onToggleEnabled(false);
    }
  }

  return (
    <div className="scan-palette-bar" role="region" aria-label="确认色号池与去污精校">
      <div className="scan-palette-head">
        <strong>
          {hasAiPool ? "AI 预选色号池" : "确认色号池"}
          {poolIds.length > 0 ? `（共 ${poolIds.length} 色）` : ""}
        </strong>
        <div className="scan-chips">
          <button
            type="button"
            aria-pressed={enabled && poolIds.length > 0}
            disabled={poolIds.length === 0}
            onClick={() => onToggleEnabled(true)}
          >
            仅用预选色盘
          </button>
          <button
            type="button"
            aria-pressed={!enabled || poolIds.length === 0}
            onClick={() => {
              setPinnedId(null);
              onSpotlightChange(null);
              onToggleEnabled(false);
            }}
          >
            放开全色卡
          </button>
          <button type="button" onClick={onAutoExtractFromDraft}>
            提取当前主色
          </button>
          {hasAiPool && onResetAiPool && (
            <button type="button" onClick={onResetAiPool}>
              恢复 AI 预选
            </button>
          )}
          {hasWatermarkRegions && (
            <>
              <button
                type="button"
                aria-pressed={watermarkRepair}
                onClick={() => onToggleWatermarkRepair(!watermarkRepair)}
              >
                本机自动填补水印
                {watermarkRepair && inpaintedCount > 0
                  ? `（已消 ${inpaintedCount} 格）`
                  : ""}
              </button>
              {onToggleInspectWatermarkRegions && (
                <button
                  type="button"
                  aria-pressed={inspectWatermarkRegions}
                  onClick={() =>
                    onToggleInspectWatermarkRegions(!inspectWatermarkRegions)
                  }
                >
                  允许局部检查水印区
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {sortedPoolIds.length > 0 && (
        <div
          className="scan-palette-pills"
          role="group"
          aria-label="预选色号胶囊"
          onPointerMove={(e) => {
            if (!suppressHoverRef.current) return;
            const prev = lastRemovePosRef.current;
            if (!prev || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 4) {
              suppressHoverRef.current = false;
              lastRemovePosRef.current = null;
            }
          }}
          onPointerLeave={() => {
            suppressHoverRef.current = false;
            lastRemovePosRef.current = null;
            if (pinnedId === null) onSpotlightChange(null);
          }}
        >
          {sortedPoolIds.map((id) => {
            const code = paletteCodes[id] ?? `#${id}`;
            const hex = paletteHex[id] ?? "#888888";
            const count = countsByColor.get(id) ?? 0;
            const activeSpot = spotlightId === id;
            return (
              <span
                key={id}
                className={
                  "scan-palette-pill" + (activeSpot ? " is-spot" : "")
                }
                onPointerEnter={() => {
                  if (suppressHoverRef.current) return;
                  if (pinnedId === null) onSpotlightChange(id);
                }}
                onPointerLeave={() => {
                  if (pinnedId === null) onSpotlightChange(null);
                }}
              >
                <button
                  type="button"
                  className="scan-palette-swatch-btn"
                  aria-label={`定位色号 ${code}`}
                  aria-pressed={pinnedId === id}
                  onClick={() => {
                    suppressHoverRef.current = false;
                    if (pinnedId === id) {
                      setPinnedId(null);
                      onSpotlightChange(null);
                    } else {
                      setPinnedId(id);
                      onSpotlightChange(id);
                    }
                  }}
                >
                  <i
                    className="scan-palette-dot"
                    style={{ background: hex }}
                    aria-hidden="true"
                  />
                  <span>{code}</span>
                  <small>{count}颗</small>
                </button>
                <button
                  type="button"
                  className="scan-palette-remove"
                  aria-label={`剔除色号 ${code}`}
                  disabled={poolIds.length <= 1}
                  title={
                    poolIds.length <= 1
                      ? "至少保留 1 种颜色"
                      : `剔除 ${code} 并归并到最近保留色`
                  }
                  onClick={(e) => {
                    suppressHoverRef.current = true;
                    lastRemovePosRef.current = {
                      x: e.clientX,
                      y: e.clientY,
                    };
                    if (pinnedId === id) setPinnedId(null);
                    if (spotlightId === id) onSpotlightChange(null);
                    onRemoveColor(id);
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}

          <span className="scan-palette-add">
            <select
              aria-label="添加预选色号"
              value={addCode}
              onChange={(e) => setAddCode(e.target.value)}
            >
              {paletteCodes.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => {
                const id = paletteCodes.indexOf(addCode);
                if (id >= 0) {
                  onAddColor(id);
                  onToggleEnabled(true);
                }
              }}
            >
              + 添加色号
            </button>
          </span>
        </div>
      )}

      <div className="scan-palette-code-row">
        <input
          type="text"
          aria-label="限定色号池"
          placeholder="粘贴或输入已知色号锁定（如 A6 B7 D2 F5 H1 H7）"
          value={codeInput}
          onChange={(e) => setCodeInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              applyCodeText();
            }
          }}
        />
        <button type="button" className="line5" onClick={applyCodeText}>
          锁定色号串
        </button>
      </div>
      {unknownCodes.length > 0 && (
        <span className="scan-hint" role="status">
          已忽略未识别色号：{unknownCodes.join("、")}。这些编号保留待核验，不作近似替换，不计入备豆。
        </span>
      )}
    </div>
  );
}
