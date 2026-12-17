import type { Config } from "../algorithm/runner";
import { codes } from "../render/render";
export const version = "0.4.0";
export type Trial = {
  id: string;
  rev?: number;
  asset?: string;
  version: string;
  name: string;
  created: number;
  config: Config;
  image: string;
  time: number;
  grids: number[][];
  order: number[];
  choice?: number;
  issues: string[];
  edits: Record<number, number[]>;
};
export function create(
  name: string,
  config: Config,
  image: string,
  time: number,
  grids: number[][],
): Trial {
  const order = [6, 7, 8];
  for (let i = 2; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return {
    id: crypto.randomUUID(),
    version,
    name,
    created: Date.now(),
    config,
    image,
    time,
    grids,
    order,
    issues: [],
    edits: {},
  };
}
async function browserStore(
  action: "list" | "put" | "delete",
  row?: Trial,
): Promise<Trial[]> {
  const db = await new Promise<IDBDatabase>((ok, no) => {
    const req = indexedDB.open("douge-lab", 1);
    req.onupgradeneeded = () =>
      req.result.createObjectStore("trials", { keyPath: "id" });
    req.onsuccess = () => ok(req.result);
    req.onerror = () => no(req.error);
  });
  try {
    return await new Promise<Trial[]>((ok, no) => {
      const tx = db.transaction(
          "trials",
          action === "list" ? "readonly" : "readwrite",
        ),
        s = tx.objectStore("trials");
      const req =
        action === "list"
          ? s.getAll()
          : action === "put"
            ? s.put(row)
            : s.delete(row!.id);
      tx.oncomplete = () =>
        ok(action === "list" ? (req.result as Trial[]) : []);
      tx.onabort = () => no(tx.error);
    });
  } finally {
    db.close();
  }
}
export function diff(a: number[], b: number[], w: number) {
  return a.flatMap((v, i) =>
    b[i] === v
      ? []
      : [{ x: (i % w) + 1, y: Math.floor(i / w) + 1, from: v, to: b[i] }],
  );
}
export function stroke(
  grid: number[],
  w: number,
  start: number,
  end: number,
  color: number,
) {
  const next = grid.slice(),
    dx = (end % w) - (start % w),
    dy = Math.floor(end / w) - Math.floor(start / w),
    n = Math.max(1, Math.abs(dx), Math.abs(dy));
  for (let i = 0; i <= n; i++)
    next[start + Math.round((dx * i) / n) + w * Math.round((dy * i) / n)] =
      color;
  return next;
}

export type Info = { count: number; assets: number; backups: string[] };
type Outcome = {
  added: number;
  updated: number;
  skipped: number;
  conflicts: number;
  warning?: string;
};
export async function local<T>(action: string, body: unknown = {}): Promise<T> {
  const response = await fetch("/api/archive/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Douge": "local" },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw Error(
      response.status === 413
        ? "文件超过 256 MB，请使用本机命令导入。"
        : "操作失败，请检查备份格式、记录版本和磁盘空间。",
    );
  return response.json();
}
export const migration = { online: false, message: "正在连接本机数据库…" };
let init: Promise<void> | undefined;
export function connect() {
  if (!init)
    init = (async () => {
      try {
        await local("info");
        migration.online = true;
        migration.message = "";
      } catch {
        migration.message =
          "未连接本机数据库，仅保存到当前浏览器。请从本机开发服务重新打开。";
        return;
      }
      try {
        const old = await browserStore("list");
        if (!old.length) return;
        const result = await local<Outcome>("migrate", { codes, data: old });
        if (
          result.added + result.updated + result.skipped + result.conflicts !==
          old.length
        )
          throw Error();
        migration.message =
          result.warning ||
          "浏览器已核对 " +
            old.length +
            " 条，新增 " +
            result.added +
            " 条，冲突另存 " +
            result.conflicts +
            " 条。";
      } catch {
        migration.message =
          "旧记录迁移未完成，浏览器原记录已保留。请刷新重试。";
      }
    })();
  return init;
}
async function original(file: Blob) {
  return new Promise<string>((ok, no) => {
    const reader = new FileReader();
    reader.onload = () => ok(String(reader.result).split(",")[1]);
    reader.onerror = () => no(reader.error);
    reader.readAsDataURL(file);
  });
}
export async function store(
  action: "list" | "put" | "delete",
  row?: Trial,
  file?: File,
): Promise<Trial[]> {
  await connect();
  if (!migration.online) return browserStore(action, row);
  if (action === "list") return local<Trial[]>("list");
  if (!row) throw Error();
  const saved = await local<{ rev?: number; asset?: string; warning?: string }>(
    action,
    action === "put"
      ? { row, original: file && !row.asset ? await original(file) : undefined }
      : { id: row.id, rev: row.rev },
  );
  if (saved.rev) row.rev = saved.rev;
  if (saved.asset) row.asset = saved.asset;
  if (saved.warning) migration.message = saved.warning;
  return [];
}
export async function recover(payload: unknown, action: "restore" | "import") {
  const r = await local<Outcome>(action, payload);
  return (
    r.warning ||
    "新增 " +
      r.added +
      " 条，补全 " +
      r.updated +
      " 条，跳过重复 " +
      r.skipped +
      " 条，冲突另存 " +
      r.conflicts +
      " 条。"
  );
}
