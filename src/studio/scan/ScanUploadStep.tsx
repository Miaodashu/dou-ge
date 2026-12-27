import type { RefObject } from "react";
import type { BoardScanKind } from "../../algorithm/board-scan";
import { describeDeploymentPrivacy } from "../AI";
import {
  readImagePixels,
  validateImageFile,
  withDecodedFile,
} from "../image-io";

// Off-screen decode limit. A 12 MP phone photo is plenty; anything larger only
// costs memory and the warp never needs more.
const MAX_EDGE = 2400;

const SIZE_PRESETS: { label: string; w: number; h: number }[] = [
  { label: "29×29", w: 29, h: 29 },
  { label: "52×52", w: 52, h: 52 },
  { label: "50×50", w: 50, h: 50 },
  { label: "28×28", w: 28, h: 28 },
];

const SPEC_26 = "MARD · 2.6 mm";
const SPEC_5 = "MARD · 5 mm";

// 29×29, 28×28 and 58×58 (2×2 5mm spliced boards) are 5 mm pegboards;
// denser 52×52/50×50/78×78/104×104 presets are 2.6 mm.
export function specForSize(w: number, h: number): string {
  return (w === 29 && h === 29) ||
    (w === 28 && h === 28) ||
    (w === 58 && h === 58)
    ? SPEC_5
    : SPEC_26;
}

export async function loadImageFile(file: File, signal: AbortSignal) {
  // Phone photos may have any browser-decodable format.
  validateImageFile(file, {
    checkType: false,
    sizeError: "请使用不超过 32 MB 的照片",
  });
  return withDecodedFile(
    file,
    (source, width, height) => {
      const pixels = readImagePixels(source, width, height, {
        maxEdge: MAX_EDGE,
      });
      if (!pixels) throw Error("浏览器不支持 Canvas 2D");
      return pixels;
    },
    { signal },
  );
}

type KindProps = {
  kind: BoardScanKind;
  changeKind: (kind: BoardScanKind) => void;
  compact?: boolean;
};

export function ScanKindPicker({
  kind,
  changeKind,
  compact = false,
}: KindProps) {
  if (compact) {
    return (
      <>
        <span>实拍类型</span>
        <div className="scan-chips" role="group" aria-label="实拍类型">
          <button
            type="button"
            aria-pressed={kind === "pegboard_wip"}
            onClick={() => changeKind("pegboard_wip")}
          >
            还在钉板上（半成品）
          </button>
          <button
            type="button"
            aria-pressed={kind === "ironed_piece"}
            onClick={() => changeKind("ironed_piece")}
          >
            已经熨烫好（成品）
          </button>
        </div>
      </>
    );
  }

  return (
    <div className="scan-kind-cards" role="group" aria-label="实拍类型">
      <button
        type="button"
        className="scan-kind-card"
        aria-label="还在钉板上（半成品）"
        aria-describedby="scan-kind-wip-desc"
        aria-pressed={kind === "pegboard_wip"}
        onClick={() => changeKind("pegboard_wip")}
      >
        <svg
          className="scan-kind-illust"
          viewBox="0 0 40 40"
          aria-hidden="true"
        >
          <rect
            x="3"
            y="3"
            width="34"
            height="34"
            rx="6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <circle cx="13" cy="13" r="4.2" fill="currentColor" />
          <circle cx="13" cy="13" r="1.4" fill="var(--paper, #fff)" />
          <circle
            cx="27"
            cy="13"
            r="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <circle
            cx="13"
            cy="27"
            r="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <circle cx="27" cy="27" r="4.2" fill="currentColor" />
          <circle cx="27" cy="27" r="1.4" fill="var(--paper, #fff)" />
        </svg>
        <span className="scan-kind-copy">
          <b>还在钉板上（半成品）</b>
          <small id="scan-kind-wip-desc">可见空钉柱 · 垫板摆豆图</small>
        </span>
      </button>
      <button
        type="button"
        className="scan-kind-card"
        aria-label="已经熨烫好（成品）"
        aria-describedby="scan-kind-ironed-desc"
        aria-pressed={kind === "ironed_piece"}
        onClick={() => changeKind("ironed_piece")}
      >
        <svg
          className="scan-kind-illust"
          viewBox="0 0 40 40"
          aria-hidden="true"
        >
          <rect
            x="6"
            y="6"
            width="13"
            height="13"
            rx="3"
            fill="currentColor"
          />
          <rect
            x="21"
            y="6"
            width="13"
            height="13"
            rx="3"
            fill="currentColor"
            opacity="0.72"
          />
          <rect
            x="6"
            y="21"
            width="13"
            height="13"
            rx="3"
            fill="currentColor"
            opacity="0.72"
          />
          <rect
            x="21"
            y="21"
            width="13"
            height="13"
            rx="3"
            fill="currentColor"
          />
        </svg>
        <span className="scan-kind-copy">
          <b>已经熨烫好（成品）</b>
          <small id="scan-kind-ironed-desc">已烫融脱板 · 桌面或切割垫</small>
        </span>
      </button>
    </div>
  );
}

export function ScanUploadStep({
  kind,
  changeKind,
  busy,
  hasPhoto,
  sizeValid,
  cols,
  rows,
  specChoice,
  prevPhotoSize,
  headingRef,
  pick,
  onContinue,
  onSize,
  onSpec,
  onRestorePrevSize,
}: KindProps & {
  busy: boolean;
  hasPhoto: boolean;
  sizeValid: boolean;
  cols: number;
  rows: number;
  specChoice: string;
  prevPhotoSize?: { w: number; h: number; spec: string } | null;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  pick: (file?: File) => void;
  onContinue: () => void;
  onSize: (w: number, h: number) => void;
  onSpec: (spec: string) => void;
  onRestorePrevSize?: () => void;
}) {
  const privacy = describeDeploymentPrivacy();
  return (
    <section className="scan-step">
      <h3 ref={headingRef} tabIndex={-1} className="scan-step-title">
        1　选择照片与类型
      </h3>
      <p className="scan-hint">{privacy.uploadStepCopy}</p>
      <ScanKindPicker kind={kind} changeKind={changeKind} />
      <label className="scan-drop">
        <input
          type="file"
          accept="image/*"
          onChange={(e) => {
            void pick(e.target.files?.[0]);
            e.currentTarget.value = "";
          }}
          hidden
        />
        {busy ? "正在读取…" : "选择或拖入一张照片"}
      </label>
      {hasPhoto && (
        <div className="scan-actions">
          <button
            type="button"
            className="line5"
            disabled={!sizeValid || busy}
            onClick={() => sizeValid && onContinue()}
          >
            继续对齐已上传照片
          </button>
        </div>
      )}
      <div className="scan-row">
        <span>板规</span>
        <div className="scan-chips" role="group" aria-label="板规">
          {SIZE_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              aria-pressed={cols === p.w && rows === p.h}
              onClick={() => onSize(p.w, p.h)}
            >
              {p.label}
            </button>
          ))}
          {prevPhotoSize &&
            onRestorePrevSize &&
            (prevPhotoSize.w !== cols || prevPhotoSize.h !== rows) && (
              <button type="button" onClick={onRestorePrevSize}>
                沿用上张尺寸 {prevPhotoSize.w}×{prevPhotoSize.h}
              </button>
            )}
        </div>
      </div>
      <div className="scan-row">
        <span>豆径规格</span>
        <div className="scan-chips" role="group" aria-label="豆径规格">
          {[SPEC_26, SPEC_5].map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={specChoice === s}
              onClick={() => onSpec(s)}
            >
              {s === SPEC_5 ? "5 mm" : "2.6 mm"}
            </button>
          ))}
        </div>
      </div>
      <div className="scan-row">
        <label htmlFor="scan-w">宽（格）</label>
        <input
          id="scan-w"
          type="number"
          min={4}
          max={128}
          value={Number.isNaN(cols) ? "" : cols}
          onChange={(e) => onSize(e.target.valueAsNumber, rows)}
        />
        <label htmlFor="scan-h">高（格）</label>
        <input
          id="scan-h"
          type="number"
          min={4}
          max={128}
          value={Number.isNaN(rows) ? "" : rows}
          onChange={(e) => onSize(cols, e.target.valueAsNumber)}
        />
      </div>
    </section>
  );
}
