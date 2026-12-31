import { useMemo, useState } from "react";
import {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  paletteCalibrated,
  paletteCodes,
  paletteHex,
  paletteIdsForCatalog,
  paletteNamesZh,
  type CatalogMode,
} from "../../algorithm/color";
import { oklabToRgb } from "../../algorithm/board-scan-superpixel";
import {
  measuredGroups,
  medianSwatch,
  mergePaletteIdsInGrid,
  rankedSwatches,
} from "../../algorithm/scan-swatches";
import type { ScanSnapshot } from "./scan-geometry";

export type ColorPreview = {
  base: number[];
  grid: number[];
  indices: number[];
  target: number;
  from: number;
};

export function ScanSwatches({
  scan,
  grid,
  counts,
  blocked,
  pending,
  pool,
  spec,
  stock,
  catalogMode,
  onCatalogMode,
  maxColorsCap,
  onMaxColorsCap,
  spotlightId,
  onSpotlight,
  preview,
  onPreview,
  onApply,
  onMergeApply,
  canUndoGroupEdit,
  onUndoGroupEdit,
  disabled,
  visible,
}: {
  scan: ScanSnapshot;
  grid: number[];
  counts: ReadonlyMap<number, number>;
  blocked: ReadonlySet<number>;
  pending: readonly number[];
  pool?: readonly number[];
  spec: string;
  stock: Record<string, number>;
  catalogMode: CatalogMode;
  onCatalogMode: (mode: CatalogMode) => void;
  maxColorsCap: number | null;
  onMaxColorsCap: (next: number | null) => void;
  spotlightId: number | null;
  onSpotlight: (id: number | null) => void;
  preview: ColorPreview | null;
  onPreview: (value: ColorPreview | null) => void;
  onApply: () => void;
  onMergeApply: (nextGrid: number[], summary: string) => void;
  canUndoGroupEdit: boolean;
  onUndoGroupEdit: () => void;
  disabled: boolean;
  visible: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState(-1);
  const [selection, setSelection] = useState<{
    grid: number[];
    part: number;
  } | null>(null);
  const part = selection ? (selection.grid === grid ? selection.part : -1) : 0;
  const [manual, setManual] = useState("");
  const [checkedMergeIds, setCheckedMergeIds] = useState<number[]>([]);
  const [mergeTargetId, setMergeTargetId] = useState<number>(-1);

  const order = useMemo(
    () => [...counts].sort((a, b) => b[1] - a[1]),
    [counts],
  );
  const current =
    source >= 0 && counts.has(source) ? source : (order[0]?.[0] ?? -1);
  const corrected = scan.result.corrected;
  const groups = useMemo(
    () =>
      open && corrected && current >= 0
        ? measuredGroups(grid, scan.cols, corrected, current, blocked)
        : [],
    [open, grid, scan.cols, current, corrected, blocked],
  );
  const indices = groups[part >= 0 ? part : 0];
  const sample = useMemo(() => {
    if (!indices?.length || !corrected) return null;
    const inferred = new Set(scan.result.inpaintedWatermarkCells);
    const trusted = indices.filter(
      (i) => !inferred.has(i) && !scan.features[i].holeEvidence?.weak,
    );
    const members = trusted.length ? trusted : indices;
    const raw = medianSwatch(
      members,
      (i) =>
        scan.evidence?.[i]?.wallRgb ??
        scan.features[i]?.wallRgb ??
        oklabToRgb(scan.features[i].wallLab),
    );
    const adjusted = medianSwatch(members, (i) => oklabToRgb(corrected[i]));
    return {
      raw,
      adjusted,
      trusted: trusted.length,
      choices: pool?.length === 0 ? [] : rankedSwatches(adjusted, pool, 3),
    };
  }, [scan, indices, corrected, pool]);

  const previewCounts = new Map(counts);
  if (preview && visible) {
    const n = preview.indices.length;
    previewCounts.set(preview.from, (previewCounts.get(preview.from) ?? 0) - n);
    previewCounts.set(
      preview.target,
      (previewCounts.get(preview.target) ?? 0) + n,
    );
    if ((previewCounts.get(preview.from) ?? 0) <= 0)
      previewCounts.delete(preview.from);
  }
  const shown = preview && visible ? preview.grid : grid;
  const needs = new Map<number, number>();
  for (const i of pending) needs.set(shown[i], (needs.get(shown[i]) ?? 0) + 1);

  const catalogSet = useMemo(
    () => new Set(paletteIdsForCatalog(catalogMode)),
    [catalogMode],
  );
  const target = paletteCodes.indexOf(manual.trim().toUpperCase());
  const valid = (id: number) =>
    id >= 0 &&
    catalogSet.has(id) &&
    id !== current &&
    (!pool || pool.includes(id));

  function show(id: number) {
    if (!valid(id) || !indices?.length || disabled) return;
    const next = grid.slice();
    for (const i of indices) next[i] = id;
    onPreview({ base: grid, grid: next, indices, target: id, from: current });
  }

  const activeMergeIds = useMemo(
    () => checkedMergeIds.filter((id) => counts.has(id)),
    [checkedMergeIds, counts],
  );
  const targets = activeMergeIds.filter(
    (id) => catalogSet.has(id) && (!pool || pool.includes(id)),
  );
  const resolvedMergeTarget = targets.includes(mergeTargetId)
    ? mergeTargetId
    : (targets[0] ?? -1);

  const mergePreview =
    activeMergeIds.length >= 2 && resolvedMergeTarget >= 0
      ? mergePaletteIdsInGrid(
          grid,
          activeMergeIds,
          resolvedMergeTarget,
          blocked,
        )
      : undefined;
  const hasCommunityExt = useMemo(
    () => order.some(([id]) => id >= CORE_PALETTE_COUNT),
    [order],
  );

  const swatch = (value: string) => (
    <i
      aria-hidden="true"
      className="scan-palette-dot"
      style={{ backgroundColor: value }}
    />
  );

  const formatLabel = (id: number) =>
    paletteCodes[id]
      ? `${paletteCodes[id]} ${paletteNamesZh[id] ?? ""}`.trim()
      : "";

  return (
    <details
      className="scan-swatches"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) onPreview(null);
      }}
    >
      <summary>
        实采色组与备豆 · {counts.size} 色
        {scan.result.fineClusters
          ? `（本机细簇 ${scan.result.fineClusters.length} 组）`
          : ""}
      </summary>
      {open && (
        <>
          <div className="scan-chips" role="group" aria-label="色卡范围切换">
            <button
              type="button"
              className="line5"
              aria-pressed={catalogMode === "249"}
              disabled={disabled}
              onClick={() => onCatalogMode("249")}
            >
              MARD 249 实色（默认）
            </button>
            <button
              type="button"
              className="line5"
              aria-pressed={catalogMode === "221"}
              disabled={disabled}
              onClick={() => onCatalogMode("221")}
            >
              MARD 221 核心色
            </button>
            <button
              type="button"
              className="line5"
              aria-pressed={catalogMode === "291"}
              disabled={disabled}
              onClick={() => onCatalogMode("291")}
            >
              MARD 291 全色（含珠光/夜光特殊豆）
            </button>
            {canUndoGroupEdit && (
              <button
                type="button"
                className="line5"
                disabled={disabled}
                onClick={onUndoGroupEdit}
              >
                撤销上次色组调整
              </button>
            )}
          </div>
          <p>
            {catalogMode === "221"
              ? CATALOG_MARD_221
              : catalogMode === "291"
                ? CATALOG_MARD_291
                : CATALOG_MARD_249}{" "}
            · {spec}。
            {catalogMode === "249"
              ? "默认排除珠光/温变/透明/夜光特殊豆；R1..R28 补充实色为社区参考色值，请以实物色卡为准。"
              : catalogMode === "291" || hasCommunityExt
                ? "P/Q/R/T/Y/ZG 扩展色为社区参考色值，未做实物光谱标定，请以实物色卡为准。"
                : "屏幕色仅供比对，未做实物标定。"}
            手修、锁格和推断格不参加换色。
          </p>

          <div className="scan-chips" role="group" aria-label="离线色数收敛">
            <label>
              <input
                type="checkbox"
                checked={maxColorsCap !== null}
                disabled={disabled}
                onChange={(e) =>
                  onMaxColorsCap(
                    e.target.checked
                      ? Math.min(48, Math.max(12, counts.size || 24))
                      : null,
                  )
                }
              />{" "}
              离线色数上限
            </label>
            {maxColorsCap !== null && (
              <>
                <input
                  type="range"
                  aria-label="离线最大色数"
                  min={12}
                  max={48}
                  step={1}
                  disabled={disabled}
                  value={maxColorsCap}
                  onChange={(e) => onMaxColorsCap(Number(e.target.value))}
                />
                <span>{maxColorsCap} 色（免重扫实时归并）</span>
              </>
            )}
          </div>

          <label>
            当前色组{" "}
            <select
              aria-label="当前色组"
              value={current}
              onChange={(e) => {
                const nextId = Number(e.target.value);
                setSource(nextId);
                setSelection({ grid, part: 0 });
                onPreview(null);
              }}
            >
              {!counts.has(current) && (
                <option value={current}>请重选色号</option>
              )}
              {order.map(([id, n]) => (
                <option key={id} value={id}>
                  {formatLabel(id)}
                  {!paletteCalibrated[id] ? "（扩展参考）" : ""} · {n} 颗
                </option>
              ))}
            </select>
            {current >= 0 && (
              <button
                type="button"
                className="line5"
                aria-pressed={spotlightId === current}
                onClick={() =>
                  onSpotlight(spotlightId === current ? null : current)
                }
              >
                {spotlightId === current ? "取消高亮" : "定位高亮"}
              </button>
            )}
          </label>

          {pool?.length === 0 && (
            <p role="alert">库存和预选色池没有共同色号，暂不能换色。</p>
          )}
          {part < 0 && (
            <button
              type="button"
              className="line5"
              onClick={() => {
                setSource(current);
                setSelection({ grid, part: 0 });
              }}
            >
              分组已变化，重新选择范围
            </button>
          )}
          {sample ? (
            <>
              <label>
                换色范围{" "}
                <select
                  value={part >= 0 ? part : 0}
                  onChange={(e) => {
                    setSource(current);
                    setSelection({ grid, part: Number(e.target.value) });
                    onPreview(null);
                  }}
                >
                  {groups.map((cells, i) => (
                    <option key={i} value={i}>
                      {i === 0
                        ? "全部同号"
                        : `第 ${Math.floor(cells[0] / scan.cols) + 1} 行 ${(cells[0] % scan.cols) + 1} 列附近`}{" "}
                      · {cells.length} 颗
                    </option>
                  ))}
                </select>
              </label>
              <p>
                实采 {swatch(`rgb(${sample.raw})`)} {sample.raw.join("/")}　校正{" "}
                {swatch(`rgb(${sample.adjusted})`)} {sample.adjusted.join("/")}
                　→ 当前备料 {swatch(paletteHex[current])}{" "}
                {formatLabel(current)}
                {!sample.trusted && "（缺少可信样本，仅供核对）"}
                {sample.choices[0] && sample.choices[0].id !== current && (
                  <span>
                    {" "}
                    · 最近色为 {sample.choices[0].code}，当前按
                    {indices?.some((i) => scan.result.grid[i] !== grid[i])
                      ? "人工或已采纳调整"
                      : "整组限色与合色"}
                    备料。
                  </span>
                )}
              </p>
              <div
                className="scan-chips"
                role="group"
                aria-label="相近候选色替换"
              >
                {sample.choices.map(({ id, code, nameZh, hex, delta }) => (
                  <button
                    type="button"
                    key={id}
                    disabled={disabled || !valid(id)}
                    onClick={() => show(id)}
                  >
                    {swatch(hex)} {code} {nameZh} · ΔE00 {delta.toFixed(1)}
                  </button>
                ))}
              </div>
              <div className="scan-row">
                <input
                  aria-label="指定换色色号"
                  placeholder="指定色号"
                  maxLength={12}
                  value={manual}
                  onChange={(e) => {
                    setManual(e.target.value);
                    onPreview(null);
                  }}
                />
                <button
                  className="line5"
                  type="button"
                  disabled={disabled || !valid(target)}
                  onClick={() => show(target)}
                >
                  预览换色
                </button>
              </div>
              {manual.trim() && target < 0 && (
                <p role="status">{manual} 待核验，未收录，不替换也不扣料。</p>
              )}
              {manual.trim() &&
                target >= 0 &&
                (!catalogSet.has(target) ||
                  (pool && !pool.includes(target))) && (
                  <p role="status">此色不在当前色池或库存中。</p>
                )}
            </>
          ) : (
            <p>这组没有可替换的实采格。</p>
          )}

          {preview && (
            <div className="scan-chips" role="status">
              预览 {formatLabel(preview.from)} → {formatLabel(preview.target)}，
              {preview.indices.length} 颗
              <button
                className="line5"
                type="button"
                onClick={() => onPreview(null)}
              >
                取消换色
              </button>
              <button
                className="solid5"
                type="button"
                disabled={disabled || !visible}
                onClick={onApply}
              >
                确认换色
              </button>
            </div>
          )}

          {activeMergeIds.length >= 2 && (
            <div
              className="scan-chips"
              role="group"
              aria-label="勾选色组合并栏"
            >
              <span>已勾选 {activeMergeIds.length} 个色组 → 合并为</span>
              {mergePreview && (
                <span>
                  预计调整 {mergePreview.changed} 颗，合并后用{" "}
                  {new Set(mergePreview.grid.filter((id) => id >= 0)).size} 色
                </span>
              )}
              <select
                aria-label="合并目标色号"
                value={resolvedMergeTarget}
                onChange={(e) => setMergeTargetId(Number(e.target.value))}
              >
                {targets.map((id) => (
                  <option key={id} value={id}>
                    {formatLabel(id)}（{counts.get(id) ?? 0} 颗）
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="solid5"
                disabled={disabled || !mergePreview?.changed}
                onClick={() => {
                  const merged = mergePreview;
                  if (!merged) return;
                  if (merged.changed > 0) {
                    const fromLabels = activeMergeIds
                      .filter((id) => id !== resolvedMergeTarget)
                      .map((id) => paletteCodes[id])
                      .join("+");
                    onMergeApply(
                      merged.grid,
                      `已将 ${fromLabels} 合并入 ${formatLabel(resolvedMergeTarget)}（共更新 ${merged.changed} 颗）`,
                    );
                  }
                  setCheckedMergeIds([]);
                }}
              >
                一键合并色组
              </button>
              <button
                type="button"
                className="line5"
                onClick={() => setCheckedMergeIds([])}
              >
                清空勾选
              </button>
            </div>
          )}

          <p>
            {preview && visible ? "预览稿" : "当前稿"}共{" "}
            {[...counts.values()].reduce((a, b) => a + b, 0)} 颗 · 待核对{" "}
            {pending.length} 格（含空格 {needs.get(-1) ?? 0}）
          </p>
          <div className="scan-materials">
            <table>
              <thead>
                <tr>
                  <th>合簇</th>
                  <th>色号 · 中文名</th>
                  <th>颗数</th>
                  <th>待核</th>
                  <th>库存</th>
                  <th>缺口</th>
                </tr>
              </thead>
              <tbody>
                {[...previewCounts].map(([id, n]) => {
                  const left = stock[spec + "/" + paletteCodes[id]];
                  const isChecked = activeMergeIds.includes(id);
                  return (
                    <tr key={id}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`勾选合并 ${paletteCodes[id]}`}
                          checked={isChecked}
                          disabled={disabled}
                          onChange={(e) => {
                            setCheckedMergeIds((prev) =>
                              e.target.checked
                                ? [...new Set([...prev, id])]
                                : prev.filter((x) => x !== id),
                            );
                          }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="scan-swatch-link"
                          aria-pressed={spotlightId === id}
                          onClick={() => {
                            setSource(id);
                            setSelection({ grid, part: 0 });
                            onSpotlight(spotlightId === id ? null : id);
                          }}
                        >
                          {swatch(paletteHex[id])} {formatLabel(id)}
                          {!paletteCalibrated[id] ? "*" : ""}
                        </button>
                      </td>
                      <td>{n}</td>
                      <td>{needs.get(id) ?? 0}</td>
                      <td>{left ?? "未录"}</td>
                      <td>{left == null ? "—" : Math.max(0, n - left)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </details>
  );
}
