import assert from "node:assert/strict";
import {measured,signed} from "./scan-fixture.mjs";
import { spawnSync } from "node:child_process";
import {
  createProviderRegistry,
  parseFirstValidJsonObject,
  parseFirstValidPatchPayload,
  sanitizeVisionPatch,
} from "../server/providers.mjs";
import {
  runStudioPipeline,
  sanitizeClusterDecisions,
} from "../server/pipeline.mjs";
import { parsePhotoReview } from "../server/pipeline-review.mjs";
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
  const neighbour=algo.paletteOklab.findIndex((lab,i)=>i!==paletteCodes.indexOf("F15")&&
    Math.hypot(...lab.map((v,k)=>v-algo.paletteOklab[paletteCodes.indexOf("F15")][k]))<.12);
  assert.ok(neighbour>=0);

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
                    { col: 6, row: 4, mardCode: paletteCodes[neighbour] },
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

  const f15Id = paletteCodes.indexOf("F15");

  // 1. Full NDJSON streaming run
  const run1 = await postNdjson(
    measured({
      confirm: true,
      scanKind: "pegboard_wip",
      cols: 10,
      rows: 10,
      warpedImage: board.dataUrl,
      manualEmptyCells: [0],
      manualAnchors: [{ cellIndex: 1, paletteId: h1Id }],
    },algo),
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
  assert.equal(result1.grid[35],neighbour,"an authorised near-colour patch is accepted");
  assert.equal(result1.grid[3 * 10 + 6], f15Id, "far micro-patch blocked by measured colour");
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
    measured({
      confirm: true,
      stream: false,
      scanKind: "pegboard_wip",
      cols: 10,
      rows: 10,
      warpedImage: board.dataUrl,
      manualEmptyCells: [0],
      manualAnchors: [{ cellIndex: 1, paletteId: h1Id }],
    },algo),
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

test("AC-02: missing evidence rejected, even valid heavy glare cannot trigger image generation", async (t) => {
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
  assert.equal(res.status,400);
  assert.equal(imageGenCalls,0);
  const valid=await postJson("pipeline",measured({confirm:true,repairScope:"full_redraw",cols:10,rows:10,warpedImage:board.dataUrl},algo),connected.doc.token);
  assert.equal(valid.status,200);
  assert.equal(imageGenCalls,0);
  assert.equal(valid.doc.steps.find(s=>s.id==="cleanse").status,"skipped");
  assert.equal(valid.doc.grid.filter(id=>id>=0).length,100);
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
    path.join(REPO_ROOT, "src", "assets", "palette-mard-291.json"),
    path.join(isoDir, "src", "assets", "palette-mard-291.json"),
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
      body: JSON.stringify(${JSON.stringify(measured({confirm:true,stream:false,scanKind:"pegboard_wip",cols:8,rows:8,warpedImage:board.dataUrl},algo))}),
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

test("AC-04: PatternCorrector supports mergeColorGroups/keepSeparate/replaceColors(291)/repairCells guards, and PatternReviewer makes one read-only call", async () => {
  // 1) Unit test sanitizeClusterDecisions with PatternCorrector dialect + MARD-291 codes
  const parsed = sanitizeClusterDecisions(
    JSON.stringify({
      mergeColorGroups: [
        { groupIds: [1, 2, 3], mardCode: "C22", reason: "盘沿跨光影统一" },
      ],
      keepSeparate: [[4, 5]],
      replaceColors: [
        { groupId: 4, mardCode: "R17" },
        { groupId: 5, mardCode: "R22" },
        { groupId: 6, mardCode: "ZZ99" }, // fake code stripped
      ],
      repairCells: [
        { col: 4, row: 5, mardCode: "R13" },
        { col: 999, row: 1, mardCode: "H7" }, // OOB stripped
      ],
      uncertainCells: [{ col: 6, row: 6, reason: "反光边缘" }],
    }),
    { maxClusterId: 48, cols: 16, rows: 16 },
  );
  assert.deepEqual(parsed.merges, [
    { clusterIds: [1, 2, 3], mardCode: "C22", reason: "盘沿跨光影统一" },
  ]);
  assert.deepEqual(parsed.keepSeparate, [[4, 5]]);
  assert.deepEqual(parsed.assignments, [
    { clusterId: 4, mardCode: "R17" },
    { clusterId: 5, mardCode: "R22" },
  ]);
  assert.deepEqual(parsed.repairCells, [{ col: 4, row: 5, mardCode: "R13" }]);
  assert.equal(parsed.uncertainCells.length, 1);

  // 2) Full 3-module pipeline test: ImageAnalyzer -> PatternCorrector -> PatternReviewer (one review + manual lock immutability)
  const photo = makeBoardPngDataUrl();
  const algo = await loadPipelineAlgorithm();
  const paletteCodes = algo.paletteCodes;
  const h7 = paletteCodes.indexOf("H7");
  const r17 = paletteCodes.indexOf("R17");
  assert.ok(r17 >= 221, "pipeline algorithm bundle must include MARD-291 R17");

  let reviewerCalls = 0;
  let microCalls = 0;
  const provider = {
    visionOnly: true,
    capabilities: () => ({ imageGenerate: false }),
    async analyze({ prompt }) {
      if (prompt.includes("场景诊断专家")) {
        return JSON.stringify({
          subjectSummary: "青瓷盘东坡肉",
          backgroundType: "pegboard",
          watermarkBoxes: [{ rowStart: 6, rowEnd: 8, colStart: 3, colEnd: 7 }],
          estimatedCols: 10,
          estimatedRows: 10,
        });
      }
      if (prompt.includes("PatternCorrector") || prompt.includes("同屏比色定号")) {
        return JSON.stringify({
          mergeColorGroups: [{ groupIds: [1, 2], mardCode: "C22", reason: "盘沿合簇" }],
          keepSeparate: [[1, 3]],
          replaceColors: [{ groupId: 1, mardCode: "C22" }],
          // Attempt to repair cell (5,7) inside watermark AND cell (10,10) outside watermark
          repairCells: [
            { col: 5, row: 7, mardCode: "C1" },
            { col: 10, row: 10, mardCode: "R17" },
          ],
          focusWindows: [],
        });
      }
      if (prompt.includes("拼豆成稿复核")) {
        reviewerCalls++;
        // The second response must never be requested, even with unresolved issues.
        return JSON.stringify({
          issues:
            reviewerCalls === 1
              ? [
                  { col: 4, row: 7, kind: "occluded" },
                  { col: 1, row: 1, kind: "color" }, // locked cell 0 must be filtered out!
                ]
              : [{ col: 5, row: 7, kind: "occluded" }],
        });
      }
      microCalls++;
      return JSON.stringify({
        patches: [
          { col: 4, row: 7, mardCode: "R17" },
          { col: 1, row: 1, mardCode: "F5" }, // attempts to overwrite manual empty cell 0!
          { col: 2, row: 1, mardCode: "F5" }, // attempts to overwrite manual anchor cell 1!
        ],
      });
    },
  };

  const baseGrid = Array(100).fill(paletteCodes.indexOf("C1"));
  const result = await runStudioPipeline({
    body: measured({
      cols: 10,
      rows: 10,
      baseGrid,
      allowedPaletteIds: algo.allPaletteIds,
      reviewFinal: true,
      maxReviewRounds: 2,
      manualEmptyCells: [0],
      manualAnchors: [{ cellIndex: 1, paletteId: h7 }],
    },algo),
    warpedImg: { bytes: photo.png, mime: "image/png" },
    apiKey: "mock",
    provider,
    resolvedVisionModel: "qwen3.7-plus",
    signal: new AbortController().signal,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reviewRoundsUsed, 1, "client cannot authorize another review or mutation");
  assert.equal(reviewerCalls, 1);
  assert.ok(microCalls >= 1);
  // Manual empty seed [0] and manual anchor [1] are 100% immutable!
  assert.equal(result.grid[0], -1);
  assert.equal(result.grid[1], h7);
  // Outside-watermark cell (10,10 -> index 99) was blocked by repairableMask!
  assert.notEqual(result.grid[99], r17);
  assert.deepEqual(result.reviewIssues, [{ cellIndex: 6 * 10 + 3, kind: "occluded" }]);
  assert.ok(microCalls <= 2);
  const { buildMicroTilePrompt } = await import("../server/pipeline.mjs");
  const prompt = buildMicroTilePrompt({
    window: { colStart: 1, rowStart: 1, cols: 10, rows: 10 },
    allowedPalette: paletteCodes.map((code) => ({ code, hex: "#112233" })),
  });
  for (const code of paletteCodes) assert.ok(prompt.includes(code + "(#112233)"));

  // Verify parsePhotoReview unit rules directly
  const parsedIssues = parsePhotoReview(
    '{"issues":[{"col":1,"row":1,"kind":"color"},{"col":2,"row":2,"kind":"missing"}]}',
    10,
    10,
    new Set([0]),
  );
  assert.deepEqual(parsedIssues, [{ cellIndex: 11, kind: "missing" }]);
  assert.ok(sanitizeVisionPatch('{"patches":[{"col":1,"row":1,"mardCode":"R17"}]}', { cols: 8, rows: 8 }).patches.length === 1);
});

test("P1-1 & P2-1 regression: single-member residual merge cannot swallow keepSeparate/ΔE00-guarded B10, Volcengine sends thinking:disabled, and <think>[16, 47]</think> + fenced JSON parses cleanly", async () => {
  const algo = await loadPipelineAlgorithm();
  const { paletteCodes, paletteHex, paletteRgb, paletteOklab, applyClusterDecisions } = algo;
  const b10 = paletteCodes.indexOf("B10");
  const c22 = paletteCodes.indexOf("C22");

  // [P1-1]: [B10, B10, C22, C22] with keepSeparate: [[1, 2]] and merges: [{ clusterIds: [1, 2], mardCode: "C22" }]
  const wbMock = {
    cols: 2,
    rows: 2,
    step3Grid: [b10, b10, c22, c22],
    effectiveEmptySeeds: [],
    clusters: [
      {
        clusterId: 1,
        cellCount: 2,
        touchBorder: false,
        inIgnoreOrWatermark: 0,
        isHighContrastAccent: false,
        zone: "top",
        sampleRgb: paletteRgb[b10],
        sampleHex: paletteHex[b10],
        calibratedRgb: paletteRgb[b10],
        calibratedHex: paletteHex[b10],
        calibratedLab: paletteOklab[b10],
        initialPaletteId: b10,
        initialCode: "B10",
        topCandidates: [{ paletteId: b10, code: "B10", hex: paletteHex[b10], rgb: paletteRgb[b10], dist: 0 }],
        cellIndices: [0, 1],
      },
      {
        clusterId: 2,
        cellCount: 2,
        touchBorder: true,
        inIgnoreOrWatermark: 0,
        isHighContrastAccent: false,
        zone: "bottom",
        sampleRgb: paletteRgb[c22],
        sampleHex: paletteHex[c22],
        calibratedRgb: paletteRgb[c22],
        calibratedHex: paletteHex[c22],
        calibratedLab: paletteOklab[c22],
        initialPaletteId: c22,
        initialCode: "C22",
        topCandidates: [{ paletteId: c22, code: "C22", hex: paletteHex[c22], rgb: paletteRgb[c22], dist: 0 }],
        cellIndices: [2, 3],
      },
    ],
  };

  const outKeepSep = applyClusterDecisions(wbMock, {
    keepSeparate: [[1, 2]],
    merges: [{ clusterIds: [1, 2], mardCode: "C22" }],
  });
  assert.equal(outKeepSep.mergedGroupCount, 0);
  assert.deepEqual(
    outKeepSep.grid.map((id) => paletteCodes[id]),
    ["B10", "B10", "C22", "C22"],
    "B10 must 100% stay B10 when merge is blocked down to <2 members by keepSeparate!",
  );

  const assigned = applyClusterDecisions(wbMock, {
    keepSeparate: [[1, 2]],
    assignments: [{clusterId:1,mardCode:"C22"}],
  });
  assert.deepEqual(assigned.grid, wbMock.step3Grid);

  const repaired=applyClusterDecisions(wbMock,{
    keepSeparate:[[1,2]],repairCells:[{col:1,row:1,mardCode:"C22"}]
  },{repairableMask:new Uint8Array([1,0,0,0])});
  assert.deepEqual(repaired.grid,wbMock.step3Grid);
  // [P2-1] Part A: <think>[16, 47] {row: 48} 分析中</think> + ```json ... ``` fenced block parsing
  const thinkObjRaw = [
    "<think>[16, 47] 水印坐标范围 {row: 48, badJson} 正在分析色簇</think>",
    "下面是结果：",
    "```json",
    '{"merges":[{"clusterIds":[1,2],"mardCode":"C22"}],"assignments":[]}',
    "```",
  ].join("\n");
  const objParsed = parseFirstValidJsonObject(thinkObjRaw);
  assert.equal(objParsed.found, true);
  assert.equal(objParsed.value.merges[0].mardCode, "C22");

  const thinkPatchRaw = [
    "<think>[16, 47] 先看遮挡区域 [1, 2, 3]</think>",
    "```json",
    '[{"col":3,"row":4,"mardCode":"R17"}]',
    "```",
  ].join("\n");
  const patchParsed = parseFirstValidPatchPayload(thinkPatchRaw);
  assert.equal(patchParsed.found, true);
  const cleanPatch = sanitizeVisionPatch(thinkPatchRaw, { cols: 8, rows: 8 });
  assert.deepEqual(cleanPatch.patches, [{ col: 3, row: 4, mardCode: "R17" }]);

  // [P2-1] Part B: Volcengine Seed 1.6 / ep-* sends thinking: { type: "disabled" } first, and retries cleanly on 400
  const volcBodies = [];
  const registry = createProviderRegistry();
  const volc = registry.get("Volcengine");
  const mockReq = async (_url, init) => {
    const b = JSON.parse(init.body);
    volcBodies.push(b);
    if (volcBodies.length === 1) {
      return new Response('{"error":"unsupported parameter"}', { status: 400 });
    }
    return Response.json({
      choices: [{ message: { content: thinkObjRaw } }],
    });
  };
  const volcContent = await volc.analyze({
    apiKey: "fake-ark-key",
    model: "doubao-seed-1-6-vision-250815",
    prompt: "test",
    image: { bytes: Buffer.from([137, 80, 78, 71]), mime: "image/png" },
    request: mockReq,
  });
  assert.deepEqual(volcBodies[0].thinking, { type: "disabled" });
  assert.equal(volcBodies[1].thinking, undefined);
  assert.equal(
    sanitizeClusterDecisions(volcContent, { maxClusterId: 8, cols: 8, rows: 8 }).merges[0].mardCode,
    "C22",
  );
});

test("measured review rejects duplicate group membership before billing and cannot mutate or retry", async () => {
  const algo = await loadPipelineAlgorithm();
  const id = algo.paletteCodes.indexOf("R17");
  const baseGrid = Array(100).fill(id);
  const photo = makeBoardPngDataUrl();
  const group = {cells:baseGrid.map((_,i)=>i),raw:algo.paletteRgb[id],corrected:algo.paletteRgb[id]};
  const scanEvidence = {version:1,cols:10,rows:10,pending:[2],groups:[group]};
  let calls = 0;
  const run = (evidence,overrides={},stale=false) => runStudioPipeline({
    body:{...signed({baseGrid,cols:10,rows:10,scanEvidence:evidence,manualEmptyCells:[],repairScope:"full_redraw",allowedPaletteIds:[id],
      reviewOnly:true,reviewFinal:true,maxReviewRounds:9,manualAnchors:[{cellIndex:1,paletteId:id}],...overrides}),...(stale?{draftRevision:"obsolete"}:{})},
    warpedImg:{bytes:photo.png,mime:"image/png"},
    apiKey:"mock",resolvedVisionModel:"mock",signal:new AbortController().signal,
    provider:{analyze:async ({singleAttempt,prompt})=>{
      calls++;
      assert.equal(singleAttempt,true);
      assert.match(prompt,/拼豆成稿复核/);
      return JSON.stringify({issues:[{row:1,col:2,kind:"color"},{row:1,col:3,kind:"color"}],
        patches:[{row:1,col:3,mardCode:"EMPTY"}]});
    }},
  });
  await assert.rejects(run({...scanEvidence,groups:[group,group]}),/实采色组/);
  await assert.rejects(run(undefined));
  await assert.rejects(run(scanEvidence,{},true));
  for(const invalid of [{reviewOnly:"false"},{manualEmptyCells:[1]},{manualAnchors:[{cellIndex:1,paletteId:"1"}]},{allowedPaletteIds:[id,-1]},{repairScope:undefined}]){
    await assert.rejects(run(scanEvidence,invalid));
  }
  await assert.rejects(run({...scanEvidence,version:0}));
  assert.equal(calls,0);
  const out = await run(scanEvidence);
  assert.equal(calls,1);
  assert.equal(out.reviewRoundsUsed,1);
  assert.deepEqual(out.grid,baseGrid);
  assert.deepEqual(out.reviewIssues.map(i=>i.cellIndex),[2]);
});

test("mixed errors and overlong lists cannot be partial decisions",()=>{
  const ok={merges:[],assignments:[{clusterId:1,mardCode:"H1"}]};
  assert.throws(()=>sanitizeClusterDecisions({...ok,errors:["timeout"]}));
  assert.throws(()=>sanitizeVisionPatch({patches:[{col:2,row:2,mardCode:"F5"}],errors:["timeout"]},{rejectConflicts:true}));
  assert.throws(()=>sanitizeVisionPatch({patches:Array(97).fill({col:2,row:2,mardCode:"F5"})},{patchLimit:96,rejectConflicts:true}));
  assert.throws(()=>sanitizeClusterDecisions({...ok,repairCells:Array(257).fill({col:1,row:1,mardCode:"H1"})}));
  assert.throws(()=>parsePhotoReview({issues:[{col:1,row:1,kind:"color"}],error:"timeout"},8,8,new Set()));
});

test("complete measured workbench and read-only requests support 128,129,162,256 groups and reject 257",async()=>{
  const photo = makeBoardPngDataUrl();
  const id = algo.paletteCodes.indexOf("G1");
  const near = algo.paletteCodes.indexOf("G18");
  const rgb = algo.paletteRgb[id];
  for (const count of [128, 129, 162, 256]) {
    const groups = Array.from({length:count}, (_,i)=>({
      cells:[i],raw:rgb,corrected:rgb,
      cellRgb:[i===1 ? [0,0,0] : rgb],
      ...(i===0 ? {} : {trusted:true}),
    }));
    for (const reviewOnly of [false,true]) {
      let calls=0;
      const body=signed({
        cols:18,rows:16,baseGrid:Array.from({length:288},(_,i)=>i<count?id:-1),
        scanEvidence:{version:1,cols:18,rows:16,pending:[],groups},allowedPaletteIds:[id,near],
        repairScope:"full_redraw",reviewOnly,reviewFinal:reviewOnly,manualEmptyCells:[],manualAnchors:[]
      });
      const result=await runStudioPipeline({
        body,warpedImg:{bytes:photo.png,mime:"image/png"},
        provider:{analyze:async({prompt})=>{
          calls++;
          if(reviewOnly)return JSON.stringify({issues:[]});
          if(prompt.includes("场景诊断专家"))return JSON.stringify({backgroundType:"pegboard",confidence:.9});
          return JSON.stringify({merges:[],assignments:[1,2,count].map(clusterId=>({clusterId,mardCode:"G18"}))});
        }},
        signal:new AbortController().signal,resolvedVisionModel:"mock"
      });
      assert.equal(calls,reviewOnly?1:2);
      const expected=body.baseGrid.slice();
      if(!reviewOnly) expected[count-1]=near;
      assert.deepEqual(result.grid,expected);
      assert.equal(result.degraded,false);
   }
 }
  // 257 groups exceeds MAX_SCAN_GROUPS (256) -> rejected cleanly
  const overGroups = Array.from({length:257}, (_,i)=>({
    cells:[i],raw:rgb,corrected:rgb,trusted:true,
  }));
  const overBody = signed({
    cols:18,rows:16,baseGrid:Array.from({length:288},(_,i)=>i<257?id:-1),
    scanEvidence:{version:1,cols:18,rows:16,pending:[],groups:overGroups},allowedPaletteIds:[id,near],
    repairScope:"full_redraw",reviewOnly:true,reviewFinal:true,manualEmptyCells:[],manualAnchors:[]
  });
  await assert.rejects(() => runStudioPipeline({
    body:overBody,warpedImg:{bytes:photo.png,mime:"image/png"},
    provider:{analyze:async()=>JSON.stringify({issues:[]})},
    signal:new AbortController().signal,resolvedVisionModel:"mock"
  }));
});
