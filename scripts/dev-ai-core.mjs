import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const isolated = process.argv.includes("--isolated");
const work = isolated ? mkdtempSync(join(tmpdir(), "douge-core-e2e-")) : null;
const path = work
  ? join(work, "demo.sqlite3")
  : join(root, "data", "ai-core.sqlite3");
const corePort = isolated ? "18764" : process.env.DOUGE_AI_CORE_PORT || "8764";
const webPort = isolated ? "5189" : process.env.DOUGE_WEB_PORT || "5173";
const valid = (s) => /^[1-9]\d{0,4}$/.test(s) && Number(s) < 65536;
if (!valid(corePort) || !valid(webPort)) throw Error("端口无效");
mkdirSync(dirname(path), { recursive: true });
const children = new Set();
let closing = false;
function shutdown(code) {
  if (closing) return;
  closing = true;
  for (const child of children) child.kill("SIGTERM");
  const finalize = () => {
    if (work) rmSync(work, { recursive: true, force: true });
    process.exit(code);
  };
  if (!children.size) finalize();
  let killed = 0;
  for (const child of children)
    child.once("exit", () => {
      if (++killed >= children.size) finalize();
    });
  setTimeout(finalize, 1500).unref();
}
process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));
function start(cmd, args, env) {
  const child = spawn(cmd, args, {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.stderr.pipe(process.stderr);
  child.on("error", (err) => {
    console.error(err.message);
    shutdown(1);
  });
  child.on("exit", (code) => {
    if (!closing) {
      children.delete(child);
      shutdown(code ?? 1);
    }
  });
  return child;
}
const env = {
  ...process.env,
  DOUGE_AI_CORE: "1",
  VITE_DOUGE_AI_CORE: "1",
  DOUGE_AI_CORE_PORT: corePort,
  ...(isolated ? { DOUGE_CORE_ISOLATED: "1" } : {}),
};
const py = start(
  "python3",
  ["server/ai_core.py", "--serve", "--db", path, "--port", corePort],
  env,
);
let warm = false;
py.stdout.setEncoding("utf8");
py.stdout.on("data", (text) => {
  process.stdout.write(text);
  if (warm || closing || !text.includes("127.0.0.1:" + corePort)) return;
  warm = true;
  const vite = start(
    process.execPath,
    [
      join(root, "node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      webPort,
      "--strictPort",
    ],
    env,
  );
  vite.stdout.pipe(process.stdout);
});
