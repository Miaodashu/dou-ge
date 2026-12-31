import {
  paletteCodes,
  paletteHex,
  paletteNamesZh,
} from "../../algorithm/color";
import type { ReviewIssue } from "../AI";

const labels = {
  color: "色号可能偏差",
  missing: "可能漏豆",
  extra: "可能多豆",
  occluded: "遮挡或反光",
  alignment: "网格可能错位",
};

export function ScanPhotoReview({
  issues,
  index,
  onIndex,
  photo,
  grid,
  fills,
  cols,
  rows,
}: {
  issues: ReviewIssue[];
  index: number;
  onIndex: (index: number) => void;
  photo: string;
  grid: number[];
  fills?: string[];
  cols: number;
  rows: number;
}) {
  const n = issues.length;
  if (!n)
    return (
      <p className="scan-hint">原图复核完成，当前没有待核对的 AI 标记。</p>
    );
  const pos = index % n;
  const { cellIndex, kind } = issues[pos];
  const x = cellIndex % cols;
  const y = Math.floor(cellIndex / cols);
  const id = grid[cellIndex];
  const codeText =
    id >= 0 && paletteCodes[id]
      ? `${paletteCodes[id]} ${paletteNamesZh[id] ?? ""}`.trim()
      : "空格";
  // SVG viewBox keeps both 5x5 patches centred on the same cell even at the edges.
  return (
    <section className="scan-photo-review" aria-label="AI 原图复核">
      <svg viewBox={`${x - 2} ${y - 2} 5 5`} role="img" aria-label="原图局部">
        <image
          href={photo}
          width={cols}
          height={rows}
          preserveAspectRatio="none"
        />
        <rect
          x={x}
          y={y}
          width="1"
          height="1"
          fill="none"
          stroke="#00e4ff"
          strokeWidth=".075"
        />
      </svg>
      <svg viewBox={`${x - 2} ${y - 2} 5 5`} role="img" aria-label="成稿局部">
        {Array.from({ length: 25 }, (_, k) => {
          const c = x + (k % 5) - 2,
            r = y + Math.floor(k / 5) - 2;
          if (c < 0 || r < 0 || c >= cols || r >= rows) return null;
          return (
            <rect
              key={k}
              x={c}
              y={r}
              width="1"
              height="1"
              fill={
                fills?.[r * cols + c] ||
                paletteHex[grid[r * cols + c]] ||
                "#cdd3d9"
              }
              stroke={k === 12 ? "#00e4ff" : "none"}
              strokeWidth=".075"
            />
          );
        })}
      </svg>
      <div aria-live="polite">
        <b>
          {labels[kind]} · {pos + 1}/{n}
        </b>
        <div>
          第 {y + 1} 行 · 第 {x + 1} 列 · {codeText}
        </div>
        <small>左图为原照，右图为成稿。复核仅作标记。</small>
      </div>
      {n > 1 && (
        <div className="scan-chips">
          <button type="button" onClick={() => onIndex((pos + n - 1) % n)}>
            上一处
          </button>
          <button type="button" onClick={() => onIndex((pos + 1) % n)}>
            下一处
          </button>
        </div>
      )}
    </section>
  );
}
