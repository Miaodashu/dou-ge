// Site-local storage, not encrypted or synced. Clear site data to remove it.
// The caller must pass generated raster outputs only, never input references.
export type AIRun = {
  id: string;
  prompt: string;
  created: number;
  demo: boolean;
  images: string[];
  parentKey?: string;
  target?: "pendant" | "pattern";
  size?: number;
  colors?: number;
};

export type AISnapshot = {
  id: string;
  title: string;
  updated: number;
  prompt: string;
  target: "pendant" | "pattern";
  selected?: string;
  seenRun?: string;
  size?: number;
  colors?: number;
  zoom?: number;
  snap?: boolean;
  memory?: string[];
  runs: AIRun[];
};

const store = "projects";
const validTarget = (v: unknown) => v === "pendant" || v === "pattern";
const validId = (v: unknown) =>
  typeof v === "string" && /^[\w-]{1,128}$/.test(v);
const validText = (v: unknown, max: number) =>
  typeof v === "string" && v.length <= max;
const validTime = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const validCount = (v: unknown, max: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max;

function clean(p: AISnapshot): AISnapshot {
  if (
    !p ||
    !validId(p.id) ||
    !validText(p.title, 120) ||
    !validTime(p.updated) ||
    !validText(p.prompt, 1500) ||
    !validTarget(p.target) ||
    !Array.isArray(p.runs) ||
    (p.selected !== undefined && !validId(p.selected))
  )
    throw new Error("AI 项目数据无效");
  if (p.runs.length > 30) throw new Error("单个 AI 项目最多保存 30 次生成");
  let bytes = 0;
  const runs = p.runs.map((run): AIRun => {
    if (
      !run ||
      !validId(run.id) ||
      !validText(run.prompt, 1500) ||
      !validTime(run.created) ||
      typeof run.demo !== "boolean" ||
      !Array.isArray(run.images) ||
      run.images.length > 4 ||
      (run.target !== undefined && !validTarget(run.target)) ||
      (run.size !== undefined && !validCount(run.size, 128)) ||
      (run.colors !== undefined && !validCount(run.colors, 64))
    )
      throw new Error("AI 生成记录无效");
    const images = run.images.map((image) => {
      if (typeof image !== "string" || image.length > 32_000_032)
        throw new Error("AI 作品图片过大或格式不受支持");
      if (
        !/^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(
          image,
        )
      )
        throw new Error("AI 项目仅保存本机 PNG、JPEG 或 WebP 图片数据");
      bytes += image.length;
      if (bytes > 48_000_000) throw new Error("AI 项目图片超过本机保存上限");
      return image;
    });
    return {
      id: run.id,
      prompt: run.prompt,
      created: run.created,
      demo: run.demo,
      images,
      parentKey: validId(run.parentKey) ? run.parentKey : undefined,
      target: run.target,
      size: run.size,
      colors: run.colors,
    };
  });
  const memory = Array.isArray(p.memory)
    ? p.memory
        .filter((m): m is string => validText(m, 120) && m.trim().length > 0)
        .map((m) => m.trim())
        .slice(0, 8)
    : undefined;
  return {
    id: p.id,
    title: p.title,
    updated: p.updated,
    prompt: p.prompt,
    target: p.target,
    selected: p.selected,
    seenRun: validId(p.seenRun) ? p.seenRun : undefined,
    size: validCount(p.size, 128) ? p.size : undefined,
    colors: validCount(p.colors, 64) ? p.colors : undefined,
    zoom:
      typeof p.zoom === "number" && Number.isFinite(p.zoom)
        ? Math.min(2, Math.max(1, p.zoom))
        : 1,
    snap: typeof p.snap === "boolean" ? p.snap : undefined,
    memory: memory && memory.length ? memory : undefined,
    runs,
  };
}

function failure(error?: DOMException | null) {
  return new Error(
    error?.name === "QuotaExceededError"
      ? "浏览器存储空间不足，请先删除不用的 AI 项目"
      : "无法访问本机 AI 项目存储，请检查浏览器设置",
  );
}

function operate<T>(
  mode: IDBTransactionMode,
  request: (s: IDBObjectStore) => IDBRequest<T>,
) {
  return new Promise<T>((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(failure());
    let open: IDBOpenDBRequest;
    try {
      open = indexedDB.open("douge-ai-projects", 1);
    } catch {
      return reject(failure());
    }
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new Error("请关闭其他旧版豆格页面后重试"));
    };
    open.onupgradeneeded = () =>
      open.result.createObjectStore(store, { keyPath: "id" });
    open.onerror = () => reject(failure(open.error));
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      try {
        const tx = db.transaction(store, mode);
        const req = request(tx.objectStore(store));
        tx.oncomplete = () => {
          db.close();
          resolve(req.result);
        };
        tx.onabort = () => {
          db.close();
          reject(failure(tx.error ?? req.error));
        };
      } catch {
        db.close();
        reject(failure());
      }
    };
  });
}

export async function readAIProjects(): Promise<AISnapshot[]> {
  const projects = await operate("readonly", (s) => s.getAll());
  return projects
    .map(clean)
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
}

export async function saveAIProject(project: AISnapshot): Promise<void> {
  const snapshot = clean(project);
  await operate("readwrite", (s) => s.put(snapshot));
}

export async function removeAIProject(id: string): Promise<void> {
  if (!validId(id)) throw new Error("AI 项目编号无效");
  await operate("readwrite", (s) => s.delete(id));
}
