import { useEffect, useRef, useState, type ReactNode } from "react";

export type GridSyncMode = "free" | "square" | "ratio";

export const BOARD_SIZE_PRESETS: readonly {
  label: string;
  w: number;
  h: number;
}[] = [
  { label: "29×29", w: 29, h: 29 },
  { label: "52×52", w: 52, h: 52 },
  { label: "58×58", w: 58, h: 58 },
  { label: "78×78", w: 78, h: 78 },
  { label: "78×99", w: 78, h: 99 },
  { label: "104×104", w: 104, h: 104 },
];

export function clampGridCount(n: number): number {
  if (!Number.isFinite(n)) return 29;
  return Math.max(4, Math.min(128, Math.round(n)));
}

export function parseDraftGridCount(raw: string, fallback: number): number {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned || !/^\d+$/.test(cleaned)) return clampGridCount(fallback);
  return clampGridCount(Number(cleaned));
}

export function stepGridSize(
  cols: number,
  rows: number,
  dCols: number,
  dRows: number,
  mode: GridSyncMode = "free",
  ratio = rows / Math.max(1, cols),
): [number, number] {
  const safeRatio =
    Number.isFinite(ratio) && ratio > 0 ? ratio : rows / Math.max(1, cols);
  if (dCols !== 0 && dRows === 0) {
    const nextCols = clampGridCount(cols + dCols);
    const nextRows =
      mode === "square"
        ? nextCols
        : mode === "ratio"
          ? clampGridCount(nextCols * safeRatio)
          : clampGridCount(rows);
    return [nextCols, nextRows];
  }
  if (dRows !== 0 && dCols === 0) {
    const nextRows = clampGridCount(rows + dRows);
    const nextCols =
      mode === "square"
        ? nextRows
        : mode === "ratio"
          ? clampGridCount(nextRows / safeRatio)
          : clampGridCount(cols);
    return [nextCols, nextRows];
  }
  return [clampGridCount(cols + dCols), clampGridCount(rows + dRows)];
}

export function scaleGridSize(
  cols: number,
  rows: number,
  factor: 2 | 0.5,
): [number, number] {
  return [clampGridCount(cols * factor), clampGridCount(rows * factor)];
}

export function GridSizeBar({
  cols,
  rows,
  onCommit,
  onAutoLock,
  autoLockDisabled = false,
  hint,
  extraActions,
}: {
  cols: number;
  rows: number;
  onCommit: (
    nextCols: number,
    nextRows: number,
    options?: { fromPreset?: boolean },
  ) => void | boolean;
  onAutoLock?: () => void;
  autoLockDisabled?: boolean;
  hint?: string;
  extraActions?: ReactNode;
}) {
  const safeCols =
    Number.isInteger(cols) && cols >= 4 && cols <= 128 ? cols : 29;
  const safeRows =
    Number.isInteger(rows) && rows >= 4 && rows <= 128 ? rows : 29;

  const [draftCols, setDraftCols] = useState(() => String(safeCols));
  const [draftRows, setDraftRows] = useState(() => String(safeRows));
  const [syncMode, setSyncMode] = useState<GridSyncMode>("free");
  const lockedRatioRef = useRef<number>(safeRows / Math.max(1, safeCols));

  useEffect(() => {
    setDraftCols(String(safeCols));
  }, [safeCols]);

  useEffect(() => {
    setDraftRows(String(safeRows));
  }, [safeRows]);

  const colsEdited = draftCols.trim() !== String(safeCols);
  const rowsEdited = draftRows.trim() !== String(safeRows);
  const isDirty = colsEdited || rowsEdited;

  function requestSize(
    w: number,
    h: number,
    options?: { fromPreset?: boolean },
  ) {
    if (onCommit(w, h, options) === false) {
      setDraftCols(String(safeCols));
      setDraftRows(String(safeRows));
      lockedRatioRef.current = safeRows / safeCols;
      return false;
    }
    return true;
  }

  function commitFromDraft(source: "cols" | "rows" | "both") {
    const rawC = draftCols.trim();
    const rawR = draftRows.trim();
    if (source === "cols" && !rawC) {
      setDraftCols(String(safeCols));
      return;
    }
    if (source === "rows" && !rawR) {
      setDraftRows(String(safeRows));
      return;
    }
    if (source === "both" && !rawC && !rawR) {
      setDraftCols(String(safeCols));
      setDraftRows(String(safeRows));
      return;
    }

    let nextCols = rawC ? parseDraftGridCount(rawC, safeCols) : safeCols;
    let nextRows = rawR ? parseDraftGridCount(rawR, safeRows) : safeRows;

    if (
      (source === "cols" || (source === "both" && colsEdited && !rowsEdited)) &&
      syncMode !== "free"
    ) {
      nextRows =
        syncMode === "square"
          ? nextCols
          : clampGridCount(nextCols * lockedRatioRef.current);
    } else if (
      (source === "rows" || (source === "both" && rowsEdited && !colsEdited)) &&
      syncMode !== "free"
    ) {
      nextCols =
        syncMode === "square"
          ? nextRows
          : clampGridCount(nextRows / lockedRatioRef.current);
    } else if (colsEdited && rowsEdited && syncMode === "ratio") {
      lockedRatioRef.current = nextRows / Math.max(1, nextCols);
    }

    setDraftCols(String(nextCols));
    setDraftRows(String(nextRows));
    if (nextCols !== cols || nextRows !== rows) {
      requestSize(nextCols, nextRows);
    }
  }

  function handleStep(dCols: number, dRows: number) {
    const [nextCols, nextRows] = stepGridSize(
      safeCols,
      safeRows,
      dCols,
      dRows,
      syncMode,
      lockedRatioRef.current,
    );
    setDraftCols(String(nextCols));
    setDraftRows(String(nextRows));
    if (nextCols !== cols || nextRows !== rows) {
      requestSize(nextCols, nextRows);
    }
  }

  function handleScale(factor: 2 | 0.5) {
    const [nextCols, nextRows] = scaleGridSize(safeCols, safeRows, factor);
    if (syncMode === "ratio") {
      lockedRatioRef.current = nextRows / Math.max(1, nextCols);
    }
    setDraftCols(String(nextCols));
    setDraftRows(String(nextRows));
    if (nextCols !== cols || nextRows !== rows) {
      requestSize(nextCols, nextRows);
    }
  }

  function toggleMode(target: "square" | "ratio") {
    if (syncMode === target) {
      setSyncMode("free");
      return;
    }
    if (target === "ratio") {
      lockedRatioRef.current = safeRows / Math.max(1, safeCols);
    }
    setSyncMode(target);
  }

  return (
    <div className="scan-quick-bar" role="group" aria-label="格数快调">
      <div className="scan-quick-main">
        <div className="scan-axis-stepper">
          <span className="scan-axis-label">列</span>
          <button
            type="button"
            aria-label="列 -5"
            onClick={() => handleStep(-5, 0)}
          >
            -5
          </button>
          <button
            type="button"
            aria-label="列 -1"
            onClick={() => handleStep(-1, 0)}
          >
            -1
          </button>
          <input
            type="text"
            inputMode="numeric"
            aria-label="列数"
            value={draftCols}
            onChange={(e) =>
              setDraftCols(e.target.value.replace(/[^\d]/g, "").slice(0, 4))
            }
            onBlur={() => commitFromDraft("cols")}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitFromDraft("cols");
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraftCols(String(safeCols));
              }
            }}
          />
          <button
            type="button"
            aria-label="列 +1"
            onClick={() => handleStep(1, 0)}
          >
            +1
          </button>
          <button
            type="button"
            aria-label="列 +5"
            onClick={() => handleStep(5, 0)}
          >
            +5
          </button>
        </div>

        <span className="scan-axis-mul" aria-hidden="true">
          ×
        </span>

        <div className="scan-axis-stepper">
          <span className="scan-axis-label">行</span>
          <button
            type="button"
            aria-label="行 -5"
            onClick={() => handleStep(0, -5)}
          >
            -5
          </button>
          <button
            type="button"
            aria-label="行 -1"
            onClick={() => handleStep(0, -1)}
          >
            -1
          </button>
          <input
            type="text"
            inputMode="numeric"
            aria-label="行数"
            value={draftRows}
            onChange={(e) =>
              setDraftRows(e.target.value.replace(/[^\d]/g, "").slice(0, 4))
            }
            onBlur={() => commitFromDraft("rows")}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitFromDraft("rows");
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraftRows(String(safeRows));
              }
            }}
          />
          <button
            type="button"
            aria-label="行 +1"
            onClick={() => handleStep(0, 1)}
          >
            +1
          </button>
          <button
            type="button"
            aria-label="行 +5"
            onClick={() => handleStep(0, 5)}
          >
            +5
          </button>
        </div>

        {isDirty && (
          <button
            type="button"
            className="solid5 scan-apply-btn"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => commitFromDraft("both")}
          >
            应用
          </button>
        )}
      </div>

      <div className="scan-chips scan-quick-sub">
        <button
          type="button"
          onClick={() => handleScale(2)}
          disabled={safeCols >= 128 && safeRows >= 128}
        >
          ×2 细分
        </button>
        <button
          type="button"
          onClick={() => handleScale(0.5)}
          disabled={safeCols <= 4 && safeRows <= 4}
        >
          ÷2
        </button>
        <button
          type="button"
          aria-pressed={syncMode === "square"}
          onClick={() => toggleMode("square")}
        >
          宽高同步
        </button>
        <button
          type="button"
          aria-pressed={syncMode === "ratio"}
          onClick={() => toggleMode("ratio")}
        >
          等比联动
        </button>
        {BOARD_SIZE_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            aria-pressed={safeCols === p.w && safeRows === p.h}
            onClick={() => {
              lockedRatioRef.current = p.h / Math.max(1, p.w);

              setDraftCols(String(p.w));
              setDraftRows(String(p.h));
              if (
                requestSize(p.w, p.h, { fromPreset: true }) &&
                syncMode === "square" &&
                p.w !== p.h
              )
                setSyncMode("free");
            }}
          >
            {p.label}
          </button>
        ))}
        {onAutoLock && (
          <button
            type="button"
            onClick={onAutoLock}
            disabled={autoLockDisabled}
          >
            自动数行列
          </button>
        )}
        {extraActions}
      </div>
      {hint && <span className="scan-hint">{hint}</span>}
    </div>
  );
}
