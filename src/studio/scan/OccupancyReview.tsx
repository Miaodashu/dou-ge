import { useState } from "react";
import { paletteCodes } from "../../algorithm/color";
import { Popup } from "../common";

export type Proposal = {
  before: number[];
  after: number[];
  cols: number;
  description?: string;
  resolve: (selection: Set<number> | null) => void;
};

export function OccupancyReview({
  proposal,
  finish,
}: {
  proposal: Proposal;
  finish: Proposal["resolve"];
}) {
  const { before, after, cols, description } = proposal;
  const [chosen, setChosen] = useState(new Set<number>());
  const changed = before.flatMap((id, i) => (id !== after[i] ? [i] : []));
  const occupancy = changed.filter((i) => before[i] < 0 !== after[i] < 0);
  const addedIndices = occupancy.filter((i) => before[i] < 0);
  const deletedIndices = occupancy.filter((i) => before[i] >= 0);
  const recolored = changed.length - occupancy.length;
  const added = [...chosen].filter((i) => before[i] < 0).length;
  return (
    <Popup title="核对增删格" close={() => finish(null)}>
      <p>
        {description}增删默认全部拒绝，未勾选位置保留原格。确认时一并应用{" "}
        {recolored} 格改色，可撤销。
      </p>
      <div className="scan-chips" role="group" aria-label="增删批量选择">
        <button
          type="button"
          className="line5"
          disabled={chosen.size === occupancy.length}
          onClick={() => setChosen(new Set(occupancy))}
        >
          全选增删（{occupancy.length} 格）
        </button>
        {addedIndices.length > 0 && deletedIndices.length > 0 && (
          <>
            <button
              type="button"
              className="line5"
              onClick={() => setChosen(new Set(addedIndices))}
            >
              仅选新增（{addedIndices.length} 格）
            </button>
            <button
              type="button"
              className="line5"
              onClick={() => setChosen(new Set(deletedIndices))}
            >
              仅选删除（{deletedIndices.length} 格）
            </button>
          </>
        )}
        <button
          type="button"
          className="line5"
          disabled={!chosen.size}
          onClick={() => setChosen(new Set())}
        >
          清空勾选
        </button>
      </div>
      <div style={{ maxHeight: "45vh", overflowY: "auto" }}>
        {occupancy.map((i) => (
          <label key={i} className="row5" style={{ padding: "6px 0" }}>
            <input
              type="checkbox"
              checked={chosen.has(i)}
              onChange={() =>
                setChosen((prev) => {
                  const next = new Set(prev);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })
              }
            />
            第 {Math.floor(i / cols) + 1} 行第 {(i % cols) + 1} 列 ·{" "}
            {before[i] < 0 ? "新增" : "删除"} {paletteCodes[before[i]] ?? "空"}{" "}
            → {paletteCodes[after[i]] ?? "空"}
          </label>
        ))}
      </div>
      <p role="status">
        新增 {added} 格，删除 {chosen.size - added} 格，保留{" "}
        {occupancy.length - chosen.size} 格，最终修改 {chosen.size + recolored}{" "}
        格。
      </p>
      <div className="row5" style={{ flexWrap: "wrap" }}>
        <button type="button" onClick={() => finish(null)}>
          取消并保留原稿
        </button>
        <button
          type="button"
          disabled={!chosen.size && !recolored}
          onClick={() => finish(chosen)}
        >
          {!chosen.size && recolored > 0
            ? `仅应用 ${recolored} 格改色（不增删）`
            : "应用所选改动"}
        </button>
      </div>
    </Popup>
  );
}
