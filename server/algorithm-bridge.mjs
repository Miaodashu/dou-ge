// Zero-redundancy isomorphic loader for `src/algorithm/pipeline-core.ts`:
//   1. Custom loader (Vite dev middleware `server.ssrLoadModule` for HMR);
//   2. Pre-built `dist/server-algorithm.mjs` (zero `node_modules` / zero TS
//      compiler / read-only filesystem safe for `node server/serve.mjs`);
//   3. In-memory `esbuild` fallback when running `node --test` before `npm run build`.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_BUNDLE_PATH = path.resolve(SERVER_DIR, "../dist/server-algorithm.mjs");
const SRC_ALGO_DIR = path.resolve(SERVER_DIR, "../src/algorithm");
const SRC_ENTRY_PATH = path.resolve(SRC_ALGO_DIR, "pipeline-core.ts");

let cachedAlgoPromise = null;

function safeMtimeMs(targetPath) {
  try {
    return statSync(targetPath).mtimeMs;
  } catch {
    return -1;
  }
}

function newestSourceMtimeMs() {
  try {
    const entries = readdirSync(SRC_ALGO_DIR);
    let newest = 0;
    for (const name of entries) {
      if (!name.endsWith(".ts") && !name.endsWith(".json")) continue;
      const m = safeMtimeMs(path.join(SRC_ALGO_DIR, name));
      if (m > newest) newest = m;
    }
    for (const assetName of ["palette.json", "palette-mard-291.json"]) {
      const m = safeMtimeMs(
        path.resolve(SERVER_DIR, "../src/assets", assetName),
      );
      if (m > newest) newest = m;
    }
    return newest;
  } catch {
    return -1;
  }
}

export async function loadPipelineAlgorithm(customLoader) {
  if (typeof customLoader === "function") {
    return customLoader();
  }
  if (cachedAlgoPromise) return cachedAlgoPromise;

  cachedAlgoPromise = (async () => {
    const distMtime = safeMtimeMs(DIST_BUNDLE_PATH);
    const srcMtime = newestSourceMtimeMs();

    // Production (`src/algorithm` absent -> srcMtime < 0) or fresh `npm run build`
    if (distMtime > 0 && (srcMtime < 0 || distMtime >= srcMtime)) {
      return import(pathToFileURL(DIST_BUNDLE_PATH).href);
    }

    // Dev/test fallback prior to `npm run build`: use `vite` (a direct dependency
    // in package.json, compatible with both npm flat and pnpm strict layouts)
    try {
      const { build: viteBuild } = await import("vite");
      const out = await viteBuild({
        configFile: false,
        logLevel: "silent",
        build: {
          write: false,
          target: "es2022",
          minify: false,
          lib: {
            entry: SRC_ENTRY_PATH,
            formats: ["es"],
            fileName: () => "server-algorithm.mjs",
          },
        },
      });
      const roll = Array.isArray(out) ? out[0] : out;
      const chunk = roll.output.find((item) => item.type === "chunk");
      const b64 = Buffer.from(chunk.code, "utf8").toString("base64");
      return import("data:text/javascript;base64," + b64);
    } catch (err) {
      if (distMtime > 0) {
        return import(pathToFileURL(DIST_BUNDLE_PATH).href);
      }
      cachedAlgoPromise = null;
      throw err;
    }
  })();

  return cachedAlgoPromise;
}
