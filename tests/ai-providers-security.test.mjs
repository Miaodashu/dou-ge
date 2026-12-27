import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { buildSync } from "esbuild";
import { aiService, buildVisionPrompt, buildPatchPrompt } from "../server/ai.mjs";
import { deriveProxyEnv, matchesNoProxy } from "../server/proxy.mjs";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { EventEmitter, getEventListeners } from "node:events";
import {
  composeDualImageFallback,
  createProviderRegistry,
  sanitizeVisionAnalysis,
  sanitizeVisionPatch,
} from "../server/providers.mjs";
import {
  SlidingRateGuard,
  assertSafeHttpsUrl,
  inspectImageBytes,
  isBlockedIp,
  publicHttpsRequest,
  redactSecrets,
  safeFetchImageBytes,
  readLimitedJson,
  verifyHostPublicDns,
} from "../server/security.mjs";

function makeRealPng(w = 16, h = 16) {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#3479ab";
  ctx.fillRect(0, 0, w, h);
  return c.toBuffer("image/png");
}

function makeRealJpeg(w = 16, h = 16) {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fa9e48";
  ctx.fillRect(0, 0, w, h);
  return c.toBuffer("image/jpeg");
}

test("SSRF IP, hostname, DNS rebinding, and allowlist guards block internal targets", async () => {
  for (const blocked of [
    "127.0.0.1",
    "10.0.0.8",
    "172.16.5.4",
    "172.31.255.1",
    "192.168.1.1",
    "169.254.169.254", // AWS / GCP cloud metadata
    "100.100.100.200", // Alibaba Cloud ECS metadata (100.64.0.0/10)
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00::1234",
    "0:0:0:0:0:ffff:7f00:1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
  ]) {
    assert.equal(
      isBlockedIp(blocked),
      true,
      `Expected ${blocked} to be blocked`,
    );
  }
  assert.equal(isBlockedIp("8.8.8.8"), false);
  assert.equal(isBlockedIp("2606:4700:4700::1111"), false);

  assert.throws(() => assertSafeHttpsUrl("http://api.openai.com/v1"));
  assert.throws(() =>
    assertSafeHttpsUrl("https://user:pass@api.openai.com/v1"),
  );
  assert.throws(() =>
    assertSafeHttpsUrl("https://169.254.169.254/latest/meta-data"),
  );
  assert.throws(() => assertSafeHttpsUrl("https://redis.internal/v1"));
  assert.throws(() =>
    assertSafeHttpsUrl("https://attacker.example.com/img.png", {
      allowedHostSuffixes: ["aliyuncs.com"],
    }),
  );
  assert.doesNotThrow(() =>
    assertSafeHttpsUrl(
      "https://dashscope-result.oss-cn-beijing.aliyuncs.com/a.png",
      {
        allowedHostSuffixes: ["aliyuncs.com"],
      },
    ),
  );

  // DNS rebinding returning cloud metadata IP must be blocked
  await assert.rejects(
    verifyHostPublicDns("rebind.example.com", async () => [
      { address: "169.254.169.254", family: 4 },
    ]),
    /内网或保留地址/,
  );

  // Oversized stream must be aborted before buffering into memory
  await assert.rejects(
    safeFetchImageBytes("https://cdn.aliyuncs.com/huge.png", {
      allowedHostSuffixes: ["aliyuncs.com"],
      maxBytes: 64,
      checkDns: false,
      request: async () => new Response(Buffer.alloc(256, 1)),
    }),
    /超出安全上限/,
  );
});

test("inspectImageBytes accepts valid PNG/JPEG/WebP and blocks SVG smuggling & pixel bombs", () => {
  const pngCheck = inspectImageBytes(makeRealPng(24, 32));
  assert.deepEqual(pngCheck, {
    ok: true,
    mime: "image/png",
    width: 24,
    height: 32,
  });

  const jpgCheck = inspectImageBytes(makeRealJpeg(20, 18));
  assert.deepEqual(jpgCheck, {
    ok: true,
    mime: "image/jpeg",
    width: 20,
    height: 18,
  });

  // Valid minimal VP8X WebP header (64x48)
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "ascii");
  webp.writeUInt32LE(22, 4);
  webp.write("WEBP", 8, "ascii");
  webp.write("VP8X", 12, "ascii");
  webp.writeUInt32LE(10, 16);
  webp[24] = 63; // width - 1 = 63 -> 64
  webp[27] = 47; // height - 1 = 47 -> 48
  assert.deepEqual(inspectImageBytes(webp), {
    ok: true,
    mime: "image/webp",
    width: 64,
    height: 48,
  });

  // Block SVG XSS smuggling
  assert.equal(
    inspectImageBytes(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      ),
    ).ok,
    false,
  );

  // Block 10000x10000 PNG IHDR decompression pixel bomb
  const bomb = Buffer.from(makeRealPng(8, 8));
  bomb.writeUInt32BE(10000, 16);
  bomb.writeUInt32BE(10000, 20);
  const bombCheck = inspectImageBytes(bomb);
  assert.equal(bombCheck.ok, false);
  assert.match(bombCheck.reason, /超出安全上限/);
});

test("Multi-vendor ImageProviderAdapter routes OpenAI, Gemini, DashScope async, Volcengine, and SiliconFlow securely", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const pngB64 = pngBytes.toString("base64");
  const seen = [];
  let dashPolls = 0;
  let dashReturnUntrustedUrl = false;

  const handler = aiService(
    async (url, init = {}) => {
      seen.push({ url, init });
      // OpenAI probe & generate
      if (url.startsWith("https://api.openai.com/v1/")) {
        if (init.method === "GET") return Response.json({ id: "ok" });
        const body =
          init.body instanceof FormData ? null : JSON.parse(init.body);
        return Response.json({ data: [{ b64_json: pngB64 }], echoed: body });
      }
      // Google Gemini probe & generate
      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/")) {
        assert.ok(
          !url.includes("key="),
          "Gemini API key must never appear in URL",
        );
        assert.ok(
          init.headers["x-goog-api-key"],
          "Gemini must use x-goog-api-key header",
        );
        if (init.method === "GET") return Response.json({ name: "models/ok" });
        if (url.endsWith(":predict")) {
          return Response.json({
            predictions: [{ bytesBase64Encoded: pngB64 }],
          });
        }
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { inlineData: { mimeType: "image/png", data: pngB64 } },
                ],
              },
            },
          ],
        });
      }
      //Volcengine & SiliconFlow
      if (
        url.startsWith("https://ark.cn-beijing.volces.com/api/v3/") ||
        url.startsWith("https://api.siliconflow.cn/v1/")
      ) {
        if (init.method === "GET") return Response.json({ data: [] });
        return Response.json({ data: [{ b64_json: pngB64 }] });
      }
      // DashScope async submit + task polling + OSS image fetch
      if (url === "https://dashscope.aliyuncs.com/compatible-mode/v1/models") {
        return Response.json({ data: [] });
      }
      if (url.endsWith("/services/aigc/text2image/image-synthesis")) {
        assert.equal(init.headers["X-DashScope-Async"], "enable");
        assert.equal(JSON.parse(init.body).model, "wan2.1-t2i-turbo");
        dashPolls = 0;
        return Response.json({ output: { task_id: "task_abc_123" } });
      }
      if (url.endsWith("/tasks/task_abc_123")) {
        dashPolls++;
        if (dashPolls < 2)
          return Response.json({ output: { task_status: "RUNNING" } });
        return Response.json({
          output: {
            task_status: "SUCCEEDED",
            results: [
              {
                url: dashReturnUntrustedUrl
                  ? "https://evil.example.com/steal.png"
                  : "https://dashscope-result.oss-cn-beijing.aliyuncs.com/out.png",
              },
            ],
          },
        });
      }
      if (
        url === "https://dashscope-result.oss-cn-beijing.aliyuncs.com/out.png"
      ) {
        return new Response(pngBytes, {
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response("not found", { status: 404 });
    },
    {
      customBaseUrl: "http://169.254.169.254/unsafe", // Must be ignored by SSRF guard!
      dashscopeOptions: { pollIntervalMs: 1, maxPolls: 5 },
      maxConcurrentPerSession: 1,
    },
  );

  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const call = async (path, body, token = "") => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, doc: await res.json() };
  };

  // 1. Options exposes preset providers and drops unsafe DOUGE_IMAGE_BASE
  const opts = (await call("options", {})).doc;
  assert.deepEqual(opts.services, [
    "OpenAI",
    "Gemini",
    "DeepSeek",
    "Volcengine",
    "DashScope",
    "SiliconFlow",
  ]);
  assert.equal(opts.providers.length, 6);

  // 2. OpenAI gpt-image-1 sends background:transparent & omits response_format; dall-e-3 includes response_format
  const oa = (
    await call("test", {
      service: "OpenAI",
      model: "gpt-image-1",
      key: "sk-secret123456",
    })
  ).doc;
  assert.equal(oa.capabilities.transparentBg, true);
  await call(
    "generate",
    { prompt: "橘猫", transparent: true, confirm: true },
    oa.token,
  );
  const oaGenPayload = JSON.parse(seen.at(-1).init.body);
  assert.equal(oaGenPayload.background, "transparent");
  assert.equal(oaGenPayload.response_format, undefined);

  const de3 = (
    await call("test", {
      service: "OpenAI",
      model: "dall-e-3",
      key: "sk-secret123456",
    })
  ).doc;
  assert.equal(de3.capabilities.referenceImage, false);
  await call("generate", { prompt: "灯塔", confirm: true }, de3.token);
  assert.equal(JSON.parse(seen.at(-1).init.body).response_format, "b64_json");

  // 3. Reject SVG/pixel-bomb reference image before contacting upstream
  const bomb = Buffer.from(pngBytes);
  bomb.writeUInt32BE(9000, 16);
  const badRef = await call(
    "generate",
    {
      prompt: "改色",
      image: "data:image/png;base64," + bomb.toString("base64"),
      confirm: true,
    },
    oa.token,
  );
  assert.equal(badRef.status, 400);
  assert.match(badRef.doc.error, /超出安全上限/);

  // 4. Gemini multimodal with reference image + header-only key
  const gem = (
    await call("test", {
      service: "Gemini",
      model: "gemini-2.5-flash-image",
      key: "AIzaSyFakeSecretKey9999",
    })
  ).doc;
  assert.equal(gem.capabilities.referenceImage, true);
  const gemOut = await call(
    "generate",
    {
      prompt: "保留蓝围巾",
      image: "data:image/png;base64," + pngB64,
      confirm: true,
    },
    gem.token,
  );
  assert.equal(gemOut.status, 200);
  assert.ok(gemOut.doc.image.startsWith("data:image/png;base64,"));

  // 5. Volcengine custom ep- endpoint ID
  const volc = (
    await call("test", {
      service: "Volcengine",
      model: "ep-20260101-custom",
      key: "ak-volcsecret888",
    })
  ).doc;
  assert.ok(volc.token);
  assert.equal(
    (await call("generate", { prompt: "兔子", confirm: true }, volc.token))
      .status,
    200,
  );

  // 6. DashScope async submit + polling + SSRF domain allowlist enforcement
  const ds = (
    await call("test", {
      service: "DashScope",
      model: "wan2.1-t2i-turbo",
      key: "sk-dashsecret777",
    })
  ).doc;
  assert.equal(ds.capabilities.mode, "async_poll");
  assert.equal(ds.capabilities.referenceImage, false);
  const dsOk = await call(
    "generate",
    { prompt: "小狗", confirm: true },
    ds.token,
  );
  assert.equal(dsOk.status, 200);
  assert.equal(dashPolls, 2);

  dashReturnUntrustedUrl = true;
  const dsBlocked = await call(
    "generate",
    { prompt: "小狗", confirm: true },
    ds.token,
  );
  assert.equal(dsBlocked.status, 502);
  assert.match(dsBlocked.doc.error, /白名单/);
});

test("redactSecrets and SlidingRateGuard prevent credential leaks and burst abuse", () => {
  const scrubbed = redactSecrets(
    "Upstream failed with Bearer sk-live123456789 and key AIzaSyAbCdEfGhIjKlMnOp and raw my-custom-key",
    ["my-custom-key"],
  );
  assert.ok(!scrubbed.includes("sk-live"));
  assert.ok(!scrubbed.includes("AIzaSy"));
  assert.ok(!scrubbed.includes("my-custom-key"));

  const guard = new SlidingRateGuard({
    windowMs: 1000,
    maxRequests: 2,
    maxConcurrent: 1,
  });
  const a1 = guard.acquire("u1", 100);
  assert.equal(a1.ok, true);
  assert.equal(guard.acquire("u1", 110).ok, false); // concurrent cap = 1
  a1.release();
  const a2 = guard.acquire("u1", 120);
  assert.equal(a2.ok, true);
  a2.release();
  assert.equal(guard.acquire("u1", 130).ok, false); // rate cap = 2 / 1000ms
  assert.equal(guard.acquire("u1", 1200).ok, true); // window rolled over
});

test("sanitizeVisionAnalysis cleans fenced, out-of-range and injected vision payloads", () => {
  const dirty = JSON.stringify({
    subjectBox: [0.1, 0.2, 0.9, 0.8],
    estimatedCols: 999,
    estimatedRows: 3,
    backgroundType: "grid_mat",
    lightingCast: { kind: "warm", aOffset: 9, bOffset: -9 },
    dominantColors: [
      { name: "<b>蟹红</b>", hex: "#FF0000", mardCode: "F5", weight: 2 },
      { hex: "not-a-color" },
      { mardCode: "ZZZ999", hex: "#00ff00" },
      { mardCode: "not-a-code", hex: "#123456" },
    ],
    watermarkRegions: [
      [0.7, 0.8, 1, 1],
      [2, 2, 1, 1],
      [0.5, 0.5, 0.5, 0.6],
    ],
    confidence: 3,
  });
  const out = sanitizeVisionAnalysis("```json\n" + dirty + "\n```");
  assert.deepEqual(out.subjectBox, [0.1, 0.2, 0.9, 0.8]);
  assert.equal(out.estimatedCols, 128);
  assert.equal(out.estimatedRows, 4);
  assert.equal(out.backgroundType, "grid_mat");
  assert.equal(out.lightingCast.aOffset, 0.12);
  assert.equal(out.lightingCast.bOffset, -0.12);
  assert.equal(out.dominantColors.length, 3);
  assert.ok(!out.dominantColors[0].name.includes("<"));
  assert.equal(out.dominantColors[0].mardCode, "F5");
  assert.equal(out.dominantColors[0].weight, 1);
  assert.equal(out.dominantColors[1].mardCode, null);
  assert.equal(out.dominantColors[2].mardCode, null);
  assert.deepEqual(out.watermarkRegions, [[0.7, 0.8, 1, 1]]);
  assert.equal(out.confidence, 1);

  // Completely unparseable text is rejected, while a missing-object payload
  // degrades to a safe empty shape instead of throwing.
  assert.throws(() => sanitizeVisionAnalysis("no json here"));
  assert.deepEqual(sanitizeVisionAnalysis({}), {
    subjectBox: null,
    estimatedCols: null,
    estimatedRows: null,
    estimatedColorCount: null,
    backgroundType: "unknown",
    lightingCast: null,
    dominantColors: [],
    watermarkRegions: [],
    confidence: 0,
  });
});

test("sanitizeVisionAnalysis extracts the first balanced JSON object and ignores trailing chatter", () => {
  const withNoise =
    'Model answer: {"estimatedCols": 12, "note": "brace } here { ok", "estimatedRows": 10, "backgroundType": "plain", "dominantColors": [{"name": "a}b{c", "mardCode": "H7"}]} {"extra": 1} trailing';
  const out = sanitizeVisionAnalysis(withNoise);
  assert.equal(out.estimatedCols, 12);
  assert.equal(out.estimatedRows, 10);
  assert.equal(out.backgroundType, "plain");
  assert.equal(out.dominantColors[0].mardCode, "H7");
  assert.equal(out.dominantColors[0].name, "a}b{c");
});

test("analyze retries once without response_format when an OpenAI-compatible endpoint returns 400", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const dataUrl = "data:image/png;base64," + pngBytes.toString("base64");
  const seen = [];
  const analysisJson = JSON.stringify({
    estimatedCols: 20,
    estimatedRows: 10,
    backgroundType: "plain",
    confidence: 0.8,
  });
  const handler = aiService(async (url, init = {}) => {
    seen.push({ url, init });
    if (init.method === "GET") return Response.json({ id: "ok", data: [] });
    if (url.endsWith("/chat/completions")) {
      const body = JSON.parse(init.body);
      if (body.response_format) {
        return Response.json(
          { error: "response_format is not supported" },
          { status: 400 },
        );
      }
      return Response.json({
        choices: [{ message: { content: analysisJson } }],
      });
    }
    return Response.json({ error: "unexpected" }, { status: 404 });
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const call = async (path, body, token = "") => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, doc: await res.json() };
  };

  const tested = await call("test", {
    service: "OpenAI",
    model: "gpt-image-1",
    key: "sk-retry-secret-123456",
  });
  assert.equal(tested.status, 200, tested.doc.error);
  seen.length = 0;
  const analyzed = await call(
    "analyze",
    { image: dataUrl, scanKind: "ironed_piece", confirm: true },
    tested.doc.token,
  );
  assert.equal(analyzed.status, 200, analyzed.doc.error);
  assert.equal(analyzed.doc.analysis.estimatedCols, 20);
  assert.equal(analyzed.doc.analysis.estimatedRows, 10);
  const chatCalls = seen.filter((s) => s.url.endsWith("/chat/completions"));
  assert.equal(chatCalls.length, 2, "expected one retry without response_format");
  assert.ok(JSON.parse(chatCalls[0].init.body).response_format);
  assert.equal(JSON.parse(chatCalls[1].init.body).response_format, undefined);
});

test("POST /api/studio/analyze routes five vendors' vision models and sanitizes output", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const pngB64 = pngBytes.toString("base64");
  const dataUrl = "data:image/png;base64," + pngB64;
  const seen = [];
  const analysisJson = JSON.stringify({
    subjectBox: [0.05, 0.1, 0.95, 0.9],
    estimatedCols: 37,
    estimatedRows: 31,
    backgroundType: "grid_mat",
    lightingCast: { kind: "warm", aOffset: 0.01, bOffset: 0.045, note: "暖光" },
    dominantColors: [
      { name: "蟹红", hex: "#e10328", mardCode: "F5", weight: 0.8 },
      { name: "白", hex: "#ffffff", mardCode: "H1", weight: 0.2 },
    ],
    watermarkRegions: [[0.72, 0.78, 1, 1]],
    confidence: 0.9,
  });
  let failWithSecret = null;

  const handler = aiService(
    async (url, init = {}) => {
      seen.push({ url, init });
      if (failWithSecret && url.includes("/chat/completions")) {
        throw new Error(`upstream rejected Bearer ${failWithSecret}`);
      }
      if (init.method === "GET") return Response.json({ id: "ok", data: [] });
      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/")) {
        const body = JSON.parse(init.body);
        if (body.generationConfig?.responseMimeType === "application/json") {
          return Response.json({
            candidates: [
              {
                content: {
                  parts: [{ text: "```json\n" + analysisJson + "\n```" }],
                },
              },
            ],
          });
        }
      }
      if (url.endsWith("/chat/completions")) {
        return Response.json({
          choices: [{ message: { content: analysisJson } }],
        });
      }
      return Response.json({ error: "unexpected " + url }, { status: 404 });
    },
    { dashscopeOptions: { pollIntervalMs: 1, maxPolls: 2 } },
  );

  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const call = async (path, body, token = "") => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, doc: await res.json() };
  };

  const vendors = [
    {
      service: "OpenAI",
      model: "gpt-image-1",
      key: "sk-oa-vision-secret-123",
      expectUrl: "https://api.openai.com/v1/chat/completions",
      expectModel: "gpt-4o-mini",
    },
    {
      service: "Gemini",
      model: "gemini-2.5-flash-image",
      key: "AIzaSyVisionSecretKey999",
      expectUrl:
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      expectModel: null,
    },
    {
      service: "Volcengine",
      model: "ep-20260101-custom",
      key: "ak-volc-vision-secret",
      expectUrl: "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
      expectModel: "deepseek-v4-1-flash-261214",
    },
    {
      service: "DashScope",
      model: "qwen-image-3.0",
      key: "sk-dash-vision-secret",
      expectUrl:
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
      expectModel: "qwen3.7-plus",
    },
    {
      service: "SiliconFlow",
      model: "Kwai-Kolors/Kolors",
      key: "sk-sf-vision-secret",
      expectUrl: "https://api.siliconflow.cn/v1/chat/completions",
      expectModel: "Qwen/Qwen2.5-VL-72B-Instruct",
    },
  ];

  for (const v of vendors) {
    const tested = await call("test", {
      service: v.service,
      model: v.model,
      key: v.key,
    });
    assert.equal(tested.status, 200, `${v.service} connect: ${tested.doc.error}`);
    assert.ok(tested.doc.token);

    // Missing billing/egress confirmation is rejected before contacting upstream.
    seen.length = 0;
    const noConfirm = await call(
      "analyze",
      { image: dataUrl, scanKind: "ironed_piece" },
      tested.doc.token,
    );
    assert.equal(noConfirm.status, 400, `${v.service} must require confirm`);
    assert.equal(seen.length, 0, `${v.service} contacted upstream without confirm`);

    // Invalid scan kind is rejected.
    const badKind = await call(
      "analyze",
      { image: dataUrl, scanKind: "not-a-kind", confirm: true },
      tested.doc.token,
    );
    assert.equal(badKind.status, 400);

    seen.length = 0;
    const analyzed = await call(
      "analyze",
      {
        image: dataUrl,
        scanKind: "ironed_piece",
        hintCols: 37,
        hintRows: 31,
        confirm: true,
      },
      tested.doc.token,
    );
    assert.equal(
      analyzed.status,
      200,
      `${v.service} analyze: ${analyzed.doc.error}`,
    );
    const analysis = analyzed.doc.analysis;
    assert.deepEqual(analysis.subjectBox, [0.05, 0.1, 0.95, 0.9]);
    assert.equal(analysis.estimatedCols, 37);
    assert.equal(analysis.estimatedRows, 31);
    assert.equal(analysis.backgroundType, "grid_mat");
    assert.equal(analysis.lightingCast.kind, "warm");
    assert.equal(analysis.dominantColors[0].mardCode, "F5");
    assert.deepEqual(analysis.watermarkRegions, [[0.72, 0.78, 1, 1]]);
    assert.equal(analysis.confidence, 0.9);

    const req = seen.find((s) => s.url === v.expectUrl);
    assert.ok(req, `${v.service} did not hit ${v.expectUrl}`);
    if (v.expectModel) {
      assert.equal(
        JSON.parse(req.init.body).model,
        v.expectModel,
        `${v.service} vision model mismatch`,
      );
    }
    if (v.service === "Gemini") {
      assert.ok(!req.url.includes("key="));
      assert.ok(req.init.headers["x-goog-api-key"]);
    } else {
      assert.equal(req.init.headers.Authorization, "Bearer " + v.key);
    }
  }

  // SVG smuggling and pixel bombs are rejected on the analyze path too.
  const oa = (
    await call("test", {
      service: "OpenAI",
      model: "gpt-image-1",
      key: "sk-oa-vision-secret-123",
    })
  ).doc;
  const svg = await call(
    "analyze",
    {
      image:
        "data:image/png;base64," +
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
        ).toString("base64"),
      scanKind: "ironed_piece",
      confirm: true,
    },
    oa.token,
  );
  assert.equal(svg.status, 400);

  const bomb = Buffer.from(pngBytes);
  bomb.writeUInt32BE(10000, 16);
  bomb.writeUInt32BE(10000, 20);
  const bombRes = await call(
    "analyze",
    {
      image: "data:image/png;base64," + bomb.toString("base64"),
      scanKind: "ironed_piece",
      confirm: true,
    },
    oa.token,
  );
  assert.equal(bombRes.status, 400);
  assert.match(bombRes.doc.error, /超出安全上限/);

  // Cross-site Origin is rejected.
  const evil = await fetch(origin + "/api/studio/analyze", {
    method: "POST",
    headers: {
      Origin: "https://evil.example.com",
      "X-Douge": "studio",
      "Content-Type": "application/json",
      "X-Studio-Session": oa.token,
    },
    body: JSON.stringify({ image: dataUrl, confirm: true }),
  });
  assert.equal(evil.status, 403);

  // Upstream errors must never echo sk-/AIza/ep- secrets back to the page.
  for (const secret of ["sk-leak-secret-987654", "AIzaSyLeakSecret9999"]) {
    const tested = await call("test", {
      service: "OpenAI",
      model: "gpt-image-1",
      key: secret,
    });
    failWithSecret = secret;
    const res = await call(
      "analyze",
      { image: dataUrl, scanKind: "ironed_piece", confirm: true },
      tested.doc.token,
    );
    failWithSecret = null;
    assert.equal(res.status, 502);
    assert.ok(
      !JSON.stringify(res.doc).includes(secret),
      "response must not leak the API key",
    );
  }
});

// The image-to-image transport dialect is vendor-specific and getting it wrong
// produces a 404 that reads like "model not found", so it is worth pinning.
//
// Volcengine (Ark) and SiliconFlow have no /images/edits endpoint at all: they
// accept the reference image inside the JSON body of /images/generations. Only
// OpenAI implements the multipart /images/edits contract.
//
// This test also covers the two new optional fields, because a negative prompt
// that is silently dropped is invisible in the output -- the model just keeps
// adding watermarks and nobody can tell the field was never sent.
test("image-to-image uses each vendor's real transport and forwards negatives", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const pngB64 = pngBytes.toString("base64");
  const refDataUrl = "data:image/png;base64," + pngB64;
  const seen = [];
  const capture = [];

  const handler = aiService(
    async (url, init = {}) => {
      seen.push({ url, init });
      if (init.method === "GET") return Response.json({ data: [] });
      if (url.endsWith("/v1/images/edits")) {
        const form = init.body;
        capture.push({
          kind: "edits-multipart",
          url,
          isForm: form instanceof FormData,
          prompt: form instanceof FormData ? form.get("prompt") : null,
          negative:
            form instanceof FormData ? form.get("negative_prompt") : null,
          strength: form instanceof FormData ? form.get("strength") : null,
        });
        return Response.json({ data: [{ b64_json: pngB64 }] });
      }
      if (url.endsWith("/images/generations")) {
        const body = JSON.parse(init.body);
        capture.push({ kind: "generations-json", url, body });
        return Response.json({ data: [{ b64_json: pngB64 }] });
      }
      return Response.json(
        { error: "unexpected path " + url },
        { status: 404 },
      );
    },
    { dashscopeOptions: { pollIntervalMs: 1, maxPolls: 2 } },
  );

  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const call = async (path, body, token = "") => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, doc: await res.json() };
  };

  // Connect each vendor, then generate with a reference image and negatives.
  const run = async (service, model) => {
    const tested = await call("test", {
      service,
      model,
      key: "sk-test-key-123456",
    });
    assert.equal(tested.status, 200, `${service} connect: ${tested.doc.error}`);
    capture.length = 0;
    const gen = await call(
      "generate",
      {
        prompt: "把这张拼豆照片还原成一张扁平图纸",
        negativePrompt: "文字，水印，透视，美化",
        strength: 0.45,
        image: refDataUrl,
        confirm: true,
      },
      tested.doc.token,
    );
    assert.equal(gen.status, 200, `${service} generate: ${gen.doc.error}`);
    return capture[0];
  };

  // 1. Volcengine: JSON on /images/generations, reference inline, no /images/edits.
  const volc = await run("Volcengine", "doubao-seededit-3-0-i2i-250628");
  assert.equal(volc.kind, "generations-json");
  assert.ok(
    volc.url.includes("/images/generations"),
    "Ark must not be sent to /images/edits",
  );
  assert.ok(
    !seen.some((s) => s.url.includes("/images/edits")),
    "no /images/edits request may be made for Volcengine",
  );
  assert.match(volc.body.image, /^data:image\/png;base64,/);
  assert.equal(volc.body.negative_prompt, "文字，水印，透视，美化");
  assert.equal(volc.body.strength, 0.45);

  // 2. SiliconFlow: same dialect as Ark, even though it looks OpenAI-compatible.
  const sf = await run("SiliconFlow", "Kwai-Kolors/Kolors");
  assert.equal(sf.kind, "generations-json");
  assert.ok(sf.url.includes("/images/generations"));
  assert.match(sf.body.image, /^data:image\/png;base64,/);
  assert.equal(sf.body.negative_prompt, "文字，水印，透视，美化");

  // 3. OpenAI: real multipart /images/edits contract; omits unknown negative_prompt/strength fields and folds negatives into prompt.
  const oai = await run("OpenAI", "gpt-image-1");
  assert.equal(oai.kind, "edits-multipart");
  assert.ok(oai.isForm, "OpenAI reference upload must stay multipart");
  assert.equal(oai.negative, null);
  assert.equal(oai.strength, null);
  assert.match(String(oai.prompt), /Avoid:\s*文字，水印，透视，美化/);

  // 4. Bounds are enforced at the gateway, not left to the vendor to reject.
  const tested = await call("test", {
    service: "OpenAI",
    model: "gpt-image-1",
    key: "sk-test-key-123456",
  });
  const tooLong = await call(
    "generate",
    {
      prompt: "x",
      negativePrompt: "水".repeat(601),
      confirm: true,
    },
    tested.doc.token,
  );
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.doc.error, /600/);

  // NaN cannot cross a JSON boundary -- JSON.stringify turns it into `null`,
  // which the gateway correctly reads as "not set". So the rejection cases are
  // the values that survive serialisation: out-of-band numbers and wrong types.
  for (const strength of [0.1, 0.95, -1, "0.5", true]) {
    const bad = await call(
      "generate",
      { prompt: "x", strength, confirm: true },
      tested.doc.token,
    );
    assert.equal(bad.status, 400, `strength ${strength} must be rejected`);
    assert.match(bad.doc.error, /0\.2|0\.9/);
  }

  // `null` means "the caller did not set it", and must still generate.
  const unset = await call(
    "generate",
    { prompt: "x", strength: null, negativePrompt: null, confirm: true },
    tested.doc.token,
  );
  assert.equal(unset.status, 200);
});

async function startStudio(handler, options = {}) {
  const server = createServer(aiService(handler, options));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const call = async (path, body, token = "") => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, doc: await res.json() };
  };
  return { server, origin, call, ...options };
}

const VISION_ONLY_CAPS = {
  visionAnalyze: true,
  imageGenerate: false,
  referenceImage: false,
  transparentBg: false,
  negativePrompt: false,
  mode: "vision_only",
};

test("options exposes DeepSeek vision-only provider and updated Volcengine/DashScope presets", async (t) => {
  const args = await startStudio(async () => {
    throw new Error("options must not contact upstream");
  });
  t.after(() => args.server.close());

  const opts = (await args.call("options", {})).doc;
  assert.deepEqual(opts.services, [
    "OpenAI",
    "Gemini",
    "DeepSeek",
    "Volcengine",
    "DashScope",
    "SiliconFlow",
  ]);
  const byId = Object.fromEntries(opts.providers.map((p) => [p.id, p]));
  assert.equal(byId.DeepSeek.visionOnly, true);
  assert.equal(byId.DeepSeek.defaultModel, "");
  assert.equal(byId.DeepSeek.defaultVisionModel, "deepseek-flash");
  assert.deepEqual(byId.DeepSeek.models, []);
  assert.ok(
    byId.DeepSeek.visionModels.some((m) => m.id === "deepseek-flash"),
  );
  assert.ok(
    byId.DeepSeek.visionModels.some((m) => m.id === "deepseek-v4-flash"),
  );

  assert.equal(
    byId.Volcengine.defaultVisionModel,
    "deepseek-v4-1-flash-261214",
  );
  assert.equal(
    byId.Volcengine.visionModels[0].id,
    "deepseek-v4-1-flash-261214",
  );
  assert.ok(
    byId.Volcengine.visionModels.some(
      (m) => m.id === "doubao-seed-1-6-vision-250815",
    ),
  );
  assert.ok(
    byId.Volcengine.visionModels.some(
      (m) => m.id === "doubao-1-5-vision-pro-32k-250115",
    ),
  );
  assert.equal(
    byId.Volcengine.defaultModel,
    "doubao-seededit-3-0-i2i-250628",
  );

  const dash = byId.DashScope;
  assert.equal(dash.label, "阿里百炼（千问图像 / 万相 / Qwen）");
  assert.equal(dash.defaultModel, "qwen-image-3.0");
  assert.equal(dash.defaultVisionModel, "qwen3.7-plus");
  assert.deepEqual(
    dash.visionModels.map((m) => m.id),
    ["qwen3.7-plus", "qwen4-max", "qwen3.8-flash", "qwen3-vl-plus"],
  );
  assert.ok(!dash.visionModels.some((m) => m.id === "deepseek-v4.1-flash"));
  assert.deepEqual(
    dash.models.map((m) => [m.id, m.referenceImage, m.transparentBg]),
    [
      ["qwen-image-3.0", true, false],
      ["qwen-image-3.0-pro", true, false],
      ["qwen-image-2.1-turbo", true, false],
      ["wan2.7-image", true, false],
      ["wan2.7-image-pro", true, false],
      ["z-image-turbo", false, false],
    ],
  );
  assert.ok(!dash.models.some((m) => m.id.startsWith("wanx2.1-t2i")));
});

test("DeepSeek official pure-vision connect/analyze disables thinking and blocks generate with zero upstream image calls", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const dataUrl = "data:image/png;base64," + pngBytes.toString("base64");
  const analysisJson = JSON.stringify({
    estimatedCols: 18,
    estimatedRows: 12,
    backgroundType: "plain",
    confidence: 0.75,
  });
  const seen = [];
  const args = await startStudio(async (url, init = {}) => {
    seen.push({ url, init });
    if (url === "https://api.deepseek.com/v1/models") {
      return Response.json({ data: [{ id: "deepseek-flash" }] });
    }
    if (url === "https://api.deepseek.com/v1/chat/completions") {
      return Response.json({
        choices: [{ message: { content: analysisJson } }],
      });
    }
    return Response.json({ error: "unexpected " + url }, { status: 404 });
  });
  t.after(() => args.server.close());

  const tested = await args.call("test", {
    service: "DeepSeek",
    model: "",
    visionModel: "deepseek-flash",
    key: "sk-deepseek-secret-123456",
  });
  assert.equal(tested.status, 200, tested.doc.error);
  assert.ok(tested.doc.token);
  assert.equal(tested.doc.visionModel, "deepseek-flash");
  assert.deepEqual(tested.doc.capabilities, VISION_ONLY_CAPS);

  const alias = await args.call("test", {
    service: "DeepSeek",
    model: "deepseek-flash",
    key: "sk-deepseek-secret-123456",
  });
  assert.equal(alias.status, 200, alias.doc.error);
  assert.equal(alias.doc.visionModel, "deepseek-flash");
  assert.deepEqual(alias.doc.capabilities, VISION_ONLY_CAPS);

  seen.length = 0;
  const analyzed = await args.call(
    "analyze",
    { image: dataUrl, scanKind: "ironed_piece", confirm: true },
    tested.doc.token,
  );
  assert.equal(analyzed.status, 200, analyzed.doc.error);
  assert.equal(analyzed.doc.analysis.estimatedCols, 18);
  const chatReq = seen.find((s) => s.url.endsWith("/chat/completions"));
  assert.ok(chatReq, "DeepSeek analyze must hit /chat/completions");
  const chatBody = JSON.parse(chatReq.init.body);
  assert.equal(chatBody.model, "deepseek-flash");
  assert.deepEqual(chatBody.thinking, { type: "disabled" });
  assert.deepEqual(chatBody.response_format, { type: "json_object" });
  assert.equal(chatBody.max_tokens, 4096);
  assert.equal(chatBody.messages[0].content[1].image_url.detail, "high");

  seen.length = 0;
  const gen = await args.call(
    "generate",
    { prompt: "重绘", confirm: true },
    tested.doc.token,
  );
  assert.equal(gen.status, 400);
  assert.match(gen.doc.error, /视觉/);
  assert.equal(
    seen.some((s) => s.url.includes("/images/")),
    false,
    "pure-vision generate must not contact upstream",
  );
  assert.equal(seen.length, 0);
});

test("DeepSeek analyze retries once without thinking and response_format on HTTP 400", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const dataUrl = "data:image/png;base64," + pngBytes.toString("base64");
  const analysisJson = JSON.stringify({
    estimatedCols: 9,
    estimatedRows: 9,
    backgroundType: "pegboard",
    confidence: 0.6,
  });
  const chatBodies = [];
  const args = await startStudio(async (url, init = {}) => {
    if (init.method === "GET") return Response.json({ data: [] });
    if (url.endsWith("/chat/completions")) {
      const body = JSON.parse(init.body);
      chatBodies.push(body);
      if (body.thinking || body.response_format) {
        return Response.json(
          { error: "unsupported field" },
          { status: 400 },
        );
      }
      return Response.json({
        choices: [{ message: { content: analysisJson } }],
      });
    }
    return Response.json({ error: "unexpected" }, { status: 404 });
  });
  t.after(() => args.server.close());

  const tested = await args.call("test", {
    service: "DeepSeek",
    model: "",
    visionModel: "deepseek-flash",
    key: "sk-deepseek-retry-123456",
  });
  const analyzed = await args.call(
    "analyze",
    { image: dataUrl, confirm: true },
    tested.doc.token,
  );
  assert.equal(analyzed.status, 200, analyzed.doc.error);
  assert.equal(chatBodies.length, 2);
  assert.deepEqual(chatBodies[0].thinking, { type: "disabled" });
  assert.deepEqual(chatBodies[0].response_format, { type: "json_object" });
  assert.equal(chatBodies[1].thinking, undefined);
  assert.equal(chatBodies[1].response_format, undefined);
  assert.equal(chatBodies[1].model, "deepseek-flash");
});

test("Volcengine supports pure-vision deepseek preset, dual endpoints, and model-less probe fallback", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const pngB64 = pngBytes.toString("base64");
  const dataUrl = "data:image/png;base64," + pngB64;
  const analysisJson = JSON.stringify({
    estimatedCols: 8,
    estimatedRows: 8,
    backgroundType: "pegboard",
    confidence: 0.9,
  });
  const seen = [];
  const args = await startStudio(async (url, init = {}) => {
    seen.push({ url, init });
    if (url.startsWith("https://ark.cn-beijing.volces.com/api/v3/")) {
      if (init.method === "GET") return Response.json({ data: [] });
      if (url.endsWith("/chat/completions")) {
        return Response.json({
          choices: [{ message: { content: analysisJson } }],
        });
      }
      if (url.endsWith("/images/generations")) {
        return Response.json({ data: [{ b64_json: pngB64 }] });
      }
    }
    if (init.method === "GET") return Response.json({ id: "ok" });
    return Response.json({ error: "unexpected " + url }, { status: 404 });
  });
  t.after(() => args.server.close());

  // 1. Volcengine pure-vision mode uses the default deepseek vision preset.
  const pure = await args.call("test", {
    service: "Volcengine",
    model: "",
    key: "ark-secret-123456",
  });
  assert.equal(pure.status, 200, pure.doc.error);
  assert.equal(pure.doc.visionModel, "deepseek-v4-1-flash-261214");
  assert.equal(pure.doc.capabilities.imageGenerate, false);
  assert.deepEqual(pure.doc.capabilities, VISION_ONLY_CAPS);

  seen.length = 0;
  const pureAnalyze = await args.call(
    "analyze",
    { image: dataUrl, confirm: true },
    pure.doc.token,
  );
  assert.equal(pureAnalyze.status, 200, pureAnalyze.doc.error);
  const pureChat = JSON.parse(
    seen.find((s) => s.url.endsWith("/chat/completions")).init.body,
  );
  assert.equal(pureChat.model, "deepseek-v4-1-flash-261214");
  assert.deepEqual(pureChat.thinking, { type: "disabled" });

  seen.length = 0;
  const pureGen = await args.call(
    "generate",
    { prompt: "重绘", confirm: true },
    pure.doc.token,
  );
  assert.equal(pureGen.status, 400);
  assert.equal(
    seen.some((s) => s.url.includes("/images/")),
    false,
  );

  // 2. Dual-model mode: vision endpoint for analyze, edit endpoint for generate.
  const dual = await args.call("test", {
    service: "Volcengine",
    model: "ep-edit-1",
    visionModel: "ep-vision-1",
    key: "ark-secret-123456",
  });
  assert.equal(dual.status, 200, dual.doc.error);
  assert.equal(dual.doc.capabilities.imageGenerate, true);
  seen.length = 0;
  const dualAnalyze = await args.call(
    "analyze",
    { image: dataUrl, confirm: true },
    dual.doc.token,
  );
  assert.equal(dualAnalyze.status, 200, dualAnalyze.doc.error);
  assert.equal(
    JSON.parse(
      seen.find((s) => s.url.endsWith("/chat/completions")).init.body,
    ).model,
    "ep-vision-1",
  );
  const dualGen = await args.call(
    "generate",
    { prompt: "重绘", confirm: true },
    dual.doc.token,
  );
  assert.equal(dualGen.status, 200, dualGen.doc.error);
  const genReq = seen.find((s) => s.url.endsWith("/images/generations"));
  assert.ok(genReq);
  assert.equal(JSON.parse(genReq.init.body).model, "ep-edit-1");

  // 3. OpenAI and Gemini with model:"" fall back to visionModel for probe.
  seen.length = 0;
  const oaEmpty = await args.call("test", {
    service: "OpenAI",
    model: "",
    key: "sk-empty-model-123456",
  });
  assert.equal(oaEmpty.status, 200, oaEmpty.doc.error);
  assert.ok(
    seen.some(
      (s) => s.url === "https://api.openai.com/v1/models/gpt-4o-mini",
    ),
    "OpenAI pure-vision probe must use visionModel",
  );
  assert.equal(oaEmpty.doc.capabilities.imageGenerate, false);

  seen.length = 0;
  const gmEmpty = await args.call("test", {
    service: "Gemini",
    model: "",
    key: "AIzaSyEmptyModelSecret999",
  });
  assert.equal(gmEmpty.status, 200, gmEmpty.doc.error);
  const gmProbe = seen.find(
    (s) =>
      s.url ===
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash",
  );
  assert.ok(gmProbe, "Gemini pure-vision probe must use visionModel");
  assert.ok(gmProbe.init.headers["x-goog-api-key"]);
  assert.equal(gmEmpty.doc.capabilities.imageGenerate, false);
});

test("DashScope selects image capabilities by model, including custom IDs", () => {
  const dash = createProviderRegistry().get("DashScope");
  assert.deepEqual(dash.capabilities("  "), VISION_ONLY_CAPS);
  for (const [model, referenceImage, negativePrompt, mode = "sync"] of [
    ["qwen-image-3.0", true, true],
    ["QWEN-IMAGE-3.0-PRO", true, true],
    ["qwen-image-2.1-turbo", true, false],
    ["wan2.7-image", true, false],
    ["wan2.6-image", true, false],
    ["wanx2.1-imageedit", true, true],
    ["custom-i2i", true, false],
    ["custom-model", true, false],
    ["z-image-turbo", false, false],
    ["wan2.0-t2i", false, false, "async_poll"],
    ["wan2.1-t2i-turbo", false, true, "async_poll"],
    ["wan2.2-t2i-plus", false, true, "async_poll"],
    ["wanx2.1-t2i-plus", false, true, "async_poll"],
  ]) {
    assert.deepEqual(dash.capabilities(model), {
      visionAnalyze: true, imageGenerate: true, transparentBg: false,
      referenceImage, negativePrompt, mode,
    }, model);
  }
});

test("DashScope connects with reference support and sends a synchronous Qwen edit", async (t) => {
  const image = "data:image/png;base64," + makeRealPng().toString("base64");
  const output = makeRealJpeg();
  const key = "sk-dash-edit-123456";
  const url = "https://img.alicdn.com/generated.jpg?signature=example";
  const prompt = "保留轮廓";
  const negativePrompt = "水印";
  const seen = [];
  const args = await startStudio(async (target, init) => {
    if (target.endsWith("/compatible-mode/v1/models")) return Response.json({});
    seen.push({ target, init });
    if (target === url) return new Response(output);
    const content = [{ text: "done" }, { image: "" }, { image: url }];
    return Response.json({ output: { choices: [{ message: { content } }] } });
  });
  t.after(() => args.server.close());
  const tested = await args.call("test", {
    service: "DashScope", model: "qwen-image-3.0", key,
  });
  assert.equal(tested.status, 200, tested.doc.error);
  assert.equal(tested.doc.capabilities.referenceImage, true);
  const generated = await args.call(
    "generate", { image, prompt, negativePrompt, confirm: true }, tested.doc.token,
  );
  assert.equal(generated.status, 200, generated.doc.error);
  assert.equal(generated.doc.image, "data:image/jpeg;base64," + output.toString("base64"));
  assert.equal(seen.length, 2);
  const [post, download] = seen;
  assert.equal(post.target, "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
  assert.equal(post.init.method, "POST");
  assert.deepEqual(post.init.headers, {
    Authorization: "Bearer " + key, "Content-Type": "application/json",
  });
  assert.deepEqual(JSON.parse(post.init.body), {
    model: "qwen-image-3.0",
    input: { messages: [{ role: "user", content: [{ image }, { text: prompt }] }] },
    parameters: { n: 1, watermark: false, prompt_extend: false, negative_prompt: negativePrompt },
  });
  assert.equal(download.target, url);
  assert.equal(download.init.method, "GET");
  assert.equal(download.init.headers.Authorization, undefined);
});

test("DashScope sends model-specific sync parameters and validates fallback image URLs", async () => {
  const dash = createProviderRegistry().get("DashScope");
  const png = makeRealPng();
  const url = "https://result.oss-cn-beijing.aliyuncs.com/out.png";
  const prompt = "拼豆";
  for (const [model, parameters] of [
    ["qwen-image-2.1-turbo", { n: 1, watermark: false, prompt_extend: false }],
    ["wan2.7-image-pro", { n: 1, watermark: false, size: "2K" }],
    ["z-image-turbo", { prompt_extend: false, size: "1024*1024" }],
    ["custom-model", { n: 1, watermark: false }],
  ]) {
    const out = await dash.generate({
      apiKey: "test", model, prompt, negativePrompt: "水印",
      request: async (target, init) => {
        if (target === url) return new Response(png);
        assert.ok(target.endsWith("/services/aigc/multimodal-generation/generation"));
        assert.equal(init.headers["X-DashScope-Async"], undefined);
        assert.deepEqual(JSON.parse(init.body), {
          model, input: { messages: [{ role: "user", content: [{ text: prompt }] }] },
          parameters,
        });
        return Response.json({ output: { results: [{ url }] } });
      },
    });
    assert.equal(out.base64, png.toString("base64"));
  }
  await assert.rejects(dash.generate({
    model: dash.defaultModel, prompt,
    request: async () => Response.json({
      output: { results: [{ url: "https://alicdn.com.example.org/out.png" }] },
    }),
  }), /白名单/);
  for (const model of ["z-image-turbo", "wan2.1-t2i-turbo"]) {
    await assert.rejects(dash.generate({
      model, prompt, reference: { mime: "image/png", bytes: png },
      request: () => assert.fail("must reject the reference before sending"),
    }), { status: 400, message: /仅支持文字生图/ });
  }
});

test("DashScope legacy polling removes abort listeners after waits and cancellation", async () => {
  const dash = createProviderRegistry({
    dashscopeOptions: { pollIntervalMs: 1, maxPolls: 3 },
  }).get("DashScope");
  const options = { apiKey: "test", model: "wan2.1-t2i-turbo", prompt: "拼豆", negativePrompt: "水印" };
  const submitted = () => Response.json({ output: { task_id: "task_demo" } });
  const { signal } = new AbortController();
  let polls = 0;
  await assert.rejects(dash.generate({
    ...options, signal,
    request: async (url, init) => {
      if (init.method === "POST") {
        assert.equal(JSON.parse(init.body).parameters.negative_prompt, "水印");
        return submitted();
      }
      assert.ok(url.endsWith("/tasks/task_demo"));
      assert.equal(getEventListeners(signal, "abort").length, 0);
      polls++;
      return Response.json({ output: { task_status: "RUNNING" } });
    },
  }), { status: 504 });
  assert.equal(polls, 3);

  for (const beforeSleep of [true, false]) {
    const ctrl = new AbortController();
    const pending = createProviderRegistry({
      dashscopeOptions: { pollIntervalMs: 1000, maxPolls: 1 },
    }).get("DashScope").generate({
      ...options, signal: ctrl.signal,
      request: async (_url, init) => {
        assert.equal(init.method, "POST", "no poll after cancellation");
        if (beforeSleep) ctrl.abort();
        return submitted();
      },
    });
    if (!beforeSleep) {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(getEventListeners(ctrl.signal, "abort").length, 1);
      ctrl.abort();
    }
    await assert.rejects(pending, /aborted/);
    assert.equal(getEventListeners(ctrl.signal, "abort").length, 0);
  }
});

test("DashScope retries a 400 once without JSON or thinking options", async () => {
  const dash = createProviderRegistry().get("DashScope");
  for (const model of ["qwen4-max", "deepseek-custom"]) {
    const bodies = [];
    const result = await dash.analyze({
      apiKey: "test", model, prompt: "分析", image: { mime: "image/png", bytes: makeRealPng() },
      request: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        if (bodies.length === 1) return new Response("unsupported", { status: 400 });
        return Response.json({ choices: [{ message: { content: "{}" } }] });
      },
    });
    assert.equal(result, "{}");
    assert.equal(bodies.length, 2);
    const { response_format, enable_thinking, thinking, ...plain } = bodies[0];
    assert.deepEqual(response_format, { type: "json_object" });
    if (model.startsWith("qwen")) {
      assert.equal(enable_thinking, false);
      assert.equal(thinking, undefined);
    } else {
      assert.deepEqual(thinking, { type: "disabled" });
      assert.equal(enable_thinking, undefined);
    }
    assert.deepEqual(bodies[1], plain);
  }
});

test("DashScope disables thinking for Qwen and custom DeepSeek in vision-only mode", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const dataUrl = "data:image/png;base64," + pngBytes.toString("base64");
  const analysisJson = JSON.stringify({
    estimatedCols: 11,
    estimatedRows: 7,
    backgroundType: "grid_mat",
    confidence: 0.8,
  });
  const seen = [];
  const args = await startStudio(async (url, init = {}) => {
    seen.push({ url, init });
    if (url === "https://dashscope.aliyuncs.com/compatible-mode/v1/models") {
      return Response.json({ data: [] });
    }
    if (
      url ===
      "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
    ) {
      return Response.json({
        choices: [{ message: { content: analysisJson } }],
      });
    }
    return Response.json({ error: "unexpected " + url }, { status: 404 });
  });
  t.after(() => args.server.close());

  for (const visionModel of [
    "qwen3.7-plus",
    "deepseek-custom",
  ]) {
    seen.length = 0;
    const tested = await args.call("test", {
      service: "DashScope",
      model: "",
      visionModel,
      key: "sk-dash-vision-123456",
    });
    assert.equal(tested.status, 200, tested.doc.error);
    assert.equal(tested.doc.visionModel, visionModel);
    assert.equal(tested.doc.capabilities.imageGenerate, false);

    seen.length = 0;
    const analyzed = await args.call(
      "analyze",
      { image: dataUrl, confirm: true },
      tested.doc.token,
    );
    assert.equal(analyzed.status, 200, analyzed.doc.error);
    const chatReq = seen.find((s) => s.url.endsWith("/chat/completions"));
    assert.ok(chatReq);
    const chatBody = JSON.parse(chatReq.init.body);
    assert.equal(chatBody.model, visionModel);
    assert.deepEqual(chatBody.response_format, { type: "json_object" });
    if (visionModel.startsWith("qwen")) {
      assert.equal(chatBody.enable_thinking, false);
      assert.equal(chatBody.thinking, undefined);
    } else {
      assert.deepEqual(chatBody.thinking, { type: "disabled" });
      assert.equal(chatBody.enable_thinking, undefined);
    }
    assert.equal(chatBody.max_tokens, 4096);
    assert.equal(chatBody.messages[0].content[1].image_url.detail, "high");

    seen.length = 0;
    const gen = await args.call(
      "generate",
      { prompt: "重绘", confirm: true },
      tested.doc.token,
    );
    assert.equal(gen.status, 400);
    assert.equal(
      seen.some((s) => s.url.includes("/images/") || s.url.includes("/aigc/")),
      false,
    );
  }
});

test("invalid model IDs and unknown services are rejected and DeepSeek/Ark secrets are redacted", async (t) => {
  let failWithSecret = "";
  const args = await startStudio(async (url, init = {}) => {
    if (failWithSecret && url.endsWith("/chat/completions")) {
      throw new Error(`upstream rejected Bearer ${failWithSecret}`);
    }
    if (init.method === "GET")
      return Response.json({ data: [], id: "ok" });
    return Response.json({
      choices: [{ message: { content: '{"estimatedCols":8,"estimatedRows":8}' } }],
    });
  });
  t.after(() => args.server.close());

  for (const [body, label] of [
    [
      {
        service: "OpenAI",
        model: "../bad",
        visionModel: "gpt-4o-mini",
        key: "sk-bad-model-123456",
      },
      "invalid image model",
    ],
    [
      {
        service: "DeepSeek",
        model: "../bad",
        key: "sk-bad-model-123456",
      },
      "invalid DeepSeek vision model",
    ],
    [
      {
        service: "OpenAI",
        model: "",
        visionModel: "../bad",
        key: "sk-bad-model-123456",
      },
      "invalid vision model",
    ],
    [
      {
        service: "NoSuchService",
        model: "",
        key: "sk-unknown-service-123456",
      },
      "unknown service",
    ],
  ]) {
    const res = await args.call("test", body);
    assert.ok(
      [400, 401].includes(res.status),
      `${label} should be rejected, got ${res.status}`,
    );
  }

  for (const [service, key] of [
    ["DeepSeek", "sk-deepseek-leak-987654"],
    ["Volcengine", "123e4567-e89b-12d3-a456-426614174000"],
  ]) {
    const tested = await args.call("test", {
      service,
      model: "",
      ...(service === "DeepSeek" ? { visionModel: "deepseek-flash" } : {}),
      key,
    });
    assert.equal(tested.status, 200, `${service} connect: ${tested.doc.error}`);
    failWithSecret = key;
    const res = await args.call(
      "analyze",
      {
        image: "data:image/png;base64," + makeRealPng(16, 16).toString("base64"),
        confirm: true,
      },
      tested.doc.token,
    );
    failWithSecret = "";
    assert.equal(res.status, 502);
    assert.ok(
      !JSON.stringify(res.doc).includes(key),
      `${service} response must not leak the API key`,
    );
    assert.match(res.doc.error, /REDACTED/);
  }
});

test("macOS proxy discovery merges bypass rules and respects explicit environment settings", () => {
  const mac = { platform: "darwin", execFileSync(cmd, args, opts) {
    assert.equal(cmd, "scutil");
    assert.deepEqual(args, ["--proxy"]);
    assert.equal(opts.timeout, 1500);
    return `<dictionary> {
      HTTPEnable : 1
      HTTPProxy : localhost
      HTTPPort : 7890
      HTTPSEnable : 1
      HTTPSProxy : 127.0.0.1
      HTTPSPort : 7897
    }`;
  } };
  const env = deriveProxyEnv({ NO_PROXY: "localhost,.example.org", no_proxy: "EXAMPLE.net,localhost" }, mac);
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.HTTP_PROXY, "http://localhost:7890");
  assert.equal(env.NO_PROXY, env.no_proxy);
  assert.equal(env.NO_PROXY.split(",").filter(x => x === "localhost").length, 1);
  for (const host of ["127.0.0.1", "localhost", "volces.com", "ark.cn-beijing.volces.com",
    "api.deepseek.com", "dashscope.aliyuncs.com", "api.siliconflow.cn", "abc.example.org", "api.example.net"])
    assert.equal(matchesNoProxy(host, env.NO_PROXY), true, host);
  for (const host of ["generativelanguage.googleapis.com", "api.openai.com", "oaiusercontent.com", "notvolces.com"])
    assert.equal(matchesNoProxy(host, env.NO_PROXY), false, host);
  let calls = 0;
  const disabled = { platform: "darwin", execFileSync() { calls++; throw Error("unavailable"); } };
  const proxy = "http://localhost:8080";
  assert.equal(deriveProxyEnv({ http_proxy: proxy }, disabled).HTTPS_PROXY, proxy);
  assert.equal(deriveProxyEnv({ DOUGE_DISABLE_SYSTEM_PROXY: "1" }, disabled).HTTPS_PROXY, undefined);
  assert.equal(deriveProxyEnv({}, { ...disabled, platform: "linux" }).HTTPS_PROXY, undefined);
  assert.equal(calls, 0);
  assert.equal(deriveProxyEnv({}, disabled).HTTPS_PROXY, undefined);
  assert.equal(calls, 1);
});

test("image HTTPS uses a single verified DNS answer, original SNI and no redirects", async () => {
  let calls = 0, status = 200;
  const lookup = async () => [{ address: ++calls === 1 ? "8.8.8.8" : "10.0.0.1", family: 4 }];
  const transport = (url, options, receive) => {
    assert.equal(url.hostname, "cdn.example.com");
    assert.equal(options.servername, "cdn.example.com");
    assert.equal(options.agent, false);
    options.lookup(url.hostname, {}, (err, address, family) => {
      assert.ifError(err);
      assert.equal(address, "8.8.8.8");
      assert.equal(family, 4);
    });
    const req = new EventEmitter();
    req.end = () => receive(Object.assign(Readable.from([Buffer.from("png")]), {
      statusCode: status, headers: {},
    }));
    return req;
  };
  const download = () => safeFetchImageBytes("https://cdn.example.com/image", { lookup, transport });
  assert.equal((await download()).toString(), "png");
  assert.equal(calls, 1);
  calls = 0;
  status = 302;
  await assert.rejects(download(), /重定向|拉取/);
  assert.equal(calls, 1);
});

test("custom gateway blocks a private DNS answer before sending a probe", async () => {
  const provider = createProviderRegistry({
    customBaseUrl: "https://gateway.example.com/v1",
    lookup: async () => [{ address: "192.168.1.5", family: 4 }],
    transport: () => assert.fail("must not connect"),
  }).get("本机指定服务");
  await assert.rejects(provider.probe({ model: "demo", request: fetch }), /内网/);
});

test("CONNECT keeps the original target and TLS checks, skips Fake-IP DNS and enforces HTTPS guards", async (t) => {
  const tunnels = [], tls = [];
  let dns = 0;
  const proxy = createServer();
  proxy.on("connect", (req, socket) => {
    tunnels.push([req.url, req.headers.host, req.headers.authorization]);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    // The test TLS double leaves this loopback socket in plain text.
    socket.once("data", data => {
      const status = data.toString().includes("GET /redirect ") ? "302 Found" : "200 OK";
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 3\r\nConnection: close\r\n\r\npng`);
    });
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const network = {
    proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
    noProxy: "",
    lookup: async () => { dns++; return [{ address: "198.18.0.2", family: 4 }]; },
    connectTls({ socket, servername, rejectUnauthorized }) {
      tls.push([servername, rejectUnauthorized]);
      return socket;
    },
  };
  const image = { ...network, allowedHostSuffixes: ["oaiusercontent.com"] };
  for (const url of ["https://127.0.0.1/x", "https://localhost./x", "https://offlist.test/x",
    "http://oaiusercontent.com/x", "https://user@oaiusercontent.com/x"])
    await assert.rejects(safeFetchImageBytes(url, image), /禁止|白名单|HTTPS/);
  assert.deepEqual(tunnels, []);
  const url = "https://cdn.oaiusercontent.com/x";
  assert.equal((await safeFetchImageBytes(url, image)).toString(), "png");
  const gateway = createProviderRegistry({ ...network, customBaseUrl: "https://gateway.example.com:8443/v1" });
  await gateway.get("本机指定服务").probe({ model: "demo", request: fetch, apiKey: "test-value" });
  assert.deepEqual(tunnels, [
    ["cdn.oaiusercontent.com:443", "cdn.oaiusercontent.com:443", undefined],
    ["gateway.example.com:8443", "gateway.example.com:8443", undefined],
  ]);
  assert.deepEqual(tls, [["cdn.oaiusercontent.com", true], ["gateway.example.com", true]]);
  for (const vendor of ["Gemini", "OpenAI"]) {
    const provider = gateway.get(vendor);
    await provider.probe({ model: provider.defaultModel, request: fetch, apiKey: "test-value" });
  }
  assert.deepEqual(tls.slice(2), [["generativelanguage.googleapis.com", true], ["api.openai.com", true]]);
  await assert.rejects(publicHttpsRequest("https://api.openai.com/redirect", {}, network), /重定向/);
  await assert.rejects(safeFetchImageBytes(url, { ...image, maxBytes: 2 }), /超出安全上限/);
  assert.equal(dns, 0);
  await assert.rejects(publicHttpsRequest("https://api.deepseek.com/x", {}, network), /内网或保留地址/);
  assert.equal(dns, 1);
  assert.equal(tunnels.length, 6);
});

test("provider errors distinguish empty quotas from rate limits without echoing upstream details", async () => {
  const registry = createProviderRegistry({ customBaseUrl: "" });
  const apiKey = "test-placeholder-credential";
  const quota = /无可用额度.*配额为 0.*AI 视觉精校/;
  const rate = /请求过于频繁.*限流/;
  for (const [vendor, operation, status, detail, expected] of [
    ["Gemini", "generate", 429, "RESOURCE_EXHAUSTED FreeTier requests per minute, limit: 0", quota],
    ["OpenAI", "generate", 429, "insufficient_quota", quota],
    ["DashScope", "generate", 429, "Arrearage", quota],
    ["DashScope", "submitTask", 402, "insufficient_balance", quota],
    ["DashScope", "pollTask", 429, '{"quota_limit_value":"0"}', quota],
    ["Gemini", "probe", 429, "RESOURCE_EXHAUSTED FreeTier quota", quota],
    ["Gemini", "probe", 429, "RESOURCE_EXHAUSTED quota RequestsPerMinute limit: 10", rate],
    ["OpenAI", "analyze", 429, "rate_limit_exceeded", rate],
    ["DashScope", "probe", 429, "", rate],
  ]) {
    const provider = registry.get(vendor);
    await assert.rejects(provider[operation]({
      apiKey, model: provider.defaultModel, prompt: "demo", taskId: "demo",
      image: { mime: "image/png", bytes: makeRealPng() },
      request: async () => new Response(detail && `${detail} upstream-only ${apiKey}`, { status }),
    }), err => {
      assert.equal(err.status, status);
      assert.match(err.message, expected);
      assert.ok(!err.message.includes(apiKey) && !err.message.includes("upstream-only"));
      return true;
    });
  }
});

test("gateway reads compressed quota errors and stops oversized error bodies at 64 KiB", async () => {
  let reads = 0, cancelled = false;
  const provider = createProviderRegistry({
    customBaseUrl: "https://gateway.example.com/v1",
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    transport(url, options, receive) {
      const req = new EventEmitter();
      req.end = () => receive(Object.assign(Readable.from([gzipSync('{"limit":0}')]), {
        statusCode: 429, headers: { "content-encoding": "gzip" },
      }));
      return req;
    },
  }).get("本机指定服务");
  await assert.rejects(provider.probe({ model: "demo", request: fetch }), /无可用额度/);
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(32 * 1024));
      if (++reads === 10) controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(createProviderRegistry().get("Gemini").probe({
    model: "demo", request: async () => new Response(body, { status: 429 }),
  }), /请求过于频繁/);
  assert.equal(reads, 3);
  assert.equal(cancelled, true);
});

test("upstream JSON limit cancels the decoded stream at the first excess chunk", async () => {
  let reads = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(32));
      if (++reads === 100) controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(readLimitedJson(new Response(body), 64), /超出安全上限/);
  assert.equal(reads, 3);
  assert.equal(cancelled, true);
});

test("gateway probe limits the expanded body even with a short compressed length", async () => {
  const data = gzipSync(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
  const provider = createProviderRegistry({
    customBaseUrl: "https://gateway.example.com/v1",
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    transport(url, options, receive) {
      assert.equal(options.servername, "gateway.example.com");
      const req = new EventEmitter();
      req.end = () => receive(Object.assign(Readable.from([data]), {
        statusCode: 200,
        headers: { "content-encoding": "gzip", "content-length": String(data.length) },
      }));
      return req;
    },
  }).get("本机指定服务");
  await assert.rejects(provider.probe({ model: "demo", request: fetch }), /超出安全上限/);
});

test("AC-07: buildVisionPrompt warns against 5x5/10x10 coarse mats, requests watermarks & estimatedColorCount, and omits default hints", () => {
  const withoutHint = buildVisionPrompt({ scanKind: "ironed_piece" });
  assert.match(withoutHint, /5×5/);
  assert.match(withoutHint, /10×10/);
  assert.match(withoutHint, /单颗圆形|单颗拼豆/);
  assert.match(withoutHint, /50～110/);
  assert.match(withoutHint, /watermarkRegions/);
  assert.match(withoutHint, /estimatedColorCount/);
  assert.match(withoutHint, /H7/);
  assert.match(withoutHint, /H1/);
  assert.ok(
    !/粗略格数先验/.test(withoutHint),
    "untouched default dimensions must not inject a numeric hint",
  );

  const withHint = buildVisionPrompt({
    scanKind: "pegboard_wip",
    hintCols: 29,
    hintRows: 29,
  });
  assert.match(withHint, /29 列 × 29 行/);
  assert.match(withHint, /切勿向先验妥协/);
});

test("AC-07: sanitizeVisionAnalysis cleans estimatedColorCount, accepts up to 24 dominantColors, and strips fake MARD codes", () => {
  const twentyColors = Array.from({ length: 20 }, (_, i) => ({
    name: `色${i + 1}`,
    hex: `#${String((i * 7 + 16).toString(16)).padStart(2, "0")}4488`,
    mardCode: i === 0 ? "F5" : i === 1 ? "ZZ99" : "H7",
    weight: 0.05,
  }));
  const cleaned = sanitizeVisionAnalysis({
    estimatedCols: 78,
    estimatedRows: 78,
    estimatedColorCount: 14,
    backgroundType: "grid_mat",
    dominantColors: [
      ...twentyColors,
      { name: "纯假色号无hex", mardCode: "FAKE999" },
    ],
    watermarkRegions: [[0.12, 0.72, 0.48, 0.9]],
    confidence: 0.92,
  });
  assert.equal(cleaned.estimatedCols, 78);
  assert.equal(cleaned.estimatedRows, 78);
  assert.equal(cleaned.estimatedColorCount, 14);
  assert.equal(cleaned.dominantColors.length, 20);
  assert.equal(cleaned.dominantColors[0].mardCode, "F5");
  assert.equal(
    cleaned.dominantColors[1].mardCode,
    null,
    "invented MARD code ZZ99 must be stripped to null while preserving valid hex",
  );
  assert.deepEqual(cleaned.watermarkRegions, [[0.12, 0.72, 0.48, 0.9]]);

  assert.equal(
    sanitizeVisionAnalysis({ estimatedColorCount: 1 }).estimatedColorCount,
    2,
  );
  assert.equal(
    sanitizeVisionAnalysis({ estimatedColorCount: 500 }).estimatedColorCount,
    48,
  );
  assert.equal(
    sanitizeVisionAnalysis({ estimatedColorCount: "none" }).estimatedColorCount,
    null,
  );
});

test("AC-04 & AC-06: sanitizeVisionPatch and POST /api/studio/patch enforce 1-based bounds, allowed MARD whitelist, dual-image security, and pure-vision routing", async (t) => {
  // 1. Unit verification of sanitizeVisionPatch against markdown fences, OOB coords, fake/disallowed codes
  const fenced = [
    "```json",
    JSON.stringify({
      patches: [
        { col: 1, row: 1, mardCode: "h7" },
        { col: 8, row: 8, mardCode: "EMPTY" },
        { col: 0, row: 3, mardCode: "H7" }, // OOB col < 1
        { col: 9, row: 3, mardCode: "H7" }, // OOB col > 8
        { col: 2, row: -1, mardCode: "H7" }, // OOB row < 1
        { col: 3, row: 3, mardCode: "ZZ99" }, // fake MARD code
        { col: 4, row: 4, mardCode: "C3" }, // valid MARD, but outside allowedCodes {H7, F5}
        { col: 1, row: 1, mardCode: "F5" }, // duplicate coordinate -> latest valid wins
      ],
      note: "fixed <script>eyes",
    }),
    "```",
  ].join("\n");

  const cleaned = sanitizeVisionPatch(fenced, {
    cols: 8,
    rows: 8,
    allowedCodes: ["H7", "F5"],
  });
  assert.deepEqual(cleaned.patches, [
    { col: 1, row: 1, mardCode: "F5" },
    { col: 8, row: 8, mardCode: null },
  ]);
  assert.equal(cleaned.note, "fixed scripteyes");

  // Top-level JSON array input returns all valid patches without first-object truncation,
  // and an explicit all-invalid allowedCodes list rejects non-empty colours strictly.
  const topArrayOut = sanitizeVisionPatch(
    '[{"col":1,"row":1,"mardCode":"H7"},{"col":2,"row":2,"mardCode":"F5"}]',
    { cols: 8, rows: 8 },
  );
  assert.deepEqual(topArrayOut.patches, [
    { col: 1, row: 1, mardCode: "H7" },
    { col: 2, row: 2, mardCode: "F5" },
  ]);
  const emptyValidWhitelist = sanitizeVisionPatch(
    '{"patches":[{"col":1,"row":1,"mardCode":"H7"},{"col":2,"row":2,"mardCode":"EMPTY"}]}',
    { cols: 8, rows: 8, allowedCodes: ["INVALID_999"] },
  );
  assert.deepEqual(emptyValidWhitelist.patches, [
    { col: 2, row: 2, mardCode: null },
  ]);

  // 2. End-to-end gateway test on pure-vision DeepSeek & Gemini + security negative checks
  const pngBytes = makeRealPng(20, 20);
  const warpedImage = "data:image/png;base64," + pngBytes.toString("base64");
  const draftImage = "data:image/jpeg;base64," + makeRealJpeg(20, 20).toString("base64");
  const captured = [];
  let failSecret = "";

  const args = await startStudio(async (url, init = {}) => {
    if (init.method === "GET") return Response.json({ data: [{ id: "ok" }], name: "models/ok" });
    if (failSecret) throw new Error(`upstream leaked ${failSecret}`);
    const body = JSON.parse(init.body);
    captured.push({ url, body });
    if (url.includes("generativelanguage.googleapis.com")) {
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    patches: [
                      { col: 2, row: 3, mardCode: "H7" },
                      { col: 99, row: 1, mardCode: "H7" },
                    ],
                  }),
                },
              ],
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
              patches: [
                { col: 4, row: 5, mardCode: "F5" },
                { col: 5, row: 5, mardCode: "EMPTY" },
                { col: 6, row: 5, mardCode: "C3" }, // filtered by allowedPalette
              ],
            }),
          },
        },
      ],
    });
  });
  t.after(() => args.server.close());

  // Pure-vision DeepSeek session succeeds on /api/studio/patch with 2 images
  const ds = await args.call("test", {
    service: "DeepSeek",
    model: "",
    visionModel: "deepseek-flash",
    key: "sk-patch-deepseek-123456",
  });
  assert.equal(ds.status, 200);

  const patchRes = await args.call(
    "patch",
    {
      confirm: true,
      scanKind: "pegboard_wip",
      cols: 8,
      rows: 8,
      warpedImage,
      draftImage,
      allowedPalette: [
        { code: "H7", hex: "#000000" },
        { code: "F5", hex: "#E10328" },
      ],
      suspectCells: [{ col: 4, row: 5, currentCode: "EMPTY" }],
    },
    ds.doc.token,
  );
  assert.equal(patchRes.status, 200, patchRes.doc.error);
  assert.deepEqual(patchRes.doc.patches, [
    { col: 4, row: 5, mardCode: "F5" },
    { col: 5, row: 5, mardCode: null },
  ]);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].body.messages[0].content.length, 3, "text + 2 images");

  // Gemini multi-part inlineData check
  const gm = await args.call("test", {
    service: "Gemini",
    model: "",
    visionModel: "gemini-2.5-flash",
    key: "AIzaSyPatchGeminiSecret999",
  });
  assert.equal(gm.status, 200);
  captured.length = 0;
  const gmPatch = await args.call(
    "patch",
    {
      confirm: true,
      cols: 8,
      rows: 8,
      warpedImage,
      draftImage,
    },
    gm.doc.token,
  );
  assert.equal(gmPatch.status, 200);
  assert.deepEqual(gmPatch.doc.patches, [{ col: 2, row: 3, mardCode: "H7" }]);
  assert.equal(captured[0].body.contents[0].parts.length, 3, "text + 2 inlineData parts");

  // Security negative checks on /api/studio/patch
  const unconfirmed = await args.call(
    "patch",
    { cols: 8, rows: 8, warpedImage, draftImage },
    ds.doc.token,
  );
  assert.equal(unconfirmed.status, 400);

  const svgSmuggle = await args.call(
    "patch",
    {
      confirm: true,
      cols: 8,
      rows: 8,
      warpedImage,
      draftImage:
        "data:image/png;base64," +
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64"),
    },
    ds.doc.token,
  );
  assert.equal(svgSmuggle.status, 400);

  const crossOrigin = await fetch(args.origin + "/api/studio/patch", {
    method: "POST",
    headers: {
      Origin: "https://evil.example.org",
      "X-Douge": "studio",
      "Content-Type": "application/json",
      "X-Studio-Session": ds.doc.token,
    },
    body: JSON.stringify({ confirm: true, cols: 8, rows: 8, warpedImage, draftImage }),
  });
  assert.equal(crossOrigin.status, 403);

  failSecret = "sk-patch-deepseek-123456";
  const redacted = await args.call(
    "patch",
    { confirm: true, cols: 8, rows: 8, warpedImage, draftImage },
    ds.doc.token,
  );
  failSecret = "";
  assert.equal(redacted.status, 502);
  assert.ok(!JSON.stringify(redacted.doc).includes("sk-patch-deepseek-123456"));

  const promptText = buildPatchPrompt({
    scanKind: "ironed_piece",
    cols: 12,
    rows: 16,
    allowedPalette: [{ code: "H7", hex: "#000000" }],
    suspectCells: [{ col: 3, row: 4, currentCode: "H1" }],
  });
  assert.match(promptText, /12 列 × 16 行/);
  assert.match(promptText, /H7 #000000/);
  assert.match(promptText, /\(3,4=H1\)/);
});

test("scan-guard AC-04: leading bracket/brace chatter is skipped cleanly and dual-image HTTP 400 fallback stitches both images side-by-side", async (t) => {
  // 1. Leading `[说明]` and `{注: ...}` prose before the real JSON payload must not crash
  const noisyAnalysis = sanitizeVisionAnalysis(
    '[识别说明] 环境观察 {注: 暖黄台灯} 结论如下：{"estimatedCols":56,"estimatedRows":67,"backgroundType":"plain","confidence":0.91}',
  );
  assert.equal(noisyAnalysis.estimatedCols, 56);
  assert.equal(noisyAnalysis.estimatedRows, 67);

  const noisyPatchObj = sanitizeVisionPatch(
    '[校对说明] 参照 {注: 第 2 行} 修正：{"patches":[{"col":3,"row":2,"mardCode":"F5"}]}',
    { cols: 8, rows: 8 },
  );
  assert.deepEqual(noisyPatchObj.patches, [
    { col: 3, row: 2, mardCode: "F5" },
  ]);

  const noisyPatchArr = sanitizeVisionPatch(
    '[校对说明] 坐标列表：[{"col":4,"row":5,"mardCode":"H7"}]',
    { cols: 8, rows: 8 },
  );
  assert.deepEqual(noisyPatchArr.patches, [
    { col: 4, row: 5, mardCode: "H7" },
  ]);

  // 2. Dual-image 400 fallback stitches Image 1 (left, #3479ab) & Image 2 (right, #fa9e48)
  const img1Bytes = makeRealPng(24, 24); // #3479ab
  const img2Bytes = makeRealJpeg(24, 24); // #fa9e48
  const directStitch = await composeDualImageFallback([
    { bytes: img1Bytes, mime: "image/png" },
    { bytes: img2Bytes, mime: "image/jpeg" },
  ]);
  assert.equal(directStitch.merged, true);
  const stitchInfo = inspectImageBytes(directStitch.image.bytes);
  assert.equal(stitchInfo.ok, true);
  assert.equal(stitchInfo.mime, "image/png");
  assert.ok(
    stitchInfo.width >= 24 * 2 + 12,
    `expected side-by-side width >= 60, got ${stitchInfo.width}`,
  );

  // End-to-end through /api/studio/patch when multi-image requests return 400
  const { loadImage } = await import("@napi-rs/canvas");
  const seenBodies = [];
  const args = await startStudio(async (url, init = {}) => {
    if (init.method === "GET") {
      return Response.json({ data: [{ id: "ok" }] });
    }
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    const imageParts = (body.messages?.[0]?.content ?? []).filter(
      (p) => p.type === "image_url",
    );
    if (imageParts.length > 1) {
      return Response.json(
        { error: "only 1 image_url is supported" },
        { status: 400 },
      );
    }
    return Response.json({
      choices: [
        {
          message: {
            content:
              '[单图对照完成] {"patches":[{"col":2,"row":2,"mardCode":"H7"}]}',
          },
        },
      ],
    });
  });
  t.after(() => args.server.close());

  for (const service of ["DeepSeek", "DashScope"]) {
    seenBodies.length = 0;
    const connected = await args.call("test", {
      service,
      model: "",
      visionModel: service === "DeepSeek" ? "deepseek-flash" : "qwen3-vl-plus",
      key: "sk-dual-fallback-test-123456",
    });
    assert.equal(connected.status, 200);

    const patched = await args.call(
      "patch",
      {
        confirm: true,
        cols: 8,
        rows: 8,
        warpedImage: "data:image/png;base64," + img1Bytes.toString("base64"),
        draftImage: "data:image/jpeg;base64," + img2Bytes.toString("base64"),
      },
      connected.doc.token,
    );
    assert.equal(patched.status, 200, patched.doc.error);
    assert.deepEqual(patched.doc.patches, [
      { col: 2, row: 2, mardCode: "H7" },
    ]);
    assert.equal(seenBodies.length, 3, `${service} should try 2-img twice then 1-img stitched`);

    const finalContent = seenBodies[2].messages[0].content;
    assert.equal(finalContent.length, 2, "1 text + 1 stitched image_url");
    assert.match(finalContent[0].text, /LEFT.*RIGHT/);
    const dataUrl = finalContent[1].image_url.url;
    assert.match(dataUrl, /^data:image\/png;base64,/);

    const b64 = dataUrl.slice("data:image/png;base64,".length);
    const decoded = await loadImage(Buffer.from(b64, "base64"));
    const probeCanvas = createCanvas(decoded.width, decoded.height);
    const pctx = probeCanvas.getContext("2d");
    pctx.drawImage(decoded, 0, 0);
    // Left half centre (x=12, y=headerH+12=38) -> blue (#3479ab: R<90, B>140)
    const leftPx = pctx.getImageData(12, 38, 1, 1).data;
    assert.ok(leftPx[2] > leftPx[0] + 60, "left half must preserve Image 1 pixels");
    // Right half centre (x=24+16+12=52, y=38) -> orange (#fa9e48: R>200, B<110)
    const rightPx = pctx.getImageData(52, 38, 1, 1).data;
    assert.ok(rightPx[0] > rightPx[2] + 90, "right half must preserve Image 2 pixels");
  }
});

test("AC-06: POST /api/studio/pipeline enforces confirm, SVG/pixel-bomb guards, cross-origin 403, and secret redaction", async (t) => {
  const pngBytes = makeRealPng(16, 16);
  const warpedImage = "data:image/png;base64," + pngBytes.toString("base64");
  let leakKey = "";

  const args = await startStudio(async (_url, init = {}) => {
    if (init.method === "GET") return Response.json({ data: [] });
    if (leakKey) throw new Error("upstream leaked Bearer " + leakKey);
    return Response.json({
      choices: [{ message: { content: '{"confidence":0.8}' } }],
    });
  });
  t.after(() => args.server.close());

  const ds = await args.call("test", {
    service: "DeepSeek",
    model: "",
    visionModel: "deepseek-flash",
    key: "sk-pipe-sec-secret-999",
  });
  assert.equal(ds.status, 200);

  // 1. Missing confirm -> 400
  const noConfirm = await args.call(
    "pipeline",
    { cols: 8, rows: 8, warpedImage },
    ds.doc.token,
  );
  assert.equal(noConfirm.status, 400);

  // 2. SVG smuggling -> 400
  const svgSmuggle = await args.call(
    "pipeline",
    {
      confirm: true,
      cols: 8,
      rows: 8,
      warpedImage:
        "data:image/png;base64," +
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64"),
    },
    ds.doc.token,
  );
  assert.equal(svgSmuggle.status, 400);

  // 3. Cross-origin -> 403
  const cross = await fetch(args.origin + "/api/studio/pipeline", {
    method: "POST",
    headers: {
      Origin: "https://evil.example.org",
      "X-Douge": "studio",
      "Content-Type": "application/json",
      "X-Studio-Session": ds.doc.token,
    },
    body: JSON.stringify({ confirm: true, cols: 8, rows: 8, warpedImage }),
  });
  assert.equal(cross.status, 403);

  // 4. Secret redaction on complete pipeline failure
  leakKey = "sk-pipe-sec-secret-999";
  const failed = await args.call(
    "pipeline",
    { confirm: true, cols: 8, rows: 8, warpedImage },
    ds.doc.token,
  );
  leakKey = "";
  assert.equal(failed.status, 502);
  assert.ok(!JSON.stringify(failed.doc).includes("sk-pipe-sec-secret-999"));
});
