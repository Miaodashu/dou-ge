import {
  CATALOG_MARD_249,
  isSpecialOpticalPaletteId,
} from "../../algorithm/color";
import { boardLayout } from "../make-tiles";

export type PrintCatalog = {
  label: string;
  // The matrix indexes this catalog, never a global palette or inferred alias.
  colors: readonly { code: string; hex: string; name?: string }[];
};

export type ChartInput = {
  title: string;
  w: number;
  h: number;
  grid: ArrayLike<number>; // row-major, -1 is empty
  catalog: PrintCatalog;
  note?: string;
  fills?: readonly string[];
  fallback?: readonly number[];
  inferred?: readonly number[];
  calibrated?: readonly boolean[];
};

function contrast(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000000" : "#ffffff";
}

const clean = (s: string) => s.replace(/[\r\n\t]/g, " ").trim();
export const frontColors = 24;
const appendixColors = 96;

// Capture all inputs before starting any asynchronous export. PNG, PDF, and
// standalone interactive HTML consume this one immutable snapshot.
export function makeChart(input: ChartInput) {
  const { w, h, catalog } = input;
  if (
    ![w, h].every((n) => Number.isInteger(n) && n >= 1 && n <= 128) ||
    input.grid.length !== w * h
  )
    throw Error("图纸尺寸与格数不符");
  const codes = new Set<string>();
  const colors = Object.freeze(
    catalog.colors.map(({ code, hex, name }) => {
      if (
        !/^[A-Za-z0-9-]{1,6}$/.test(code) ||
        codes.has(code) ||
        !/^#[\da-f]{6}$/i.test(hex)
      )
        throw Error("色卡的色号或颜色无效，请核对目录");
      codes.add(code);
      return Object.freeze({
        code,
        hex: hex.toLowerCase(),
        name: clean(name ?? "") || "未命名",
        ink: contrast(hex),
      });
    }),
  );
  const grid = Object.freeze(Array.from(input.grid));
  for (const id of grid) {
    if (
      !Number.isInteger(id) ||
      id < -1 ||
      id >= colors.length ||
      (catalog.label === CATALOG_MARD_249 && isSpecialOpticalPaletteId(id))
    )
      throw Error("确认稿包含当前色卡中不存在的色号，请核对色卡版本");
  }

  if (
    input.fills &&
    (input.fills.length !== grid.length ||
      input.fills.some((s, i) =>
        grid[i] < 0 ? s !== "" : !/^#[\da-f]{6}$/i.test(s),
      ))
  )
    throw Error("实采显示层与确认稿不匹配");
  const fills =
    input.fills &&
    Object.freeze(
      input.fills.map((hex) =>
        Object.freeze({ hex, ink: hex ? contrast(hex) : "#000000" }),
      ),
    );
  const fallback = new Set(input.fallback);
  for (const i of fallback)
    if (!Number.isInteger(i) || i < 0 || i >= grid.length || grid[i] < 0)
      throw Error("回退位置与确认稿不符");
  const inferred = input.inferred?.length
    ? Array<boolean>(grid.length).fill(false)
    : undefined;
  for (const i of input.inferred ?? []) {
    if (!Number.isInteger(i) || i < 0 || i >= grid.length || grid[i] < 0)
      throw Error("推断位置与确认稿不符");
    inferred![i] = true;
  }
  const { tiles, cols, rows } = boardLayout(w, h, 40, 35);
  function region(
    x: number,
    y: number,
    width: number,
    height: number,
    index: number,
  ) {
    const count = new Map<number, number>();
    const samples = new Map<number, string>();
    let total = 0;
    for (let j = y; j < y + height; j++) {
      for (let i = x; i < x + width; i++) {
        const id = grid[j * w + i];
        if (id === -1) continue;
        total++;
        if (
          fills &&
          !samples.has(id) &&
          !fallback.has(j * w + i) &&
          !inferred?.[j * w + i]
        )
          samples.set(id, fills[j * w + i].hex);
        count.set(id, (count.get(id) ?? 0) + 1);
      }
    }
    const legend = colors.flatMap((color, i) =>
      count.has(i)
        ? [
            Object.freeze({
              ...color,
              id: i,
              sample: samples.get(i),
              count: count.get(i)!,
            }),
          ]
        : [],
    );
    return Object.freeze({
      x,
      y,
      width,
      height,
      index,
      total,
      legend: Object.freeze(legend),
    });
  }
  const overview = region(0, 0, w, h, 0);
  if (!overview.total) throw Error("确认稿为空，无法导出图纸");
  const sections = [
    overview,
    ...tiles.map((t) => region(t.x0, t.y0, t.tileW, t.tileH, t.index + 1)),
  ];

  // Keep every map on its original page, even if some legends overflow.
  const pages = sections.map((area) => ({ area, start: 0, end: frontColors }));
  for (const area of sections) {
    for (let i = frontColors; i < area.legend.length; i += appendixColors)
      pages.push({ area, start: i, end: i + appendixColors });
  }
  return Object.freeze({
    title: clean(input.title) || "拼豆图纸",
    label: clean(catalog.label),
    note:
      clean(input.note ?? "") ||
      "图中填色仅供参考。若有遮挡或推断补色，请在取豆前核对确认稿。",
    w,
    h,
    grid,
    fills,
    calibrated: input.calibrated,
    fallback: input.fallback?.length
      ? Object.freeze(grid.map((_, i) => fallback.has(i)))
      : undefined,
    inferred: inferred && Object.freeze(inferred),
    colors,
    cols,
    rows,
    pages: Object.freeze(pages.map((page) => Object.freeze(page))),
  });
}

export type Chart = ReturnType<typeof makeChart>;
