import {
  WORK_FORMAT,
  packWorkLibrary,
  unpackWorkDocument,
} from "./work-contract";
import { codes, colors, stats, full } from "../render/render";
import type { Config } from "../algorithm/runner";
import { nearestSubstitute } from "../algorithm/color";
import { adjust, retain } from "../storage/boards";
import { hashGrid } from "../algorithm/quality";
export const uid = () => crypto.randomUUID();
export const palette =
  "MARD-" +
  hashGrid(
    colors.flatMap((hex, i) =>
      [...(codes[i] + hex)].map((c) => c.charCodeAt(0)),
    ),
  );
export const config = (w = 30, h = w): Config => ({
  w,
  h,
  frame: { ...full },
  ink: 65,
  max: 12,
  remove: true,
  outline: true,
  shadows: true,
});
export const layer = () => ({
  x: 0,
  y: 0,
  scale: 1,
  angle: 0,
  alpha: 65,
  beads: 100,
  visible: true,
  locked: true,
});
export type Stage = "创作" | "备料" | "跟拼";
export type Work = {
  id: string;
  name: string;
  origin: string;
  time: number;
  cfg: Config;
  original: number[];
  baseline?: number[];
  grid: number[];
  mode: number;
  join?: boolean;
  source?: string;
  ref?: string;
  keep: boolean;
  layer: ReturnType<typeof layer>;
  tags: string;
  star: boolean;
  history: { grid: number[]; time: number }[];
  stage: Stage;
  done: number[];
  ready: number[];
  batch: string;
  bw: number;
  bh: number;
  board: number;
  focus: number;
  spec: string;
  fingerprint: string;
  ms: number;
};
export const specs = ["MARD · 2.6 mm", "MARD · 5 mm"];
export const pitch = (w: Work) => (w.spec === specs[1] ? 5 : 2.6);
export const beadCount = (w: Work) => w.grid.filter((v) => v >= 0).length;
export const status = (w: Work) =>
  !w.done.length
    ? "草稿"
    : w.done.length === beadCount(w)
      ? "已完成"
      : "制作中";
export function createWork(
  name: string,
  cfg: Config,
  grid: number[],
  origin: string,
): Work {
  const min = origin === "实拍还原" ? 4 : 1;
  if (!int(cfg.w, 128, min) || !int(cfg.h, 128, min) ||
      !Array.isArray(grid) || grid.length !== cfg.w * cfg.h)
    throw Error("作品尺寸必须是 " + min + " 到 128 的整数，格数须与尺寸一致");
  return {
    id: uid(),
    name,
    origin,
    time: Date.now(),
    cfg,
    grid,
    original: grid,
    mode: 7,
    keep: false,
    layer: layer(),
    tags: "",
    star: false,
    history: [],
    stage: "创作",
    done: [],
    ready: [],
    batch: uid(),
    bw: 29,
    bh: 29,
    board: 0,
    focus: -1,
    spec: specs[0],
    fingerprint: uid(),
    ms: 0,
  };
}
export function revise(p: Work, grid: number[]): Work {
  const changed = new Set<number>();
  grid.forEach((v, i) => {
    if (v !== p.grid[i]) {
      changed.add(v);
      changed.add(p.grid[i]);
    }
  });
  if (!changed.size) return p;
  return {
    ...p,
    grid,
    done: retain(p.done, p.grid, grid),
    ready: p.ready.filter((id) => !changed.has(id)),
    history: [{ grid: p.grid, time: p.time }, ...p.history].slice(0, 12),
  };
}
export type Ledger = {
  id: string;
  at: number;
  label: string;
  delta: Record<string, number>;
  batch?: string;
  reversal?: string;
};
export type Sample = {
  trials?: import("../storage/eval").Entry[];
  id: string;
  source: string;
  category: string;
  split: string;
  license: string;
  issue: string;
  work: Work;
  excluded: boolean;
  origin: string;
  version: string;
};
export type DB = {
  rev: number;
  works: Work[];
  quarantined?: unknown[];
  stock: Record<string, number>;
  logs: Ledger[];
  limit: number;
  samples: Sample[];
};
export const empty = (): DB => ({
  rev: 0,
  works: [],
  stock: {},
  logs: [],
  limit: 50,
  samples: [],
});
export const stockKey = (spec: string, id: number) => spec + "/" + codes[id];
export const ledger = (
  db: DB,
  label: string,
  delta: Ledger["delta"],
  batch?: string,
  reversal?: string,
): DB => {
  if (
    batch &&
    db.logs.some(
      (l) => l.batch === batch && !db.logs.some((a) => a.reversal === l.id),
    )
  )
    throw Error("这个制作批次已经扣过库存");
  if (
    reversal &&
    (!db.logs.some((l) => l.id === reversal && !l.reversal) ||
      db.logs.some((l) => l.reversal === reversal))
  )
    throw Error("无法重复冲销");
  if (!Object.keys(delta).length) throw Error("请填写数量");
  const stock = adjust(db.stock, delta);
  return {
    ...db,
    stock,
    logs: [
      { id: uid(), at: Date.now(), label, delta, batch, reversal },
      ...db.logs,
    ],
  };
};
export function stockedPaletteIds(
  stock: Record<string, number>,
  spec = specs[0],
): number[] {
  const out: number[] = [];
  for (let i = 0; i < codes.length; i++) {
    if ((stock[stockKey(spec, i)] ?? 0) > 0) out.push(i);
  }
  return out;
}
export function substituteForShortage(p: Work, db: DB, id: number) {
  const used = new Map(stats(p.grid));
  const need = used.get(id) ?? 0;
  if (need <= 0) return null;
  const candidates: number[] = [];
  for (let cand = 0; cand < codes.length; cand++) {
    if (cand === id) continue;
    const have = db.stock[stockKey(p.spec, cand)] ?? 0;
    const reserved = used.get(cand) ?? 0;
    if (have >= reserved + need) candidates.push(cand);
  }
  const sub = nearestSubstitute(id, candidates);
  if (!sub || sub.deltaE00 > 18) return null;
  return {
    id: sub.id,
    deltaE00: sub.deltaE00,
    have: db.stock[stockKey(p.spec, sub.id)] ?? 0,
  };
}
export function materials(p: Work, db: DB) {
  return stats(p.grid).map(([id, n]) => {
    const key = stockKey(p.spec, id),
      have = db.stock[key];
    return {
      id,
      key,
      n,
      have,
      missing: have === undefined ? null : Math.max(0, n - have),
    };
  });
}
export const fileOf = (p: Work) => ({
  ...p,
  format: WORK_FORMAT,
  palette,
  source: undefined,
  ref: undefined,
  keep: false,
  fingerprint: undefined,
  batch: undefined,
  id: undefined,
});
const int = (v: number, max = 128, min = 1) =>
  Number.isInteger(v) && v >= min && v <= max;
function validateWork(o: ReturnType<typeof fileOf>) {
  const min = o?.origin === "实拍还原" ? 4 : 1;
  const c = o?.cfg,
    valid = (g: number[]) =>
      Array.isArray(g) &&
      g.length === c.w * c.h &&
      g.every((x) => int(x, codes.length - 1, -1));
  if (
    o?.format !== WORK_FORMAT ||
    o.palette !== palette ||
    !int(c?.w, 128, min) ||
    !int(c.h, 128, min) ||
    !int(c.max, 64, 2) ||
    !int(c.ink, 100, 0) ||
    !valid(o.grid) ||
    !valid(o.original) ||
    typeof o.name !== "string" ||
    !specs.includes(o.spec) ||
    !int(o.bw) ||
    !int(o.bh) ||
    !Array.isArray(o.done) ||
    !o.done.every((i) => int(i, o.grid.length - 1, 0) && o.grid[i] >= 0) ||
    !Array.isArray(o.ready) ||
    !o.ready.every((i) => int(i, codes.length - 1, 0))
  )
    throw Error("作品格式、色卡或尺寸不兼容，未写入");
  const f = c.frame;
  if (
    !f ||
    ![f.x, f.y, f.zoom, f.angle ?? 0].every(Number.isFinite) ||
    f.x < 0 ||
    f.x > 1 ||
    f.y < 0 ||
    f.y > 1 ||
    f.zoom < 0.1 ||
    f.zoom > 10
  )
    throw Error("取景参数无效");
  return { c, f, valid };
}
export function readWork(o: ReturnType<typeof fileOf>) {
  const { c, f, valid } = validateWork(o);
  const allowed =
    Array.isArray(c.allowed) &&
    c.allowed.length > 0 &&
    c.allowed.every((x: number) => int(x, codes.length - 1, 0))
      ? [...new Set(c.allowed)]
      : undefined;
  const p = createWork(
    o.name.slice(0, 80),
    {
      ...config(c.w, c.h),
      ink: c.ink,
      max: c.max,
      remove: !!c.remove,
      bgTolerance: int(c.bgTolerance ?? -1, 100, 0) ? c.bgTolerance : undefined,
      snap: c.snap ? true : undefined,
      minBeads: int(c.minBeads ?? -1, 20, 0) ? c.minBeads : undefined,
      dither: int(c.dither ?? -1, 100, 0) ? c.dither : undefined,
      allowed,
      outline: !!c.outline,
      shadows: !!c.shadows,
      mini: !!c.mini && Math.max(c.w, c.h) <= 36,
      frame: { x: f.x, y: f.y, zoom: f.zoom, angle: f.angle },
    },
    o.grid,
    "导入",
  );
  p.mode = int(o.mode, c.mini ? 9 : 8, 6) ? o.mode : 7;
  p.join = o.join !== false;
  const a = o.layer;
  if (
    a &&
    [a.x, a.y, a.angle, a.scale, a.alpha, a.beads].every(Number.isFinite) &&
    a.scale >= 0.1 &&
    a.scale <= 4 &&
    Math.abs(a.angle) <= 180 &&
    a.alpha >= 0 &&
    a.alpha <= 100 &&
    a.beads >= 0 &&
    a.beads <= 100
  )
    p.layer = {
      x: a.x,
      y: a.y,
      scale: a.scale,
      angle: a.angle,
      alpha: a.alpha,
      beads: a.beads,
      visible: !!a.visible,
      locked: !!a.locked,
    };
  p.fingerprint = "import-" + hashGrid(o.original);
  p.original = o.original;
  if (o.baseline && valid(o.baseline)) p.baseline = o.baseline;
  p.done = [...new Set(o.done)];
  p.ready = [...new Set(o.ready)];
  p.bw = o.bw;
  p.bh = o.bh;
  p.spec = o.spec;
  p.tags = String(o.tags ?? "").slice(0, 160);
  p.star = o.star === true;
  p.focus = int(o.focus, codes.length - 1, 0) ? o.focus : -1;
  p.board = int(o.board, Math.ceil(c.w / p.bw) * Math.ceil(c.h / p.bh) - 1, 0)
    ? o.board
    : 0;
  if (["创作", "跟拼", "备料"].includes(o.stage) && beadCount(p))
    p.stage = o.stage;
  if (Array.isArray(o.history))
    p.history = o.history
      .slice(0, 12)
      .filter((x) => x && valid(x.grid) && Number.isFinite(x.time))
      .map(({ grid, time }) => ({ grid, time }));
  return p;
}
// The revision check and inventory + work writes share one serializable transaction.
function access(expected?: number, value?: DB) {
  return new Promise<DB>((resolve, reject) => {
    const open = indexedDB.open("douge-studio", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("workspace");
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(Error("请关闭其他旧版页面"));
    open.onsuccess = () => {
      const db = open.result,
        tx = db.transaction("workspace", value ? "readwrite" : "readonly"),
        s = tx.objectStore("workspace"),
        r = s.get("v1");
      let doc: DB, reason: Error;
      tx.onabort = () => {
        db.close();
        reject(reason || tx.error || Error("本机空间不足"));
      };
      tx.oncomplete = () => {
        db.close();
        resolve(doc);
      };
      r.onsuccess = () => {
        doc = r.result ?? empty();
        if (
          !Array.isArray(doc.works) ||
          !Number.isSafeInteger(doc.rev) ||
          !Array.isArray(doc.logs) ||
          !Array.isArray(doc.samples)
        ) {
          reason = Error("本机数据不兼容");
          tx.abort();
          return;
        }
        if (!value) return;
        if (doc.rev !== expected || value.rev !== doc.rev + 1) {
          reason = Error("其他窗口已更新，请导出当前稿后刷新");
          tx.abort();
          return;
        }
        try {
          s.put(
            {
              ...value,
              works: value.works.map((p) =>
                p.keep ? p : { ...p, source: undefined, ref: undefined },
              ),
            },
            "v1",
          );
        } catch (e) {
          // Preserve the original synchronous write error rather than
          // reporting the transaction’s generic AbortError.
          reason = e instanceof Error ? e : Error("本机存储写入失败");
          tx.abort();
        }
      };
    };
  });
}
export async function readDB() {
  const db = await access();
  // Keep the original records (including local ids and batches) on disk.
  db.works = db.works.filter((work) => {
    try {
      validateWork(fileOf(work));
      return true;
    } catch {
      (db.quarantined ??= []).push(work);
      return false;
    }
  });
  return db;
}
export const commit = (rev: number, value: DB) => access(rev, value);
export const imageFile = async (file: File) => {
  if (
    !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
    file.size > 32 * 1024 * 1024
  )
    throw Error("请用不超过 32 MB 的 JPG、PNG 或 WebP 图片");
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(Error("读取失败"));
    r.readAsDataURL(file);
  });
  const img = new Image();
  img.src = url;
  await img.decode().catch(() => {
    throw Error("无法打开图片，请换一张重试");
  });
  return url;
};
export async function digest(s: string) {
  const input = s.startsWith("data:")
    ? Uint8Array.from(atob(s.slice(s.indexOf(",") + 1)), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(s);
  const bytes = await crypto.subtle.digest("SHA-256", input);
  return (
    "S" +
    Array.from(new Uint8Array(bytes, 0, 10))
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("")
  );
}
export function download(name: string, data: string, type = "") {
  const a = document.createElement("a");
  a.download = name;
  const url = type ? URL.createObjectURL(new Blob([data], { type })) : data;
  a.href = url;
  a.click();
  if (type) setTimeout(() => URL.revokeObjectURL(url), 2000);
}
export const exportWork = (p: Work) =>
  download(
    p.name + ".douge.json",
    JSON.stringify(fileOf(p)),
    "application/json",
  );

export function parseStock(csv: string, spec: string) {
  const result: Ledger["delta"] = {};
  for (const [i, row] of csv.trim().split(/\r?\n/).entries()) {
    const cells = row.split(/[,，\t]/).map((v) => v.trim());
    if (!i && cells[0] === "色号") continue;
    const id = codes.indexOf(cells[0].toUpperCase()),
      n = Number(cells[1]);
    if (
      cells.length !== 2 ||
      id < 0 ||
      !/^\d+$/.test(cells[1]) ||
      !Number.isSafeInteger(n)
    )
      throw Error("第 " + (i + 1) + " 行格式错误，请填写色号和非负整数");
    const key = stockKey(spec, id);
    if (key in result) throw Error("色号重复，请合并后再导入");
    result[key] = n;
  }
  if (!Object.keys(result).length) throw Error("未找到可入库的行");
  return result;
}

export function readWorkDocument(value: unknown) {
  const doc = unpackWorkDocument(value);
  const read = (item: unknown) => readWork(item as ReturnType<typeof fileOf>);
  if (doc.kind === "work") return { kind: "work" as const, work: read(doc.item) };
  const works: Work[] = [];
  for (const item of doc.items) {
    try {
      works.push(read(item));
    } catch {
      // Skip only this record. The confirmation reports the skipped count.
    }
  }
  return { kind: "library" as const, works, skipped: doc.items.length - works.length };
}

export const workLibraryOf = (works: Work[]) =>
  packWorkLibrary(works.map(fileOf));
