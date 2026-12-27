import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { aiService } from "../server/ai.mjs";
import { loadPipelineAlgorithm } from "../server/algorithm-bridge.mjs";
import { encodePngRgba } from "../server/png-codec.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const algo = await loadPipelineAlgorithm();
const { paletteCodes, paletteRgb } = algo;

function makeBoardPngDataUrl(cols = 10, rows = 10, cellPx = 24) {
  const width = cols * cellPx;
  const height = rows * cellPx;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const f15 = paletteCodes.indexOf("F15");
  const h7 = paletteCodes.indexOf("H7");
  const radius = cellPx / 2;

  for (let y = 0; y < height; y++) {
    const j = Math.floor(y / cellPx);
    const cy = (j + 0.5) * cellPx;
    for (let x = 0; x < width; x++) {
      const i = Math.floor(x / cellPx);
      const cx = (i + 0.5) * cellPx;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      let r = 242;
      let g = 242;
      let b = 238;
      const inFace = i >= 2 && i <= cols - 3 && j >= 2 && j <= rows - 3;
      const isEye = i === 3 && j === 3;
      if (!inFace) {
        const peg = d < radius * 0.28 ? 0.99 : 0.96;
        r = g = b = Math.round(255 * peg);
      } else {
        const pid = isEye ? h7 : f15;
        const [pr, pg, pb] = paletteRgb[pid];
        const k = d < radius * 0.26 ? 0.45 : 1;
        r = Math.round(pr * k);
        g = Math.round(pg * k);
        b = Math.round(pb * k);
      }
      const o = (y * width + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
  const png = encodePngRgba(rgba, width, height);
  return {
    dataUrl: "data:image/png;base64," + png.toString("base64"),
    png,
    rgba,
    width,
    height,
  };
}

async function startPipelineServer(t, mockUpstream, options = {}) {
  const handler = aiService(mockUpstream, options);
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const postJson = async (action, body, token = "") => {
    const res = await fetch(`${origin}/api/studio/${action}`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, doc: await res.json() };
  };

  const postNdjson = async (body, token = "") => {
    const res = await fetch(`${origin}/api/studio/pipeline`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify({ ...body, stream: true }),
    });
    const text = await res.text();
    const events = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return { status: res.status, headers: res.headers, events };
  };

  return { origin, postJson, postNdjson };
}

test("AC-02, AC-04 & S2: DeepSeek pure-vision streams NDJSON, skips Step 2 with 0 image calls, enforces manual locks, and survives Step 5 429 via checkpoint preservation", async (t) => {
  const board = makeBoardPngDataUrl(10, 10);
  const seenUrls = [];
  let failStep5 = false;

  const { postJson, postNdjson } = await startPipelineServer(
    t,
    async (url, init = {}) => {
      seenUrls.push(url);
      if (init.method === "GET") return Response.json({ data: [{ id: "deepseek-flash" }] });
      const reqBody = JSON.parse(init.body);
      const promptText = reqBody.messages?.[0]?.content?.[0]?.text ?? "";

      if (promptText.includes("场景诊断专家")) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  subjectSummary: "测试脸谱",
                  symmetry: "bilateral_x",
                  symmetryAxis: 0.5,
                  subjectBox: [0.15, 0.15, 0.85, 0.85],
                  ignoreRegions: [[0, 0, 0.1, 0.1]],
                  watermarkRegions: [],
                  contamination: {
                    heavyGlare: true, // Even when true, pure-vision DeepSeek MUST skip Step 2!
                    heavyShadow: false,
                    severeMelt: false,
                    glareRegions: [],
                  },
                  backgroundType: "pegboard",
                  estimatedCols: 10,
                  estimatedRows: 10,
                  estimatedColorCount: 2,
                  dominantColors: [
                    { name: "肤色", mardCode: "F15", weight: 0.9 },
                    { name: "眼珠", mardCode: "H7", weight: 0.1 },
                  ],
                  confidence: 0.95,
                }),
              },
            },
          ],
        });
      }

      if (promptText.includes("同屏比色定号")) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  emptyClusterIds: [],
                  merges: [],
                  assignments: [{ clusterId: 1, mardCode: "F15" }],
                  focusWindows: [
                    { colStart: 3, rowStart: 3, cols: 6, rows: 6, reason: "右眼补齐" },
                  ],
                  note: "确认主色 F15",
                }),
              },
            },
          ],
        });
      }

      if (promptText.includes("微距五官与断线修补")) {
        if (failStep5) {
          return Response.json(
            { error: "rate_limit_exceeded requests per minute" },
            { status: 429 },
          );
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  patches: [
                    { col: 7, row: 4, mardCode: "H7" }, // symmetric right eye at (x=6, y=3 -> idx 36)
                    { col: 1, row: 1, mardCode: "F15" }, // outside window & manualEmpty 0
                  ],
                  note: "补上对称右眼",
                }),
              },
            },
          ],
        });
      }

      return Response.json({ error: "unexpected" }, { status: 404 });
    },
  );

  const conn = await postJson("test", {
    service: "DeepSeek",
    model: "",
    visionModel: "deepseek-flash",
    key: "sk-deepseek-pipe-secret",
  });
  assert.equal(conn.status, 200);
  const token = conn.doc.token;
  seenUrls.length = 0;

  const h1Id = paletteCodes.indexOf("H1");
  const h7Id = paletteCodes.indexOf("H7");
  const f15Id = paletteCodes.indexOf("F15");

  // 1. Full NDJSON streaming run
  const run1 = await postNdjson(
    {
      confirm: true,
      scanKind: "pegboard_wip",
      cols: 10,
      rows: 10,
      warpedImage: board.dataUrl,
      manualEmptyCells: [0],
      manualAnchors: [{ cellIndex: 1, paletteId: h1Id }],
    },
    token,
  );
  assert.equal(run1.status, 200);
  assert.equal(run1.headers.get("x-accel-buffering"), "no");
  assert.match(run1.headers.get("content-type"), /application\/x-ndjson/);
  assert.equal(
    seenUrls.some((u) => u.includes("/images/")),
    false,
    "pure-vision session must never call image generation endpoint",
  );

  const result1 = run1.events.find((e) => e.type === "result");
  assert.ok(result1, "NDJSON stream must end with a result frame");
  assert.equal(result1.degraded, false);
  const cleanseStep = result1.steps.find((s) => s.id === "cleanse");
  assert.equal(cleanseStep.status, "skipped");
  assert.equal(result1.grid[3 * 10 + 6], h7Id, "Step 5 micro-patch applied");
  assert.equal(result1.grid[0], -1, "manualEmptyCells 100% preserved");
  assert.equal(result1.grid[1], h1Id, "manualAnchors 100% preserved");
  assert.ok(result1.clusters.length >= 1);
  assert.equal(
    result1.clusters.some(
      (c) => c.cellIndices.includes(0) || c.cellIndices.includes(1),
    ),
    false,
    "P3-02: manually locked cells must not enter interactive recolor clusters",
  );

  // 2. Step 5 429 rate-limit -> preserves Step 4 checkpoint grid (`degraded: true`)!
  failStep5 = true;
  const run2 = await postJson(
    "pipeline",
    {
      confirm: true,
      stream: false,
      scanKind: "pegboard_wip",
      cols: 10,
      rows: 10,
      warpedImage: board.dataUrl,
      manualEmptyCells: [0],
      manualAnchors: [{ cellIndex: 1, paletteId: h1Id }],
    },
    token,
  );
  assert.equal(run2.status, 200);
  assert.equal(run2.doc.degraded, true);
  assert.equal(
    run2.doc.steps.find((s) => s.id === "micro_repair").status,
    "degraded",
  );
  assert.equal(run2.doc.grid[5 * 10 + 5], f15Id, "Step 4 face cluster preserved");
  assert.equal(run2.doc.grid[0], -1);
  assert.equal(run2.doc.grid[1], h1Id);
});

test("AC-02: Step 2 image-edit triggers on heavyGlare and falls back seamlessly when model distorts geometry", async (t) => {
  const board = makeBoardPngDataUrl(10, 10);
  // Distorted blank white image from rogue image-edit model
  const blankPng = encodePngRgba(
    new Uint8ClampedArray(10 * 24 * 10 * 24 * 4).fill(255),
    240,
    240,
  );
  let imageGenCalls = 0;

  const { postJson } = await startPipelineServer(t, async (url, init = {}) => {
    if (init.method === "GET") return Response.json({ id: "ok" });
    if (url.includes("/images/edits")) {
      imageGenCalls++;
      return Response.json({ data: [{ b64_json: blankPng.toString("base64") }] });
    }
    const reqBody = JSON.parse(init.body);
    const promptText = reqBody.messages?.[0]?.content?.[0]?.text ?? "";
    if (promptText.includes("场景诊断专家")) {
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                contamination: { heavyGlare: true },
                backgroundType: "pegboard",
                confidence: 0.9,
              }),
            },
          },
        ],
      });
    }
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              emptyClusterIds: [],
              merges: [],
              assignments: [],
              focusWindows: [],
            }),
          },
        },
      ],
    });
  });

  // Also verify allowVisionFallback when image model returns 404 on probe
  const connected = await postJson("test", {
    service: "OpenAI",
    model: "gpt-image-1",
    visionModel: "gpt-4o-mini",
    key: "sk-openai-cleanse-gate",
  });
  assert.equal(connected.status, 200);

  const res = await postJson(
    "pipeline",
    {
      confirm: true,
      scanKind: "pegboard_wip",
      cols: 10,
      rows: 10,
      warpedImage: board.dataUrl,
    },
    connected.doc.token,
  );
  assert.equal(res.status, 200);
  assert.equal(imageGenCalls, 1);
  const cleanseStep = res.doc.steps.find((s) => s.id === "cleanse");
  assert.equal(
    cleanseStep.status,
    "fallback",
    "distorted blank image must be rejected by Step 2 quality gate",
  );
  assert.ok(
    res.doc.grid.filter((v) => v >= 0).length >= 30,
    "original board beads must survive Step 2 fallback",
  );
});

test("S2 vision-first probe fallback: allowVisionFallback connects cleanly when image model endpoint is 404", async (t) => {
  const { postJson } = await startPipelineServer(t, async (url) => {
    if (url.endsWith("/models/gpt-image-1")) {
      return Response.json({ error: "model_not_found" }, { status: 404 });
    }
    if (url.endsWith("/models/gpt-4o-mini")) {
      return Response.json({ id: "gpt-4o-mini" });
    }
    return Response.json({ error: "unexpected" }, { status: 404 });
  });

  const conn = await postJson("test", {
    service: "OpenAI",
    model: "gpt-image-1",
    visionModel: "gpt-4o-mini",
    allowVisionFallback: true,
    key: "sk-vision-only-perm-123",
  });
  assert.equal(conn.status, 200);
  assert.equal(conn.doc.model, "");
  assert.equal(conn.doc.visionModel, "gpt-4o-mini");
  assert.equal(conn.doc.capabilities.imageGenerate, false);
});

test("AC-01: isolated temp directory WITHOUT node_modules or src/algorithm runs server/serve.mjs + /api/studio/pipeline end-to-end", async (t) => {
  const isoDir = mkdtempSync(path.join(tmpdir(), "douge-prod-iso-"));
  t.after(() => rmSync(isoDir, { recursive: true, force: true }));

  mkdirSync(path.join(isoDir, "dist"), { recursive: true });
  mkdirSync(path.join(isoDir, "src", "assets"), { recursive: true });
  cpSync(path.join(REPO_ROOT, "server"), path.join(isoDir, "server"), {
    recursive: true,
  });
  cpSync(
    path.join(REPO_ROOT, "src", "assets", "palette.json"),
    path.join(isoDir, "src", "assets", "palette.json"),
  );
  cpSync(
    path.join(REPO_ROOT, "package.json"),
    path.join(isoDir, "package.json"),
  );

  const builtAlgoPath = path.join(REPO_ROOT, "dist", "server-algorithm.mjs");
  if (existsSync(builtAlgoPath)) {
    cpSync(
      builtAlgoPath,
      path.join(isoDir, "dist", "server-algorithm.mjs"),
    );
  } else {
    const { build: viteBuild } = await import("vite");
    await viteBuild({
      configFile: false,
      logLevel: "silent",
      build: {
        emptyOutDir: false,
        outDir: path.join(isoDir, "dist"),
        target: "es2022",
        minify: false,
        lib: {
          entry: path.join(REPO_ROOT, "src", "algorithm", "pipeline-core.ts"),
          formats: ["es"],
          fileName: () => "server-algorithm.mjs",
        },
      },
    });
  }
  writeFileSync(
    path.join(isoDir, "dist", "index.html"),
    "<!doctype html><title>douge-iso</title>",
  );

  const board = makeBoardPngDataUrl(8, 8);
  const runnerScript = `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { createDougeServer } from "./server/serve.mjs";
    import { aiService } from "./server/ai.mjs";

    assert.equal(existsSync("./node_modules"), false, "node_modules must not exist");
    assert.equal(existsSync("./src/algorithm"), false, "src/algorithm must not exist");

    const ai = aiService(async (url, init = {}) => {
      if (init.method === "GET") return Response.json({ data: [] });
      const body = JSON.parse(init.body);
      const text = body.messages?.[0]?.content?.[0]?.text ?? "";
      if (text.includes("场景诊断专家")) {
        return Response.json({
          choices: [{ message: { content: '{"backgroundType":"pegboard","confidence":0.9}' } }],
        });
      }
      if (text.includes("同屏比色定号")) {
        return Response.json({
          choices: [{ message: { content: '{"emptyClusterIds":[],"merges":[],"assignments":[{"clusterId":1,"mardCode":"F15"}],"focusWindows":[{"colStart":2,"rowStart":2,"cols":6,"rows":6,"reason":"eye"}]}' } }],
        });
      }
      return Response.json({
        choices: [{ message: { content: '{"patches":[{"col":5,"row":4,"mardCode":"H7"}]}' } }],
      });
    });

    const server = createDougeServer({ ai });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const origin = "http://127.0.0.1:" + server.address().port;

    const connRes = await fetch(origin + "/api/studio/test", {
      method: "POST",
      headers: { Origin: origin, "X-Douge": "studio", "Content-Type": "application/json" },
      body: JSON.stringify({ service: "DeepSeek", model: "", visionModel: "deepseek-flash", key: "sk-iso-test-123456" }),
    });
    const conn = await connRes.json();
    assert.equal(connRes.status, 200);

    const pipeRes = await fetch(origin + "/api/studio/pipeline", {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": conn.token,
      },
      body: JSON.stringify({
        confirm: true,
        stream: false,
        scanKind: "pegboard_wip",
        cols: 8,
        rows: 8,
        warpedImage: ${JSON.stringify(board.dataUrl)},
      }),
    });
    const doc = await pipeRes.json();
    assert.equal(pipeRes.status, 200, doc.error);
    assert.equal(doc.ok, true);
    assert.equal(doc.grid.length, 64);
    assert.ok(doc.clusters.length >= 1);
    server.close();
  `;
  writeFileSync(path.join(isoDir, "run-iso.mjs"), runnerScript);

  const child = spawnSync(process.execPath, ["run-iso.mjs"], {
    cwd: isoDir,
    encoding: "utf8",
  });
  assert.equal(
    child.status,
    0,
    `Isolated prod run failed:\nSTDOUT: ${child.stdout}\nSTDERR: ${child.stderr}`,
  );
});
