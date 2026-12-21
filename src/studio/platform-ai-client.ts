const base = "/api/platform";

export type Quota = {
  available: number;
  held: number;
  spent: number;
  price: number;
};

export const statusText = {
  queued: "已排队",
  running: "生成中",
  succeeded: "已完成",
  failed: "生成失败",
  unknown: "结果待确认",
} as const;

export type Job = {
  id: string;
  prompt: string;
  status: keyof typeof statusText;
  assetUrl?: string;
};

export class PlatformError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super("Platform request failed with status " + status);
  }
}

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(base + path, {
    ...options,
    headers:
      options.method === "POST"
        ? { ...options.headers, "X-Douge-Platform": "1" }
        : options.headers,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new PlatformError(
      response.status,
      typeof body?.error === "string" ? body.error : undefined,
    );
  }
  return response;
}

export async function devSession() {
  const response = await request("/dev/session", { method: "POST" });
  if (response.status !== 201) throw new Error("Session not created");
}

function job(value: unknown): Job {
  const row = value as Partial<Job> | null;
  if (
    !row ||
    typeof row.id !== "string" ||
    !row.id ||
    typeof row.prompt !== "string" ||
    typeof row.status !== "string" ||
    !Object.hasOwn(statusText, row.status)
  )
    throw new Error("Invalid job");
  return {
    id: row.id,
    prompt: row.prompt,
    status: row.status,
    assetUrl: typeof row.assetUrl === "string" ? row.assetUrl : undefined,
  };
}

export async function platformSnapshot(signal?: AbortSignal) {
  const [q, rows] = await Promise.all(
    ["/quota", "/jobs"].map(async (path) =>
      (await request(path, { signal })).json(),
    ),
  );
  const balance = [q?.available, q?.held, q?.spent, q?.price];
  if (
    !balance.every((v) => Number.isSafeInteger(v) && v >= 0) ||
    q.price === 0 ||
    !Array.isArray(rows?.jobs)
  )
    throw new Error("Invalid platform snapshot");
  return {
    quota: {
      available: q.available,
      held: q.held,
      spent: q.spent,
      price: q.price,
    } as Quota,
    jobs: rows.jobs.map(job) as Job[],
  };
}

export async function submitPlatformJob(prompt: string, requestId: string) {
  const response = await request("/jobs", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": requestId,
    },
    body: JSON.stringify({ prompt }),
  });
  return job(await response.json());
}

export function safeAsset(url: string | undefined) {
  if (!url) return undefined;
  try {
    const target = new URL(url, window.location.origin);
    if (
      target.origin === window.location.origin &&
      !target.username &&
      !target.password &&
      /^https?:$/.test(target.protocol) &&
      /^\/api\/platform\/assets\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(
        target.pathname,
      )
    )
      return target.pathname + target.search;
  } catch {
    // Never render an unverified external URL.
  }
  return undefined;
}
