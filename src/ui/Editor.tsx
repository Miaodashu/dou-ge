import { Tune } from "./Tune";
import { useRef, useState } from "react";
import { codes, colors, modes, paint, stats } from "../render/render";
import { type Trial, diff, stroke } from "../storage/records";
export function Editor({
  tune = false,
  paired = false,
  locked,
  row,
  index,
  save,
  back,
}: {
  tune?: boolean;
  paired?: boolean;
  locked?: Set<number>;
  row: Trial;
  index: number;
  save: (g: number[]) => Promise<void>;
  back: () => void;
}) {
  const { w, h } = row.config,
    original = row.grids[index],
    saved = row.edits[index] ?? original;
  const [tuning, setTuning] = useState(tune);
  const [grid, set] = useState(saved),
    [tool, T] = useState("画笔"),
    [color, C] = useState(stats(saved)[0]?.[0] ?? 0),
    [query, Q] = useState(""),
    [zoom, Z] = useState(1),
    [view, V] = useState("修图"),
    [status, M] = useState("");
  const undo = useRef<number[][]>([]),
    redo = useRef<number[][]>([]),
    last = useRef(-1),
    latest = useRef(grid);
  function show(g: number[]) {
    if (locked) g = g.map((id, i) => (locked.has(i) ? saved[i] : id));
    latest.current = g;
    set(g);
    M("");
    V("修图");
  }
  function push() {
    undo.current.push(latest.current);
    if (undo.current.length > 80) undo.current.shift();
    redo.current = [];
  }
  const changed = diff(original, grid, w),
    dirty = grid.some((v, i) => v !== saved[i]);
  const visible = locked && view === "原稿" ? original : grid;
  const usage = stats(visible);
  function download() {
    const c = document.createElement("canvas");
    paint(c, visible, w, h, true, true);
    const a = document.createElement("a");
    a.href = c.toDataURL();
    a.download =
      "豆格-" +
      (locked ? "质量试验" : modes[index]) +
      "-" +
      (locked ? view : "修图") +
      ".png";
    a.click();
  }
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) * w) / rect.width),
      y = Math.floor(((e.clientY - rect.top) * h) / rect.height);
    if (x < 0 || x >= w || y < 0 || y >= h) return -1;
    return y * w + x;
  }
  function apply(i: number) {
    if (i === -1 || last.current === i) return;
    show(
      stroke(
        latest.current,
        w,
        last.current < 0 ? i : last.current,
        i,
        tool === "橡皮" ? -1 : color,
      ),
    );
    last.current = i;
  }
  return (
    <div className="editor">
      <div className="row">
        <button
          onClick={() => {
            if ((!dirty && !tuning) || confirm("放弃未保存的修改？")) back();
          }}
        >
          ‹ 返回
        </button>
        <h3>
          {tuning && "智能精修 · "}
          {paired
            ? "配对试修 · 另一稿"
            : locked
              ? "质量试验 · 当前稿"
              : modes[index]}{" "}
          · {w} × {h}
        </h3>
        <button
          className="primary"
          disabled={tuning || (!dirty && !paired) || status === "保存中"}
          onClick={async () => {
            M("保存中");
            try {
              await save(grid);
              M("已保存");
            } catch {
              M("保存失败，请先导出");
            }
          }}
        >
          {status || (paired && !dirty ? "确认无需再修" : "保存修图")}
        </button>
      </div>
      {tuning ? (
        <Tune
          locked={locked}
          row={row}
          grid={grid}
          index={index}
          finish={(result) => {
            if (result) {
              push();
              show(result);
            }
            setTuning(false);
          }}
        />
      ) : (
        <>
          <div className="actions">
            <button className="on" onClick={() => setTuning(true)}>
              智能精修
            </button>
            {["画笔", "橡皮", "吸管", "同色替换", "移动"].map((t) => (
              <button
                key={t}
                className={t === tool ? "on" : ""}
                onClick={() => {
                  T(t);
                  V("修图");
                }}
              >
                {t}
              </button>
            ))}
            <button
              disabled={!undo.current.length}
              onClick={() => {
                redo.current.push(grid);
                show(undo.current.pop()!);
              }}
            >
              撤销
            </button>
            <button
              disabled={!redo.current.length}
              onClick={() => {
                undo.current.push(grid);
                show(redo.current.pop()!);
              }}
            >
              重做
            </button>
            <button onClick={() => Z(Math.max(1, zoom - 1))}>−</button>
            {zoom}×<button onClick={() => Z(Math.min(6, zoom + 1))}>＋</button>
          </div>
          <div className="editbody">
            <div>
              <div className="paper checker">
                <canvas
                  style={{
                    width: zoom * 100 + "%",
                    touchAction: tool === "移动" ? "auto" : "none",
                    cursor: tool === "移动" ? "grab" : "crosshair",
                  }}
                  ref={(c) => {
                    if (c)
                      paint(c, view === "原稿" ? original : grid, w, h, true);
                  }}
                  onPointerDown={(e) => {
                    if (!e.isPrimary || tool === "移动" || view === "原稿")
                      return;
                    const i = point(e);
                    if (i < 0) return;
                    const id = grid[i];
                    if (tool === "吸管") {
                      if (id >= 0) {
                        C(id);
                        T("画笔");
                      }
                      return;
                    }
                    if (tool === "同色替换") {
                      if (id >= 0 && id !== color) {
                        push();
                        show(grid.map((x) => (x === id ? color : x)));
                      }
                      return;
                    }
                    e.currentTarget.setPointerCapture(e.pointerId);
                    push();
                    last.current = -1;
                    apply(i);
                  }}
                  onPointerMove={(e) => {
                    if (
                      e.currentTarget.hasPointerCapture(e.pointerId) &&
                      last.current >= 0
                    )
                      apply(point(e));
                  }}
                  onLostPointerCapture={() => {
                    last.current = -1;
                  }}
                />
              </div>
              <div className="actions">
                {["原稿", "修图"].map((t) => (
                  <button
                    key={t}
                    className={t === view ? "on" : ""}
                    onClick={() => V(t)}
                  >
                    {t}
                  </button>
                ))}
                <small>
                  {locked &&
                    locked.size > 0 &&
                    "锁定 " + locked.size + " 格 · "}{" "}
                  {usage.length > row.config.max && "超出自动色数上限 · "}改动{" "}
                  {changed.length} 格 · {usage.length} 色 ·{" "}
                  {visible.filter((i) => i >= 0).length} 颗
                </small>
              </div>
              {changed.length > 0 && (
                <details>
                  <summary>查看修改明细</summary>
                  {changed.map((d) => (
                    <p key={d.y * w + d.x}>
                      第 {d.y} 行 第 {d.x} 列　{codes[d.from] ?? "空"} →{" "}
                      {codes[d.to] ?? "空"}
                    </p>
                  ))}
                </details>
              )}
            </div>
            <div className="tools">
              {row.image && <img src={row.image} alt="参考原图" />}
              <div className="row">
                <h3>
                  <i style={{ background: colors[color] }} /> {codes[color]}
                </h3>
                <button disabled={!usage.length} onClick={download}>
                  {locked && view === "原稿" ? "导出原稿 PNG" : "导出修图 PNG"}
                </button>
              </div>
              <p>
                {tool === "同色替换"
                  ? "先选目标色，再点画布中的一种豆色。"
                  : view === "原稿"
                    ? "原稿只读，切回修图后可编辑。"
                    : "优先显示已用色，放大后可选移动工具。"}
              </p>
              <input
                placeholder="搜索 MARD 色号"
                value={query}
                onChange={(e) => Q(e.target.value.toUpperCase())}
              />
              <div className="chips">
                {[
                  ...new Set([
                    ...usage.map(([i]) => i),
                    ...codes.map((_, i) => i),
                  ]),
                ]
                  .filter((i) => codes[i].includes(query))
                  .map((i) => (
                    <button
                      className={color === i ? "on" : ""}
                      key={i}
                      onClick={() => {
                        C(i);
                        if (tool !== "同色替换") T("画笔");
                        V("修图");
                      }}
                    >
                      <i style={{ background: colors[i] }} />
                      {codes[i]}
                    </button>
                  ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
