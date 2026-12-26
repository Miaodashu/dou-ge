import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { aiService } from "./ai.mjs";

const DEFAULT_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../dist",
);

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

function contentTypeFor(filePath) {
  return (
    MIME_BY_EXT[path.extname(filePath).toLowerCase()] ??
    "application/octet-stream"
  );
}

async function statFile(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function cacheControlFor(relativePath) {
  if (relativePath === "" || relativePath === "index.html") return "no-cache";
  if (relativePath.startsWith("assets/"))
    return "public, max-age=31536000, immutable";
  return "public, max-age=3600";
}

async function sendFile(req, res, filePath, info, relativePath) {
  res.writeHead(200, {
    "Content-Type": contentTypeFor(filePath),
    "Content-Length": info.size,
    "Cache-Control": cacheControlFor(relativePath),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  await pipeline(createReadStream(filePath), res);
}

async function handleStatic(req, res, distDir) {
  let pathname;
  try {
    pathname = decodeURIComponent(
      new URL(req.url || "/", "http://127.0.0.1").pathname,
    );
  } catch {
    return sendText(res, 400, "请求路径无效");
  }
  if (pathname.includes("\0")) return sendText(res, 400, "请求路径无效");

  if (pathname.startsWith("/api/")) return sendJson(res, 404, { error: "接口不存在" });

  const method = req.method || "GET";
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, {
      Allow: "GET, HEAD",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    return res.end("Method Not Allowed");
  }

  const indexInfo = await statFile(path.join(distDir, "index.html"));
  if (!indexInfo) {
    return sendText(res, 503, "前端构建产物不存在，请先执行 npm run build");
  }

  const relative = pathname.split("/").filter(Boolean).join("/");
  const candidate = path.resolve(distDir, relative);
  const insideDist =
    candidate === distDir || candidate.startsWith(distDir + path.sep);
  if (!insideDist) return sendText(res, 404, "Not Found");

  if (relative) {
    const info = await statFile(candidate);
    if (info) return sendFile(req, res, candidate, info, relative);
    // Missing files with an extension must not silently return HTML.
    if (path.extname(relative)) return sendText(res, 404, "Not Found");
  }

  // SPA fallback for non-API GET/HEAD routes.
  return sendFile(
    req,
    res,
    path.join(distDir, "index.html"),
    indexInfo,
    "index.html",
  );
}

export function createDougeServer(options = {}) {
  const distDir = path.resolve(options.distDir ?? DEFAULT_DIST_DIR);
  const ai = options.ai ?? aiService();
  return createServer((req, res) => {
    ai(req, res, () => {
      handleStatic(req, res, distDir).catch(() => {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        sendText(res, 500, "服务内部错误");
      });
    });
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const rawPort = process.env.PORT ?? "8788";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT 无效");
    process.exit(1);
  }
  const server = createDougeServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`douge server listening on http://127.0.0.1:${port}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
