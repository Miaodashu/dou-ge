import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
const url = "http://127.0.0.1:5189";
export default defineConfig({
  testDir: ".",
  testMatch: "ai-engine-integration.spec.js",
  workers: 1,
  use: {
    baseURL: url,
    launchOptions: process.env.DOUGE_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.DOUGE_CHROMIUM_EXECUTABLE }
      : {},
  },
  webServer: {
    command: "node scripts/dev-ai-core.mjs --isolated",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url,
    reuseExistingServer: false,
  },
});
