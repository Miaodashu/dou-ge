import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:5192";
export default defineConfig({
  testDir: ".",
  testMatch: "platform-ai.spec.js",
  workers: 1,
  use: {
    baseURL,
    launchOptions: process.env.DOUGE_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.DOUGE_CHROMIUM_EXECUTABLE }
      : {},
  },
  webServer: {
    command: "npm run dev -- --host 127.0.0.1 --port 5192 --strictPort",
    cwd: new URL("..", import.meta.url).pathname,
    url: baseURL,
    env: {
      VITE_DOUGE_PLATFORM: "1",
      VITE_DOUGE_AI_CORE: "0",
      VITE_DOUGE_STATIC_PREVIEW: "0",
      DOUGE_CORE_ISOLATED: "1",
    },
  },
});
