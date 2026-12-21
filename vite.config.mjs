import { aiService } from "./server/ai.mjs";
import { aiCoreBridge } from "./server/ai-core-bridge.mjs";
import { defineConfig } from "vite";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
let queue = Promise.resolve();
const allowed = new Set([
  "put",
  "delete",
  "list",
  "info",
  "migrate",
  "import",
  "restore",
  "export",
  "snapshot",
]);
function call(action, body) {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", ["server/archive.py", action], { cwd: root });
    const chunks = [];
    proc.stdout.on("data", (chunk) => chunks.push(chunk));
    proc.stderr.on("data", (msg) => console.error(msg.toString()));
    proc.on("error", reject);
    proc.on("close", (code) =>
      code
        ? reject(Error("本地数据库操作失败"))
        : resolve(Buffer.concat(chunks)),
    );
    proc.stdin.on("error", () => {});
    proc.stdin.end(body);
  });
}
function setup(server) {
  if (process.env.DOUGE_AI_CORE === "1") server.middlewares.use(aiCoreBridge());
  if (process.env.DOUGE_CORE_ISOLATED === "1") return;
  if (process.env.DOUGE_AI_CORE !== "1") server.middlewares.use(aiService());
  server.middlewares.use((req, res, next) => {
    const action = req.url?.match(/^\/api\/archive\/([a-z]+)$/)?.[1];
    if (!action) return next();
    const host = req.headers.host;
    if (
      !allowed.has(action) ||
      req.method !== "POST" ||
      !/^((127\.0\.0\.1)|localhost)(:\d+)?$/.test(host) ||
      req.headers.origin !== "http://" + host ||
      req.headers["x-douge"] !== "local" ||
      req.headers["content-type"] !== "application/json"
    ) {
      res.writeHead(403).end();
      return;
    }
    let bytes = 0;
    const parts = [];
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes <= 256 * 1024 * 1024) parts.push(chunk);
    });
    req.on("end", () => {
      if (bytes > 256 * 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
      const operation = queue.then(() => call(action, Buffer.concat(parts)));
      queue = operation.catch(() => {});
      operation.then(
        (result) => {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(result);
        },
        () => res.writeHead(422).end(),
      );
    });
  });
}
export default defineConfig({
  server: {
    host: "127.0.0.1",
    cors: false,
    ...(process.env.DOUGE_PLATFORM_LOCAL === "1" ? {proxy:{
      "/api/platform": {
        target:"http://127.0.0.1:" + (process.env.DOUGE_PLATFORM_API_PORT ?? "8789"),
      },
    }} : {}),
    watch: {
      usePolling: true,
      interval: 500,
      ignored: ["**/data/**", "**/dist/**", "**/test-results/**"],
    },
    fs: {
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/data/**",
        "**/*.db*",
        "**/*.tmp",
      ],
    },
  },
  preview: { host: "127.0.0.1", cors: false },
  plugins: [
    {
      name: "douge-local-archive",
      configureServer: setup,
      configurePreviewServer: setup,
    },
  ],
});
