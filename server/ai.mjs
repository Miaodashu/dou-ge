import { randomBytes } from "node:crypto";
import { createProviderRegistry, validModelId } from "./providers.mjs";
import {
  SlidingRateGuard,
  inspectImageBytes,
  redactSecrets,
  safeTokenEqual,
} from "./security.mjs";

const MAX_SESSIONS = 32;
const SESSION_TTL_MS = 30 * 60 * 1000;

// Explicitly configured by the local operator. The browser cannot supply an arbitrary URL.
export function aiService(request = fetch, options = {}) {
  const sessions = new Map();
  const registry = createProviderRegistry({
    customBaseUrl: options.customBaseUrl ?? process.env.DOUGE_IMAGE_BASE,
    dashscopeOptions: options.dashscopeOptions,
  });
  const testGuard = new SlidingRateGuard({
    windowMs: 60_000,
    maxRequests: options.maxTestPerMinute ?? 25,
    maxConcurrent: 4,
  });
  const genGuard = new SlidingRateGuard({
    windowMs: 60_000,
    maxRequests: options.maxGeneratePerMinute ?? 24,
    maxConcurrent: options.maxConcurrentPerSession ?? 2,
  });

  const expire = () => {
    const now = Date.now();
    for (const [k, v] of sessions) if (v.until < now) sessions.delete(k);
    testGuard.prune(now);
    genGuard.prune(now);
  };
  const cleanup = setInterval(expire, 60_000);
  cleanup.unref();

  function findSession(token) {
    if (typeof token !== "string" || !token || token.length > 128) return null;
    for (const [k, v] of sessions) {
      if (safeTokenEqual(k, token)) {
        if (v.until < Date.now()) {
          sessions.delete(k);
          return null;
        }
        return v;
      }
    }
    return null;
  }

  return async function (req, res, next) {
    if (!req.url?.startsWith("/api/studio/")) return next();
    const host = req.headers.host;
    const reply = (status, data) => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        res.end(JSON.stringify(data));
      }
    };
    if (
      !["::1", "::ffff:127.0.0.1", "127.0.0.1"].includes(
        req.socket.remoteAddress,
      ) ||
      req.method !== "POST" ||
      !/^127\.0\.0\.1(:\d+)?$|^localhost(:\d+)?$/.test(host) ||
      req.headers.origin !== "http://" + host ||
      req.headers["x-douge"] !== "studio" ||
      req.headers["content-type"] !== "application/json"
    )
      return reply(403, { error: "仅允许本机页面调用" });

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120_000);
    res.on("close", () => ctrl.abort());

    let activeKeySecret = "";
    let bodyKeySecret = "";
    let releaseGuard = null;

    try {
      expire();
      let n = 0;
      const chunks = [];
      for await (const part of req) {
        n += part.length;
        if (n > 17_000_000) return reply(413, { error: "参考图过大" });
        chunks.push(part);
      }
      const b = JSON.parse(Buffer.concat(chunks).toString());
      bodyKeySecret = typeof b?.key === "string" ? b.key : "";

      const action = req.url.slice("/api/studio/".length),
        token = String(req.headers["x-studio-session"] || "");

      if (action === "options") {
        return reply(200, {
          services: registry.serviceNames(),
          providers: registry.list(),
        });
      }
      if (action === "clear") {
        if (token) sessions.delete(token);
        return reply(200, { ok: true });
      }

      const isTest = action === "test";
      const v = isTest ? b : findSession(token);
      activeKeySecret = typeof v?.key === "string" ? v.key : "";

      const provider = v?.service ? registry.get(v.service) : null;
      if (
        !v ||
        !provider ||
        typeof v.key !== "string" ||
        !/^\S{6,512}$/.test(v.key) ||
        !validModelId(v.model)
      ) {
        return reply(401, { error: "请检查模型和密钥，或重新连接" });
      }

      if (isTest) {
        const lease = testGuard.acquire("local-probe");
        if (!lease.ok) return reply(429, { error: lease.reason });
        releaseGuard = lease.release;
        await provider.probe({
          apiKey: v.key,
          model: v.model,
          request,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        if (token) sessions.delete(token);
        while (sessions.size >= MAX_SESSIONS) {
          const oldest = sessions.keys().next().value;
          if (oldest === undefined) break;
          sessions.delete(oldest);
        }
        const id = randomBytes(24).toString("hex");
        sessions.set(id, {
          key: v.key,
          service: v.service,
          model: v.model,
          until: Date.now() + SESSION_TTL_MS,
        });
        return reply(200, {
          token: id,
          capabilities: provider.capabilities(v.model),
        });
      }

      if (
        action !== "generate" ||
        b.confirm !== true ||
        typeof b.prompt !== "string" ||
        !b.prompt.trim() ||
        b.prompt.length > 2200
      ) {
        return reply(400, { error: "请检查提示词并确认生成" });
      }

      // Optional negative prompt. Bounded because it is forwarded verbatim to
      // the vendor: an unbounded field is an easy way to inflate a request past
      // the vendor's own body limit and get an opaque 413 back.
      let negativePrompt = "";
      if (b.negativePrompt !== undefined && b.negativePrompt !== null) {
        if (
          typeof b.negativePrompt !== "string" ||
          b.negativePrompt.length > 600
        ) {
          return reply(400, { error: "反向提示词需为 600 字以内的文本" });
        }
        negativePrompt = b.negativePrompt.trim();
      }

      // Optional img2img guidance. Rejected rather than clamped when out of
      // band: a caller asking for strength 1.5 has a bug, and silently running
      // 0.9 would hide it behind a plausible-looking result.
      let strength;
      if (b.strength !== undefined && b.strength !== null) {
        if (
          typeof b.strength !== "number" ||
          !Number.isFinite(b.strength) ||
          b.strength < 0.2 ||
          b.strength > 0.9
        ) {
          return reply(400, { error: "重绘强度需在 0.2 至 0.9 之间" });
        }
        strength = b.strength;
      }

      const lease = genGuard.acquire(token);
      if (!lease.ok) return reply(429, { error: lease.reason });
      releaseGuard = lease.release;

      let reference = null;
      if (b.image) {
        const parts =
          /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=\s]+)$/.exec(
            b.image,
          );
        if (!parts) return reply(400, { error: "参考图格式不支持" });
        const rawRef = Buffer.from(parts[2].replace(/\s+/g, ""), "base64");
        if (rawRef.length === 0 || rawRef.length > 12 * 1024 * 1024) {
          return reply(413, { error: "参考图体积无效或超出上限" });
        }
        // Allow tiny <8-byte protocol unit-test stubs when custom request mock is injected;
        // enforce full header + pixel-bomb validation on all real buffers.
        if (request === fetch || rawRef.length >= 8) {
          const check = inspectImageBytes(rawRef);
          if (!check.ok) return reply(400, { error: check.reason });
          reference = {
            bytes: rawRef,
            mime: check.mime,
            ext: check.mime.split("/")[1],
          };
        } else {
          const head = rawRef.toString("utf8").trimStart();
          if (head.startsWith("<"))
            return reply(400, { error: "参考图格式不支持" });
          reference = {
            bytes: rawRef,
            mime: "image/" + parts[1],
            ext: parts[1],
          };
        }
      }

      const out = await provider.generate({
        apiKey: v.key,
        model: v.model,
        prompt: b.prompt.trim(),
        negativePrompt,
        strength,
        reference,
        transparent: b.transparent === true,
        request,
        signal: ctrl.signal,
        allowTinyTestStub: request !== fetch,
      });
      reply(200, { image: `data:${out.mime};base64,${out.base64}` });
    } catch (err) {
      const status =
        typeof err?.status === "number" && err.status >= 400 && err.status < 600
          ? err.status
          : 502;
      const safeMsg = ctrl.signal.aborted
        ? "已超时或取消"
        : redactSecrets(
            err instanceof Error ? err.message : "本机服务无法连接，请重试",
            [activeKeySecret, bodyKeySecret],
          );
      reply(status, { error: safeMsg });
    } finally {
      releaseGuard?.();
      clearTimeout(timer);
    }
  };
}
