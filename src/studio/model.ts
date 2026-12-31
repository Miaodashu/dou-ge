import {
  WORK_FORMAT,
  packWorkLibrary,
  unpackWorkDocument,
} from "./work-contract";
import { decodeImage, readFileAsDataUrl, validateImageFile } from "./image-io";
import { codes, colors, stats, full } from "../render/render";
import type { Config } from "../algorithm/runner";
import {
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
  CORE_PALETTE_COUNT,
  isSolidPaletteId,
  isSpecialOpticalPaletteId,
  nearestSubstitute,
} from "../algorithm/color";
import { adjust, retain } from "../storage/boards";
import { hashGrid } from "../algorithm/quality";
export const uid = () => crypto.randomUUID();
export const palette =
  "MARD-" +
  hashGrid(
    colors
      .slice(0, CORE_PALETTE_COUNT)
      .flatMap((hex, i) => [...(codes[i] + hex)].map((c) => c.charCodeAt(0))),
  );
export const palette291 =
  "MARD-" +
  hashGrid(
    colors.flatMap((hex, i) =>
      [...(codes[i] + hex)].map((c) => c.charCodeAt(0)),
    ),
  );
const VALID_CATALOGS = new Set<string>([
  CATALOG_MARD_221,
  CATALOG_MARD_249,
  CATALOG_MARD_291,
]);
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
export type ScanFlag = {
  kind?: "color" | "missing" | "extra" | "occluded" | "alignment";
  inferred?: boolean;
  i: number;
  id: number;
  source: "ai-occluded" | "ai-review" | "inferred" | "uncertain";
};
type ScanAppearance = import("../algorithm/scan-finish").ScanAppearance;
export type ScanState = {
  scanLimit?: number | null;
  catalogVersion?: string;
  scanLocks?: {
    i: number;
    id: number;
    kind: "paint" | "empty" | "anchor" | "background";
  }[];
  scanFlags?: ScanFlag[];
  scanAppearance?: ScanAppearance;
  scanOcclusion?: boolean;
};
export function scanState(p: ScanState): ScanState {
  return {
    scanLimit: p.scanLimit,
    catalogVersion: p.catalogVersion,
    scanLocks: p.scanLocks,
    scanFlags: p.scanFlags,
    scanAppearance: p.scanAppearance,
    scanOcclusion: p.scanOcclusion,
  };
}
export type Work = ScanState & {
  scanOriginal?: ScanState & { grid: number[]; w: number; h: number };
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
  history: ({ grid: number[]; time: number } & ScanState)[];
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
  if (
    !int(cfg.w, 128, min) ||
    !int(cfg.h, 128, min) ||
    !Array.isArray(grid) ||
    grid.length !== cfg.w * cfg.h
  )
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
  const restored = p.history.find((item) => item.grid === grid);
  if (!changed.size && !restored) return p;
  const upgradeCatalog = (base: string | undefined, g: readonly number[]) =>
    g.some((v) => isSpecialOpticalPaletteId(v))
      ? CATALOG_MARD_291
      : base === CATALOG_MARD_221 && g.some((v) => v >= CORE_PALETTE_COUNT)
        ? CATALOG_MARD_249
        : g.some((v) => v >= CORE_PALETTE_COUNT)
          ? (base ?? CATALOG_MARD_249)
          : base;
  return {
    ...p,
    grid,
    catalogVersion: upgradeCatalog(p.catalogVersion, grid),
    scanLocks: p.scanLocks?.filter((f) => grid[f.i] === f.id),
    scanFlags: p.scanFlags?.filter((f) => grid[f.i] === f.id),
    scanAppearance: p.scanAppearance && {
      ...p.scanAppearance,
      groups: p.scanAppearance.groups.map((v, i) =>
        grid[i] === p.grid[i] ? v : -1,
      ),
    },
    ...(restored
      ? {
          ...scanState(restored),
          catalogVersion: upgradeCatalog(
            restored.catalogVersion ?? p.catalogVersion,
            grid,
          ),
        }
      : {}),
    done: retain(p.done, p.grid, grid),
    ready: p.ready.filter((id) => !changed.has(id)),
    history: [
      { grid: p.grid, time: p.time, ...scanState(p) },
      ...p.history,
    ].slice(0, 12),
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
export function bulkReplace(p: Work, from: number, to: number) {
  if (
    !Number.isInteger(to) ||
    to < 0 ||
    to >= codes.length ||
    (p.catalogVersion === CATALOG_MARD_221 && to >= CORE_PALETTE_COUNT) ||
    (p.catalogVersion === CATALOG_MARD_249 && !isSolidPaletteId(to))
  )
    return p.grid;
  const protectedCells = new Set(p.scanLocks?.map((f) => f.i));
  return p.grid.map((v, i) => (v === from && !protectedCells.has(i) ? to : v));
}
export function substituteForShortage(p: Work, db: DB, id: number) {
  const used = new Map(stats(p.grid));
  const need =
    (used.get(id) ?? 0) - (p.scanLocks?.filter((f) => f.id === id).length ?? 0);
  if (need <= 0) return null;
  const candidates: number[] = [];
  for (let cand = 0; cand < codes.length; cand++) {
    if (
      cand === id ||
      (p.catalogVersion === CATALOG_MARD_221 && cand >= CORE_PALETTE_COUNT) ||
      (p.catalogVersion === CATALOG_MARD_249 && !isSolidPaletteId(cand))
    )
      continue;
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
  if (p.catalogVersion !== undefined && !VALID_CATALOGS.has(p.catalogVersion))
    throw Error("作品色卡版本不可用，未核算库存");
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
function hasExtendedPaletteId(p: Work): boolean {
  const over = (arr?: readonly number[]) =>
    Array.isArray(arr) && arr.some((v) => v >= CORE_PALETTE_COUNT);
  return (
    over(p.grid) ||
    over(p.original) ||
    over(p.scanOriginal?.grid) ||
    over(p.baseline) ||
    over(p.ready) ||
    over(p.cfg?.allowed) ||
    (Array.isArray(p.history) && p.history.some((h) => over(h?.grid)))
  );
}
export const fileOf = (p: Work) => {
  if (p.catalogVersion !== undefined && !VALID_CATALOGS.has(p.catalogVersion))
    throw Error("色卡版本不兼容");
  const ext = hasExtendedPaletteId(p);
  return {
    ...p,
    format: WORK_FORMAT,
    catalogVersion: p.catalogVersion ?? (ext ? CATALOG_MARD_291 : undefined),
    scanFlags: p.scanFlags?.filter((f) => p.grid[f.i] === f.id),
    scanLocks: p.scanLocks?.filter((f) => p.grid[f.i] === f.id),
    palette: ext ? palette291 : palette,
    source: undefined,
    ref: undefined,
    keep: false,
    fingerprint: undefined,
    batch: undefined,
    id: undefined,
  };
};
const int = (v: number, max = 128, min = 1) =>
  Number.isInteger(v) && v >= min && v <= max;
function checkedScan(s: ScanState, grid: number[]): ScanState {
  if (
    s.catalogVersion !== undefined &&
    (!VALID_CATALOGS.has(s.catalogVersion) ||
      (s.catalogVersion === CATALOG_MARD_221 &&
        grid.some((id) => id >= CORE_PALETTE_COUNT)) ||
      (s.catalogVersion === CATALOG_MARD_249 &&
        grid.some((id) => isSpecialOpticalPaletteId(id))))
  )
    throw Error("色卡版本不兼容");
  if (s.scanLimit != null && !int(s.scanLimit, codes.length))
    throw Error("实拍限色无效");
  const locks = s.scanLocks;
  if (
    locks !== undefined &&
    (!Array.isArray(locks) ||
      locks.length > grid.length ||
      locks.some(
        (l) =>
          !l ||
          !int(l.i, grid.length - 1, 0) ||
          l.id !== grid[l.i] ||
          !["empty", "paint", "background", "anchor"].includes(l.kind) ||
          ["empty", "background"].includes(l.kind) !== l.id < 0,
      ) ||
      new Set(locks.map((l) => l.i)).size !== locks.length)
  )
    throw Error("校准锁与格网不匹配");
  const a = s.scanAppearance;
  if (
    a !== undefined &&
    (!a ||
      a.version !== 1 ||
      !Array.isArray(a.groups) ||
      a.groups.length !== grid.length ||
      !Array.isArray(a.swatches) ||
      a.swatches.length > grid.length ||
      a.swatches.some(
        (hex) => typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex),
      ) ||
      a.groups.some(
        (g, i) =>
          !int(g, a.swatches.length - 1, -1) || (grid[i] < 0 && g !== -1),
      ))
  )
    throw Error("实采色组与格网不匹配");
  const flags = s.scanFlags;
  if (
    flags !== undefined &&
    (!Array.isArray(flags) ||
      flags.length > grid.length ||
      flags.some(
        (f) =>
          !f ||
          !int(f.i, grid.length - 1, 0) ||
          f.id !== grid[f.i] ||
          (f.kind !== undefined &&
            !["color", "missing", "extra", "occluded", "alignment"].includes(
              f.kind,
            )) ||
          (f.inferred !== undefined && typeof f.inferred !== "boolean") ||
          !["ai-occluded", "ai-review", "inferred", "uncertain"].includes(
            f.source,
          ),
      ))
  )
    throw Error("待核记录无效");
  return {
    scanAppearance: a && {
      version: 1,
      groups: a.groups.slice(),
      swatches: a.swatches.slice(),
    },
    ...(s.catalogVersion ? { catalogVersion: s.catalogVersion } : {}),
    scanLimit: s.scanLimit,
    scanLocks: locks?.map(({ i, id, kind }) => ({ i, id, kind })),
    scanFlags: flags?.map(({ i, id, source, inferred, kind }) => ({
      ...(kind ? { kind } : {}),
      i,
      id,
      source,
      ...(inferred === true ? { inferred: true } : {}),
    })),
    scanOcclusion: s.scanOcclusion === true || undefined,
  };
}
function validateWork(o: ReturnType<typeof fileOf>) {
  const min = o?.origin === "实拍还原" ? 4 : 1;
  const catalogOk =
    o?.catalogVersion === undefined || VALID_CATALOGS.has(o.catalogVersion);
  const paletteOk =
    (o?.palette === palette && catalogOk) ||
    (o?.palette === palette291 && catalogOk);
  const maxId =
    o?.palette === palette291 ? codes.length - 1 : CORE_PALETTE_COUNT - 1;
  const c = o?.cfg,
    valid = (g: number[]) =>
      Array.isArray(g) &&
      g.length === c.w * c.h &&
      g.every((x) => int(x, maxId, -1));
  if (
    o?.format !== WORK_FORMAT ||
    !paletteOk ||
    !int(c?.w, 128, min) ||
    !int(c.h, 128, min) ||
    !int(c.max, 64, 2) ||
    !int(c.ink, 100, 0) ||
    !valid(o.grid) ||
    !valid(o.original) ||
    (o.scanFlags !== undefined &&
      (!Array.isArray(o.scanFlags) ||
        o.scanFlags.length > o.grid.length ||
        o.scanFlags.some(
          (f) =>
            !f ||
            !int(f.i, o.grid.length - 1, 0) ||
            f.id !== o.grid[f.i] ||
            !["ai-occluded", "ai-review", "inferred", "uncertain"].includes(
              f.source,
            ),
        ))) ||
    typeof o.name !== "string" ||
    !specs.includes(o.spec) ||
    !int(o.bw) ||
    !int(o.bh) ||
    !Array.isArray(o.done) ||
    !o.done.every((i) => int(i, o.grid.length - 1, 0) && o.grid[i] >= 0) ||
    !Array.isArray(o.ready) ||
    !o.ready.every((i) => int(i, maxId, 0))
  )
    throw Error("作品格式、色卡或尺寸不兼容，未写入");
  checkedScan(o, o.grid);
  const orig = o.scanOriginal;
  if (orig !== undefined) {
    if (
      !orig ||
      !int(orig.w) ||
      !int(orig.h) ||
      !Array.isArray(orig.grid) ||
      orig.grid.length !== orig.w * orig.h ||
      orig.grid.some((id) => !int(id, maxId, -1))
    )
      throw Error("实拍原稿无效");
    checkedScan(orig, orig.grid);
  }
  if (Array.isArray(o.history))
    for (const item of o.history.slice(0, 12))
      if (item && valid(item.grid)) checkedScan(item, item.grid);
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
  return { c, f, valid, maxId };
}
export function readWork(o: ReturnType<typeof fileOf>) {
  const { c, f, valid, maxId } = validateWork(o);
  const allowed =
    Array.isArray(c.allowed) &&
    c.allowed.length > 0 &&
    c.allowed.every((x: number) => int(x, maxId, 0))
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
  if (o.catalogVersion) p.catalogVersion = o.catalogVersion;
  else if (o.palette === palette291) p.catalogVersion = CATALOG_MARD_291;
  Object.assign(p, checkedScan(o, o.grid));
  if (o.scanOriginal) {
    const { w, h, grid } = o.scanOriginal;
    p.scanOriginal = { w, h, grid, ...checkedScan(o.scanOriginal, grid) };
  }
  if (o.scanOcclusion === true) p.scanOcclusion = true;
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
      .map((item) => ({
        grid: item.grid,
        time: item.time,
        ...checkedScan(item, item.grid),
      }));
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
  // Keep empty files on the decoder's existing error path.
  validateImageFile(file, { requireNonEmpty: false });
  const url = await readFileAsDataUrl(file);
  await decodeImage(url);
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
  if (doc.kind === "work")
    return { kind: "work" as const, work: read(doc.item) };
  const works: Work[] = [];
  for (const item of doc.items) {
    try {
      works.push(read(item));
    } catch {
      // Skip only this record. The confirmation reports the skipped count.
    }
  }
  return {
    kind: "library" as const,
    works,
    skipped: doc.items.length - works.length,
  };
}

export const workLibraryOf = (works: Work[]) =>
  packWorkLibrary(works.map(fileOf));
