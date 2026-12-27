import path from "node:path";
import { fileURLToPath } from "node:url";
import { aiService } from "./server/ai.mjs";
import { build as viteBuild, defineConfig } from "vite";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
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
    (() => {
      let isBuild = false;
      let outDir = "dist";
      return {
        name: "douge-studio-ai",
        configResolved(resolved) {
          isBuild = resolved.command === "build";
          outDir = resolved.build?.outDir || "dist";
        },
        configureServer(server) {
          if (process.env.VITE_DOUGE_STATIC_PREVIEW !== "1") {
            server.middlewares.use(
              aiService(fetch, {
                loadAlgorithm: () =>
                  server.ssrLoadModule("/src/algorithm/pipeline-core.ts"),
              }),
            );
          }
        },
        async closeBundle() {
          if (!isBuild) return;
          await viteBuild({
            configFile: false,
            logLevel: "silent",
            build: {
              emptyOutDir: false,
              outDir: path.resolve(ROOT_DIR, outDir),
              target: "es2022",
              minify: false,
              lib: {
                entry: path.resolve(ROOT_DIR, "src/algorithm/pipeline-core.ts"),
                formats: ["es"],
                fileName: () => "server-algorithm.mjs",
              },
            },
          });
        },
      };
    })(),
  ],
});
