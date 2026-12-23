import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { origin } from "./e2e-support.mjs";

export default defineConfig({
  testDir: ".",
  testMatch:
    /(studio|ai-studio|ai-wash|ai-restyle|ai-preview-history|ai-split|runner-reliability|board-scan)\.spec\.js$/,
  use: {
    baseURL: origin,
    launchOptions: process.env.DOUGE_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.DOUGE_CHROMIUM_EXECUTABLE }
      : {},
  },
  workers: 2,
  webServer: {
    command:
      "npm run dev -- --config tests/vite.acceptance.config.mjs --port 5182 --strictPort",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url: origin,
    reuseExistingServer: false,
  },
});
