import {
  analyze,
  suggest,
  pairs,
  fixes,
  type Fix,
  type Evidence,
} from "../algorithm/smart";
import { useEffect, useRef, useState, useMemo } from "react";
import { codes, colors, modes, paint, stats } from "../render/render";
import { retouch, selection, type Adjustment } from "../algorithm/retouch";
import type { Trial } from "../storage/records";

export function Tune({
  locked,
  row,
  index,
  grid,
  finish,
}: {
  locked?: Set<number>;
  row: Trial;
  index: number;
  grid: number[];
  finish: (result?: number[]) => void;
}) {
  const { w, h } = row.config;
  const [kind, K] = useState<Adjustment["kind"] | "自动精修">("自动精修"),
    [level, L] = useState(55),
    [box, B] = useState([0, w * h - 1]),
    [offset, O] = useState([0, 0]),
    [marks, setMarks] = useState(false),
    [before, A] = useState(false),
    [alpha, H] = useState(0),
    [protect, P] = useState(true),
    [zoom, Z] = useState(1),
    [pan, D] = useState(false),
    [from, F] = useState(stats(grid)[0]?.[0] ?? 0),
    [to, T] = useState(stats(grid)[1]?.[0] ?? 0),
    [source, S] = useState(index === 6 ? 7 : 6);
  const anchor = useRef(-1);
  const area = selection(box[0], box[1], w);
  const full = area.width === w && area.height === h;
  const original = row.grids[index];
  const [evidence, setEvidence] = useState<Evidence[] | null>(),
    [enabled, setEnabled] = useState<Fix[]>(fixes),
    [skip, setSkip] = useState<number[]>([]);
  useEffect(() => {
    let live = true;
    if (!row.image) {
      setEvidence(null);
      return;
    }
    analyze(row.image, w, h).then(
      (ref) => {
        if (live) setEvidence(ref);
      },
      () => {
        if (live) setEvidence(null);
      },
    );
    return () => {
      live = false;
    };
  }, [row.image, w, h]);
  const merges = useMemo(() => pairs(grid, w), [grid, w]);
  const ideas = useMemo(
    () => suggest(grid, w, evidence ?? undefined, level),
    [grid, w, evidence, level],
  );
  const visible = ideas.filter((p) =>
    p.changes.every(([i]) => {
      const x = i % w,
        y = Math.floor(i / w);
      return (
        !locked?.has(i) &&
        x >= area.x &&
        x < area.x + area.width &&
        y >= area.y &&
        y < area.y + area.height &&
        (!protect || grid[i] === original[i])
      );
    }),
  );
  const raw =
    (() => {
      if (kind === "自动精修") {
        const out = grid.slice();
        for (const p of visible)
          if (enabled.includes(p.kind) && !skip.includes(p.changes[0][0]))
            for (const [i, id] of p.changes) out[i] = id;
        return out;
      }
      return null;
    })() ?? manualResult();
  const result = locked
    ? raw.map((v, i) => (locked.has(i) ? grid[i] : v))
    : raw;
  function manualResult() {
    if (kind === "自动精修") return grid;
    const op: Adjustment =
      kind === "净化杂色"
        ? { kind, strength: level }
        : kind === "局部换色"
          ? { kind, from, to }
          : kind === "五官微移"
            ? { kind, dx: offset[0], dy: offset[1] }
            : { kind, source: row.grids[source] ?? grid };
    return full && (kind === "五官微移" || kind === "借用方案")
      ? grid
      : retouch(
          grid,
          w,
          selection(box[0], box[1], w),
          op,
          protect ? original : undefined,
        );
  }
  const count = result.reduce((n, id, i) => n + Number(id !== grid[i]), 0);
  const used = stats(grid).map(([id]) => id);
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return (
      Math.min(
        h - 1,
        Math.max(0, Math.floor(((e.clientY - r.top) * h) / r.height)),
      ) *
        w +
      Math.min(
        w - 1,
        Math.max(0, Math.floor(((e.clientX - r.left) * w) / r.width)),
      )
    );
  }
  return (
    <div className="tune">
      <div className="actions">
        {(
          ["自动精修", "净化杂色", "五官微移", "借用方案", "局部换色"] as const
        ).map((t) => (
          <button
            key={t}
            className={kind === t ? "on" : ""}
            onClick={() => {
              K(t);
              A(false);
              D(false);
            }}
          >
            {t}
          </button>
        ))}
      </div>
      <div className="tuneLayout">
        <div>
          <div className="actions">
            <button onClick={() => Z(Math.max(1, zoom - 1))}>−</button>
            {zoom}×<button onClick={() => Z(Math.min(6, zoom + 1))}>＋</button>
            <button className={pan ? "on" : ""} onClick={() => D(!pan)}>
              {pan ? "切回框选" : "移动画布"}
            </button>
            <button
              onClick={() => {
                B([0, w * h - 1]);
                O([0, 0]);
                D(false);
              }}
            >
              清除选区
            </button>
            {row.image && (
              <label>
                原图叠加 {alpha}%{" "}
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={alpha}
                  onChange={(e) => H(+e.target.value)}
                />
              </label>
            )}
          </div>
          <div className="paper checker">
            <div style={{ position: "relative", width: zoom * 100 + "%" }}>
              <canvas
                aria-label="拖动框选调优区域"
                style={{
                  width: "100%",
                  touchAction: pan ? "auto" : "none",
                  cursor: pan ? "grab" : "crosshair",
                }}
                ref={(c) => {
                  if (!c) return;
                  paint(c, before ? grid : result, w, h, zoom > 1);
                  if (marks) {
                    const ctx = c.getContext("2d")!,
                      size = c.width / w;
                    ctx.strokeStyle = "#ff3874";
                    ctx.lineWidth = Math.max(1, size / 7);
                    result.forEach((id, i) => {
                      if (id !== grid[i])
                        ctx.strokeRect(
                          ((i % w) + 0.1) * size,
                          (Math.floor(i / w) + 0.1) * size,
                          size * 0.8,
                          size * 0.8,
                        );
                    });
                  }
                }}
                onPointerDown={(e) => {
                  if (pan || !e.isPrimary) return;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const i = point(e);
                  anchor.current = i;
                  B([i, i]);
                  O([0, 0]);
                  A(false);
                  if (kind === "局部换色" && grid[i] >= 0) F(grid[i]);
                }}
                onPointerMove={(e) => {
                  if (anchor.current >= 0 && e.isPrimary)
                    B([anchor.current, point(e)]);
                }}
                onLostPointerCapture={() => {
                  anchor.current = -1;
                }}
              />
              {row.image && alpha > 0 && (
                <img
                  alt=""
                  draggable={false}
                  src={row.image}
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    opacity: alpha / 100,
                    pointerEvents: "none",
                  }}
                />
              )}
              {!full && (
                <div
                  className="tuneBox"
                  style={{
                    left: (100 * area.x) / w + "%",
                    top: (100 * area.y) / h + "%",
                    width: (100 * area.width) / w + "%",
                    height: (100 * area.height) / h + "%",
                  }}
                />
              )}
            </div>
          </div>
        </div>
        <div className="tunePanel">
          <strong>
            {full ? "全图" : area.width + " × " + area.height + " 格选区"} ·
            预计改动 {count} 格
          </strong>
          <p>
            {pan
              ? "拖动画布查看，切回框选可重新选区。"
              : kind === "自动精修"
                ? evidence === undefined
                  ? "正在读取取景原图…"
                  : evidence
                    ? "根据原图寻找错位的深色小块、断线和碎色。拖动框选可只修局部。"
                    : "缺少可读取的原图，当前仅整理色块。"
                : kind === "净化杂色"
                  ? "拖动框选可只处理局部。默认只合并孤立近色。强度达到 75% 后也会处理相连碎色，建议框选衣服或头发。"
                  : kind === "五官微移"
                    ? "框住眼睛或嘴巴，四周留出一两格肤色。选区内平移，边缘颜色延伸补位，超出部分会裁掉。"
                    : kind === "借用方案"
                      ? "框选五官，试用同一原图的其他生成结果。会替换选区内的颜色和空格。"
                      : "从要替换的颜色上拖动框选，或直接选择色号。没有选区时会替换全图同色。"}
          </p>
          {kind === "自动精修" && (
            <>
              {fixes.map((f) => (
                <label key={f}>
                  <input
                    type="checkbox"
                    disabled={!evidence && f !== "色块整理"}
                    checked={enabled.includes(f)}
                    onChange={() =>
                      setEnabled(
                        enabled.includes(f)
                          ? enabled.filter((x) => x !== f)
                          : [...enabled, f],
                      )
                    }
                  />
                  {f} · {visible.filter((p) => p.kind === f).length} 处
                </label>
              ))}
              {visible.length > 0 && (
                <details>
                  <summary>逐处选择建议 · {visible.length}</summary>
                  {visible.map((p) => {
                    const i = p.changes[0][0];
                    return (
                      <label key={i}>
                        <input
                          type="checkbox"
                          disabled={!enabled.includes(p.kind)}
                          checked={
                            enabled.includes(p.kind) && !skip.includes(i)
                          }
                          onChange={() =>
                            setSkip(
                              skip.includes(i)
                                ? skip.filter((j) => j !== i)
                                : [...skip, i],
                            )
                          }
                        />
                        {p.kind} · {Math.floor(i / w) + 1} 行 {(i % w) + 1} 列
                      </label>
                    );
                  })}
                </details>
              )}
              {evidence !== undefined && !visible.length && (
                <small>
                  当前范围没有可靠建议。可提高强度，或试用下方近色归并。
                </small>
              )}
            </>
          )}
          {(kind === "净化杂色" || kind === "自动精修") && (
            <label>
              强度 {level}%
              <input
                type="range"
                min="1"
                max="100"
                value={level}
                onChange={(e) => {
                  L(+e.target.value);
                  setSkip([]);
                  A(false);
                }}
              />
            </label>
          )}
          {kind === "五官微移" && (
            <div className="actions">
              {["←", "↑", "↓", "→"].map((t, i) => {
                const x = offset[0] + [-1, 0, 0, 1][i],
                  y = offset[1] + [0, -1, 1, 0][i];
                return (
                  <button
                    key={t}
                    disabled={
                      full ||
                      Math.abs(x) >= area.width ||
                      Math.abs(y) >= area.height
                    }
                    onClick={() => O([x, y])}
                  >
                    {t}
                  </button>
                );
              })}
              <button onClick={() => O([0, 0])}>复位</button>
              <small>
                横向 {offset[0]} · 纵向 {offset[1]}
              </small>
            </div>
          )}
          {kind === "借用方案" && (
            <div className="actions">
              {[6, 7, 8]
                .filter((i) => row.grids[i]?.length === grid.length)
                .map((i) => (
                  <button
                    key={i}
                    className={source === i ? "on" : ""}
                    onClick={() => S(i)}
                  >
                    {modes[i]}
                  </button>
                ))}
            </div>
          )}
          {kind === "局部换色" &&
            [from, to].map((id, i) => (
              <label key={i}>
                {i ? "换成" : "选中"}
                <i style={{ background: colors[id] }} />
                <select
                  value={id}
                  onChange={(e) => (i ? T : F)(+e.target.value)}
                >
                  {[
                    ...new Set(i ? [...used, ...codes.map((_, j) => j)] : used),
                  ].map((j) => (
                    <option key={j} value={j}>
                      {codes[j]}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          <label>
            <input
              type="checkbox"
              checked={marks}
              onChange={(e) => setMarks(e.target.checked)}
            />
            标出改动位置
          </label>
          {grid.some((id, i) => id !== original[i]) && (
            <label>
              <input
                type="checkbox"
                checked={protect}
                onChange={(e) => P(e.target.checked)}
              />
              保护已修改的格子
            </label>
          )}
          {full && (kind === "五官微移" || kind === "借用方案") && (
            <small>请先在图上拖动框选。</small>
          )}
          <div className="actions">
            <button className={before ? "on" : ""} onClick={() => A(!before)}>
              {before ? "查看调优后" : "对比调优前"}
            </button>
            <button onClick={() => finish()}>取消调优</button>
            <button
              className="primary"
              disabled={
                !count ||
                before ||
                (kind === "自动精修" && evidence === undefined)
              }
              onClick={() => finish(result)}
            >
              应用调优
            </button>
          </div>
          {(kind === "自动精修" || kind === "局部换色") &&
            merges.length > 0 && (
              <div className="mergeList">
                <strong>近色归并</strong>
                <p>点色对单独预览，支持框选范围。</p>
                {merges.map(({ from: a, to: b }) => (
                  <button
                    key={a + "-" + b}
                    className={
                      kind === "局部换色" &&
                      ((a === from && b === to) || (a === to && b === from))
                        ? "on"
                        : ""
                    }
                    onClick={() => {
                      K("局部换色");
                      F(a);
                      T(b);
                      A(false);
                      setMarks(true);
                    }}
                  >
                    <i style={{ background: colors[a] }} />
                    {codes[a]} → <i style={{ background: colors[b] }} />
                    {codes[b]}
                  </button>
                ))}
                {kind === "局部换色" && used.includes(to) && (
                  <button
                    onClick={() => {
                      F(to);
                      T(from);
                      A(false);
                    }}
                  >
                    交换方向
                  </button>
                )}
              </div>
            )}
          <small>应用后可撤销。点击「保存修图」才会写入记录。</small>
        </div>
      </div>
    </div>
  );
}
