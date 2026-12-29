import type { Dispatch, SetStateAction } from "react";
import { paletteCodes, paletteNamesZh } from "../../algorithm/color";
import type { PickMode } from "./ScanReviewGrid";
import type { Region } from "./scan-geometry";

export type PendingBgCalibration = {
  cellIndex: number;
  beforeBeads: number;
  afterBeads: number;
  changedCount: number;
};

export function ScanCalibrationPanel({
  pickMode,
  setPickMode,
  anchorColor,
  setAnchorColor,
  overlayOn,
  showOverlay,
  manualEraseCount,
  manualPaintCount,
  seedCount,
  anchorCount,
  pendingBgCalibration,
  onApplyBgCalibration,
  onEraseOnlyFromPending,
  onCancelBgCalibration,
  onUndoBgCalibration,
  canUndoBgCalibration,
  clearCalibration,
  manualInpaintRegions,
  setManualInpaintRegions,
  retune,
}: {
  pickMode: PickMode;
  setPickMode: (mode: PickMode) => void;
  anchorColor: string;
  setAnchorColor: (color: string) => void;
  overlayOn: boolean;
  showOverlay: () => void;
  manualEraseCount: number;
  manualPaintCount: number;
  seedCount: number;
  anchorCount: number;
  pendingBgCalibration: PendingBgCalibration | null;
  onApplyBgCalibration: () => void;
  onEraseOnlyFromPending: () => void;
  onCancelBgCalibration: () => void;
  onUndoBgCalibration: () => void;
  canUndoBgCalibration: boolean;
  clearCalibration: () => void;
  manualInpaintRegions: Region[];
  setManualInpaintRegions: Dispatch<SetStateAction<Region[]>>;
  retune: () => void;
}) {
  const hasAnyMarks =
    manualEraseCount > 0 ||
    manualPaintCount > 0 ||
    seedCount > 0 ||
    anchorCount > 0;

  return (
    <div className="scan-calibration-wrap">
      <div className="scan-row">
        <span>单格修正</span>
        <div className="scan-chips" role="group" aria-label="单格修正">
          <button
            type="button"
            aria-pressed={pickMode === "erase_cell"}
            onClick={() =>
              setPickMode(pickMode === "erase_cell" ? "none" : "erase_cell")
            }
          >
            点格擦空
            {manualEraseCount ? `（${manualEraseCount}）` : ""}
          </button>
          <button
            type="button"
            aria-pressed={pickMode === "paint_cell"}
            onClick={() =>
              setPickMode(pickMode === "paint_cell" ? "none" : "paint_cell")
            }
          >
            点格改色 {anchorColor}
            {manualPaintCount ? `（${manualPaintCount}）` : ""}
          </button>
          <button
            type="button"
            aria-pressed={pickMode === "sample_ref"}
            onClick={() =>
              setPickMode(pickMode === "sample_ref" ? "none" : "sample_ref")
            }
          >
            吸参考图取色
          </button>
          <label className="scan-anchor-pick">
            <span>色号</span>
            <select
              aria-label="校色锚点色号"
              value={anchorColor}
              onChange={(e) => {
                setAnchorColor(e.target.value);
                if (pickMode !== "paint_cell") {
                  setPickMode("calibrate_color");
                }
              }}
            >
              {paletteCodes.map((code, idx) => (
                <option key={code} value={code}>
                  {code} {paletteNamesZh[idx]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="scan-row">
        <span>全盘校准</span>
        <div className="scan-chips" role="group" aria-label="点格标定">
          <button
            type="button"
            aria-pressed={pickMode === "calibrate_empty"}
            onClick={() =>
              setPickMode(
                pickMode === "calibrate_empty" ? "none" : "calibrate_empty",
              )
            }
          >
            吸取背景校准全盘
            {seedCount ? `（${seedCount}）` : ""}
          </button>
          {canUndoBgCalibration && (
            <button type="button" onClick={onUndoBgCalibration}>
              撤回背景校准
            </button>
          )}
          <button
            type="button"
            aria-pressed={
              pickMode === "calibrate_color" && anchorColor === "H1"
            }
            onClick={() => {
              setAnchorColor("H1");
              setPickMode(
                pickMode === "calibrate_color" && anchorColor === "H1"
                  ? "none"
                  : "calibrate_color",
              );
            }}
          >
            指认白豆 H1
          </button>
          <button
            type="button"
            aria-pressed={
              pickMode === "calibrate_color" && anchorColor === "H7"
            }
            onClick={() => {
              setAnchorColor("H7");
              setPickMode(
                pickMode === "calibrate_color" && anchorColor === "H7"
                  ? "none"
                  : "calibrate_color",
              );
            }}
          >
            指认黑豆 H7
          </button>
          <button
            type="button"
            aria-pressed={pickMode === "calibrate_color"}
            onClick={() =>
              setPickMode(
                pickMode === "calibrate_color" ? "none" : "calibrate_color",
              )
            }
          >
            指认所选色 {anchorColor}
          </button>
          <button
            type="button"
            aria-pressed={pickMode === "inpaint"}
            onClick={() => {
              if (pickMode !== "inpaint" && !overlayOn) {
                showOverlay();
              }
              setPickMode(pickMode === "inpaint" ? "none" : "inpaint");
            }}
          >
            框选去水印/反光
            {manualInpaintRegions.length
              ? `（${manualInpaintRegions.length}）`
              : ""}
          </button>
          {manualInpaintRegions.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => {
                  retune();
                  setManualInpaintRegions((prev) => prev.slice(0, -1));
                }}
              >
                撤销选框
              </button>
              <button
                type="button"
                onClick={() => {
                  retune();
                  setManualInpaintRegions([]);
                  if (pickMode === "inpaint") setPickMode("none");
                }}
              >
                清空去污框
              </button>
            </>
          )}
          {hasAnyMarks && (
            <button
              type="button"
              onClick={() => {
                clearCalibration();
                if (
                  pickMode === "erase_cell" ||
                  pickMode === "paint_cell" ||
                  pickMode === "calibrate_empty" ||
                  pickMode === "calibrate_color"
                ) {
                  setPickMode("none");
                }
              }}
            >
              清除标定
            </button>
          )}
        </div>
      </div>

      {pendingBgCalibration && (
        <div
          className="scan-inline-confirm"
          role="region"
          aria-label="背景校准预览确认"
        >
          <span>
            以此格校准全盘背景将改变 {pendingBgCalibration.changedCount} 格（豆数{" "}
            {pendingBgCalibration.beforeBeads} → {pendingBgCalibration.afterBeads}）
          </span>
          <div className="scan-chips">
            <button
              type="button"
              className="solid5"
              onClick={onApplyBgCalibration}
            >
              应用全盘校准
            </button>
            <button type="button" onClick={onEraseOnlyFromPending}>
              仅擦空此格
            </button>
            <button type="button" onClick={onCancelBgCalibration}>
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
