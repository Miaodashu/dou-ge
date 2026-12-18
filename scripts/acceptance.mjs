import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "douge-acceptance-"));
try {
  const env = { ...process.env, DOUGE_E2E_ISOLATED: "1" };
  for (const [format, type, key, color] of [
    ["jpg", "image/jpeg", "DOUGE_JPG", "#73458d"],
    ["png", "image/png", "DOUGE_PNG", "#3479ab"],
  ]) {
    const canvas = createCanvas(320, 320);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#edc496";
    ctx.fillRect(0, 0, 320, 320);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(163, 160, 88, 102, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#241c33";
    for (const y of [118, 154, 205])
      for (const x of [105, 193]) ctx.fillRect(x, y, 20, 17);
    const file = join(dir, "sample." + format);
    writeFileSync(file, canvas.toBuffer(type));
    env[key] = file;
  }
  const run = spawnSync(
    process.execPath,
    [
      join(root, "node_modules", "@playwright", "test", "cli.js"),
      "test",
      "--config=tests/playwright.acceptance.config.mjs",
      ...process.argv.slice(2),
    ],
    { cwd: root, env, stdio: "inherit" },
  );
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
