import { randomUUID } from "node:crypto";
// Explicitly configured by the local operator. The browser cannot supply a URL.
export function aiService(request = fetch) {
  const sessions = new Map();
  const services = { OpenAI: "https://api.openai.com/v1" };
  const custom = process.env.DOUGE_IMAGE_BASE;
  if (custom) {
    const u = new URL(custom);
    if (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    )
      services["本机指定服务"] = custom.replace(/\/$/, "");
  }
  const expire = () => {
    for (const [k, v] of sessions) if (v.until < Date.now()) sessions.delete(k);
  };
  const cleanup = setInterval(expire, 60000);
  cleanup.unref();
  return async function (req, res, next) {
    if (!req.url?.startsWith("/api/studio/")) return next();
    const host = req.headers.host;
    const reply = (status, data) => {
      if (!res.destroyed) {
        res.writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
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
    const timer = setTimeout(() => ctrl.abort(), 120000);
    res.on("close", () => ctrl.abort());
    try {
      expire();
      let n = 0;
      const chunks = [];
      for await (const part of req) {
        n += part.length;
        if (n > 17000000) return reply(413, { error: "参考图过大" });
        chunks.push(part);
      }
      const b = JSON.parse(Buffer.concat(chunks).toString());
      const action = req.url.slice("/api/studio/".length),
        token = req.headers["x-studio-session"];
      if (action === "options")
        return reply(200, { services: Object.keys(services) });
      if (action === "clear") {
        sessions.delete(token);
        return reply(200, { ok: true });
      }
      const init = action === "test",
        v = init ? b : sessions.get(token);
      if (
        !v ||
        !Object.hasOwn(services, v.service) ||
        typeof v.key !== "string" ||
        !/^\S{6,512}$/.test(v.key) ||
        typeof v.model !== "string" ||
        v.model === "." ||
        v.model === ".." ||
        !/^[-.\w]{1,96}$/.test(v.model)
      )
        return reply(401, { error: "请检查模型和密钥，或重新连接" });
      const headers = { Authorization: "Bearer " + v.key };
      let body,
        path = "/models/" + encodeURIComponent(v.model);
      if (!init) {
        if (
          action !== "generate" ||
          b.confirm !== true ||
          typeof b.prompt !== "string" ||
          !b.prompt.trim() ||
          b.prompt.length > 1500
        )
          return reply(400, { error: "请检查提示词并确认生成" });
        if (b.image) {
          if (v.model.startsWith("dall-e-3"))
            return reply(400, { error: "该模型不支持参考图改绘" });
          const parts =
            /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=]+)$/.exec(
              b.image,
            );
          if (!parts) return reply(400, { error: "参考图格式不支持" });
          path = "/images/edits";
          body = new FormData();
          body.set("model", v.model);
          body.set("prompt", b.prompt);
          body.set(
            "image",
            new Blob([Buffer.from(parts[2], "base64")], {
              type: "image/" + parts[1],
            }),
            "image." + parts[1],
          );
        } else {
          path = "/images/generations";
          headers["Content-Type"] = "application/json";
          body = JSON.stringify({ model: v.model, prompt: b.prompt, n: 1 });
        }
      }
      const r = await request(services[v.service] + path, {
        method: init ? "GET" : "POST",
        body,
        headers,
        signal: ctrl.signal,
        redirect: "error",
      });
      if (!r.ok)
        return reply(400, {
          error:
            {
              401: "密钥无效",
              403: "服务拒绝访问",
              429: "额度不足或请求过于频繁",
              404: "模型或接口不可用",
            }[r.status] || "服务不支持本次请求，请核对模型能力",
        });
      if (init) {
        if (ctrl.signal.aborted) return;
        const id = randomUUID();
        sessions.delete(token);
        sessions.set(id, {
          key: v.key,
          service: v.service,
          model: v.model,
          until: Date.now() + 1800000,
        });
        return reply(200, { token: id });
      }
      const result = (await r.json()).data?.[0]?.b64_json;
      if (
        typeof result !== "string" ||
        !result.length ||
        result.length > 32000000 ||
        !/^[A-Za-z0-9+/=]+$/.test(result)
      )
        return reply(502, { error: "未收到可用的图片" });
      reply(200, { image: "data:image/png;base64," + result });
    } catch {
      reply(502, {
        error: ctrl.signal.aborted
          ? "已超时或取消"
          : "本机服务无法连接，请重试",
      });
    } finally {
      clearTimeout(timer);
    }
  };
}
