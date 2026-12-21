export const CORE = "/api/ai-core/v1";
export type CoreEvent = {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
};
export type SessionHead = { sessionId: string; title: string };
export type MemoryName = "subject" | "palette" | "lockedRegions" | "printNotes";
export type Memory = {
  name: MemoryName;
  value: string;
  sourceMessageId: string;
};
export type CorePage = SessionHead & {
  cursor: number;
  lastSeq: number;
  selectedVersionId: string | null;
  selectionRev: number;
  events: CoreEvent[];
  memory: Memory[];
};
export type Envelope = {
  requestId: string;
  text: string;
  intent: "generate" | "remix" | "transform";
  baseVersionId?: string;
  size: number;
  colors: number;
};
export type Candidate = {
  versionId: string;
  jobId: string;
  assetId: string;
  parentId: string | null;
  chartConfig: { size: number; colors: number };
};
export const isId = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
export class CoreError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}
export async function coreRequest<T>(
  path: string,
  body?: unknown,
  parent?: AbortSignal,
): Promise<T> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (parent?.aborted) ctrl.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  const timer = window.setTimeout(onAbort, 4500);
  try {
    const r = await fetch(CORE + path, {
      method: body === undefined ? "GET" : "POST",
      signal: ctrl.signal,
      credentials: "same-origin",
      cache: "no-store",
      headers:
        body === undefined
          ? undefined
          : {
              "Content-Type": "application/json",
              "X-Douge-Core": "1",
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.headers.get("content-type")?.includes("application/json"))
      throw new CoreError("core_unavailable", r.status);
    const data = await r.json();
    if (!r.ok) throw new CoreError(data?.error || "core_unavailable", r.status);
    return data as T;
  } finally {
    window.clearTimeout(timer);
    parent?.removeEventListener("abort", onAbort);
  }
}
export function projectEvents(events: CoreEvent[]) {
  const candidates: Candidate[] = [];
  const jobs = new Map<string, string>();
  let lastUser = "";
  const messages: { id: string; role: string; text: string; jobId?: string }[] =
    [];
  for (const e of events) {
    const p = e.payload;
    if (
      e.type === "message.created" &&
      isId(p.messageId) &&
      (p.role === "user" || p.role === "assistant") &&
      typeof p.text === "string"
    ) {
      messages.push({
        id: p.messageId,
        role: p.role,
        text: p.text,
        jobId: isId(p.jobId) ? p.jobId : undefined,
      });
      if (p.role === "user") lastUser = p.messageId;
    }
    if (e.type.startsWith("job.") && isId(p.jobId))
      jobs.set(p.jobId, e.type.slice(4));
    if (
      e.type === "candidate.ready" &&
      isId(p.versionId) &&
      isId(p.assetId) &&
      isId(p.jobId)
    ) {
      const cfg = p.chartConfig as
        Partial<Candidate["chartConfig"]> | undefined;
      if (
        !cfg ||
        !Number.isInteger(cfg.size) ||
        !Number.isInteger(cfg.colors) ||
        cfg.size! < 16 ||
        cfg.size! > 128 ||
        cfg.colors! < 2 ||
        cfg.colors! > 48
      )
        continue;
      jobs.set(p.jobId, "ready");
      candidates.push({
        versionId: p.versionId,
        jobId: p.jobId,
        assetId: p.assetId,
        parentId: isId(p.parentId) ? p.parentId : null,
        chartConfig: { size: cfg.size!, colors: cfg.colors! },
      });
    }
  }
  return { candidates, jobs, lastUser, messages };
}
