import React, { useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import { paint, colors, codes, colorNamesZh } from "../render/render";
import type { DB, Work } from "./model";
export type Shared = {
  db: DB;
  write: (d: DB) => void | Promise<boolean>;
  notify: (v: string) => void;
  open: (p: Work) => void;
};
export type Desk = Shared & { p: Work; update: (p: Work) => void };
export function Popup({
  title,
  close,
  children,
  wide = false,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      className={"sheet5 " + (wide ? "wide5" : "")}
      ref={ref}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="row5">
        <h2 id={heading}>{title}</h2>
        <button aria-label="关闭" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Preview({
  g,
  w,
  grid = false,
}: {
  g: number[];
  w: number;
  grid?: boolean;
}) {
  return (
    <canvas
      className="thumb5"
      ref={(c) => {
        if (c && g.length) paint(c, g, w, g.length / w, grid);
      }}
    />
  );
}
export function Chip({ id }: { id: number }) {
  return (
    <span
      className="chip5"
      title={codes[id] ? codes[id] + " " + colorNamesZh[id] : undefined}
    >
      <span style={{ background: colors[id] }} />
      {codes[id]}
    </span>
  );
}
export function NumberBox({
  label,
  value,
  on,
  min = 1,
  max = 128,
  disabled = false,
}: {
  label: string;
  value: number;
  on: (n: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
}) {
  return (
    <label className="num5">
      {label}
      <input
        key={value}
        type="number"
        aria-label={label}
        min={min}
        max={max}
        disabled={disabled}
        defaultValue={value}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const v = e.target.value.trim()
            ? Math.min(max, Math.max(min, Math.round(+e.target.value)))
            : value;
          e.target.value = String(v);
          if (v !== value) on(v);
        }}
      />
    </label>
  );
}
export function Range({
  label,
  v,
  on,
  min = 0,
  max = 100,
  unit = "%",
}: {
  label: string;
  v: number;
  on: (v: number) => void;
  min?: number;
  max?: number;
  unit?: string;
}) {
  return (
    <label className="range5">
      <span>{label}</span>{" "}
      <b>
        {v}
        {unit}
      </b>
      <input
        aria-label={label}
        type="range"
        value={v}
        min={min}
        max={max}
        onChange={(e) => on(+e.target.value)}
      />
    </label>
  );
}
export function pickFile(
  fn: (f: File) => Promise<void>,
  notify: (s: string) => void,
  accept = "image/png,image/jpeg,image/webp",
) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) fn(f).catch((e) => notify(e.message || "读取失败"));
  };
  input.click();
}
