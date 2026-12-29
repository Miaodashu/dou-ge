import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { origin } from "./e2e-support.mjs";

const e2ePort = Number(process.env.DOUGE_E2E_PORT || 5182);

export default defineConfig({
  testDir: ".",
  testMatch: /(studio|runner-reliability|board-scan)\.spec\.js$/,
  use: {
    baseURL: origin,
    launchOptions: process.env.DOUGE_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.DOUGE_CHROMIUM_EXECUTABLE }
      : {},
  },
  workers: 2,
  webServer: {
    command: `npm run dev -- --config tests/vite.acceptance.config.mjs --port ${e2ePort} --strictPort`,
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url: origin,
    reuseExistingServer: false,
  },
});
