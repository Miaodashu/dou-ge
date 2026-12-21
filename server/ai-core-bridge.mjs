// Optional Vite Connect middleware. Mount via server.middlewares.use(aiCoreBridge()).
// POST requests need Origin matching the local Host, application/json, and X-Douge-Core: 1.
// This forwards only allowlisted API operations to a local Python demo service.
export function aiCoreBridge({
  port = process.env.DOUGE_AI_CORE_PORT ?? "8764",
} = {}) {
  const rawPort = String(port);
  if (!/^[1-9]\d{0,4}$/.test(rawPort) || +rawPort > 65535)
    throw new Error("Invalid DOUGE_AI_CORE_PORT");
  const prefix = "/api/ai-core";
  const id = "[A-Za-z0-9_-]{1,128}";
  const get = new RegExp(
    "^/v1/(?:sessions(?:/" + id + ")?|assets/" + id + ")$",
  );
  const post = new RegExp(
    "^/v1/(?:sessions(?:/" +
      id +
      "/(?:messages|selection|memory))?|jobs/" +
      id +
      "/(?:confirm|cancel))$",
  );
  const asset = new RegExp("^/v1/assets/" + id + "$");
  const writeJSON = (res, status, error) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify({ error }));
  };
  const maxRequest = 64 * 1024;
  return async (req, res, next) => {
    const url = req.url ?? "";
    if (url !== prefix && !url.startsWith(prefix + "/")) return next();
    const suffix = url.slice(prefix.length);
    const qmark = suffix.indexOf("?");
    const path = qmark < 0 ? suffix : suffix.slice(0, qmark);
    const cursor = qmark < 0 ? "" : suffix.slice(qmark);
    const sessionRead = new RegExp("^/v1/sessions/" + id + "$");
    if (
      cursor &&
      (req.method !== "GET" ||
        !sessionRead.test(path) ||
        !/^\?after=(?:0|[1-9]\d{0,14})$/.test(cursor))
    )
      return writeJSON(res, 404, "不支持此请求参数");
    const method = req.method;
    const host = req.headers.host;
    if (
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress,
      ) ||
      !/^(?:127\.0\.0\.1|localhost)(?::[1-9]\d{0,4})?$/.test(host ?? "")
    )
      return writeJSON(res, 403, "本机 AI 服务只接受本机连接");
    if (method !== "GET" && method !== "POST")
      return writeJSON(res, 405, "不支持此请求方法");
    if (!(method === "GET" ? get : post).test(path))
      return writeJSON(res, 404, "不支持此 AI 路径");
    if (
      method === "POST" &&
      (req.headers.origin !== "http://" + host ||
        req.headers["x-douge-core"] !== "1" ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
          req.headers["content-type"] ?? "",
        ))
    )
      return writeJSON(res, 403, "不允许此来源调用本机 AI 服务");
    if (
      method === "GET" &&
      ((req.headers.origin && req.headers.origin !== "http://" + host) ||
        ["cross-site", "same-site"].includes(req.headers["sec-fetch-site"]))
    )
      return writeJSON(res, 403, "不允许跨站访问本机 AI 服务");

    const ctrl = new AbortController();
    const disconnect = () => ctrl.abort();
    res.once("close", disconnect);
    const timer = setTimeout(disconnect, 30_000);
    try {
      let body;
      const headers = {
        accept: asset.test(path)
          ? "image/png,image/jpeg,image/webp,application/json"
          : "application/json",
      };
      if (method === "POST") {
        if (Number(req.headers["content-length"]) > maxRequest) {
          req.resume();
          return writeJSON(res, 413, "请求数据过大");
        }
        const chunks = [];
        let bytes = 0;
        const complete = await new Promise((resolve, reject) => {
          const cleanup = () => {
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            ctrl.signal.removeEventListener("abort", onAbort);
          };
          const onEnd = () => {
            cleanup();
            resolve(true);
          };
          const onError = (error) => {
            cleanup();
            reject(error);
          };
          const onAbort = () => onError(new Error("aborted"));
          const onData = (chunk) => {
            bytes += chunk.length;
            if (bytes > maxRequest) {
              cleanup();
              req.resume();
              resolve(false);
            } else chunks.push(chunk);
          };
          req.on("data", onData);
          req.once("end", onEnd);
          req.once("error", onError);
          ctrl.signal.addEventListener("abort", onAbort, { once: true });
        });
        if (!complete) return writeJSON(res, 413, "请求数据过大");
        body = Buffer.concat(chunks);
        try {
          const value = JSON.parse(body.toString("utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error();
        } catch {
          return writeJSON(res, 400, "请求必须为 JSON 对象");
        }
        headers["content-type"] = "application/json";
        headers["x-douge-demo"] = "1";
      }
      const upstream = await fetch(
        "http://127.0.0.1:" + rawPort + path + cursor,
        { method, headers, body, redirect: "error", signal: ctrl.signal },
      );
      const type = upstream.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase();
      const allowed =
        type === "application/json" ||
        (asset.test(path) &&
          upstream.ok &&
          ["image/png", "image/jpeg", "image/webp"].includes(type));
      const limit = type?.startsWith("image/")
        ? 32 * 1024 * 1024
        : 8 * 1024 * 1024;
      if (
        !allowed ||
        !upstream.body ||
        Number(upstream.headers.get("content-length")) > limit
      ) {
        await upstream.body?.cancel();
        return writeJSON(res, 502, "本机 AI 服务返回无效响应");
      }
      const reader = upstream.body.getReader();
      const chunks = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          await reader.cancel();
          return writeJSON(res, 502, "本机 AI 服务响应过大");
        }
        chunks.push(value);
      }
      if (!res.destroyed) {
        res.writeHead(upstream.status, {
          "Content-Type": type,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(Buffer.concat(chunks, bytes));
      }
    } catch {
      req.resume();
      return writeJSON(
        res,
        ctrl.signal.aborted ? 504 : 502,
        ctrl.signal.aborted ? "本机 AI 服务请求超时" : "无法连接本机 AI 服务",
      );
    } finally {
      clearTimeout(timer);
      res.off("close", disconnect);
    }
  };
}
