import type { Dispatch, SetStateAction } from "react";
import { paletteCodes } from "../../algorithm/color";
import type { PickMode } from "./ScanReviewGrid";
import type { Region } from "./scan-geometry";

export function ScanCalibrationPanel({
  pickMode,
  setPickMode,
  anchorColor,
  setAnchorColor,
  overlayOn,
  showOverlay,
  seedCount,
  anchorCount,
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
  seedCount: number;
  anchorCount: number;
  clearCalibration: () => void;
  manualInpaintRegions: Region[];
  setManualInpaintRegions: Dispatch<SetStateAction<Region[]>>;
  retune: () => void;
}) {
  return (
    <div className="scan-row">
      <span>点格标定</span>
      <div className="scan-chips" role="group" aria-label="点格标定">
        <button
          type="button"
          aria-pressed={pickMode === "empty"}
          onClick={() => setPickMode(pickMode === "empty" ? "none" : "empty")}
        >
          吸取空钉位
          {seedCount ? `（${seedCount}）` : ""}
        </button>
        <button
          type="button"
          aria-pressed={pickMode === "color" && anchorColor === "H1"}
          onClick={() => {
            setAnchorColor("H1");
            setPickMode(
              pickMode === "color" && anchorColor === "H1" ? "none" : "color",
            );
          }}
        >
          指认白豆 H1
        </button>
        <button
          type="button"
          aria-pressed={pickMode === "color" && anchorColor === "H7"}
          onClick={() => {
            setAnchorColor("H7");
            setPickMode(
              pickMode === "color" && anchorColor === "H7" ? "none" : "color",
            );
          }}
        >
          指认黑豆 H7
        </button>
        <label className="scan-anchor-pick">
          <span>校色色号</span>
          <select
            aria-label="校色锚点色号"
            value={anchorColor}
            onChange={(e) => {
              setAnchorColor(e.target.value);
              setPickMode("color");
            }}
          >
            {paletteCodes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          aria-pressed={pickMode === "color"}
          onClick={() => setPickMode(pickMode === "color" ? "none" : "color")}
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
        {(seedCount > 0 || anchorCount > 0) && (
          <button
            type="button"
            onClick={() => {
              retune();
              clearCalibration();
              if (pickMode === "empty" || pickMode === "color") {
                setPickMode("none");
              }
            }}
          >
            清除标定
          </button>
        )}
      </div>
    </div>
  );
}
