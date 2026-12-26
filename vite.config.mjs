import { aiService } from "./server/ai.mjs";
import { defineConfig } from "vite";

const platformPort = Number(process.env.DOUGE_PLATFORM_API_PORT ?? 8789);
const platformProxy =
  process.env.VITE_DOUGE_PLATFORM === "1"
    ? {
        "/api/platform": {
          target: `http://127.0.0.1:${platformPort}`,
          changeOrigin: false,
        },
      }
    : undefined;

export default defineConfig({
  server: {
    host: "127.0.0.1",
    proxy: platformProxy,
    fs: {
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/data/platform-private/**"],
    },
  },
  plugins: [
    {
      name: "douge-studio-ai",
      configureServer(server) {
        if (process.env.VITE_DOUGE_STATIC_PREVIEW !== "1") {
          server.middlewares.use(aiService());
        }
      },
    },
  ],
});
