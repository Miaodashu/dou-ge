import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { buildSync } from "esbuild";
import { aiService } from "../server/ai.mjs";
import {
  SlidingRateGuard,
  assertSafeHttpsUrl,
  inspectImageBytes,
  isBlockedIp,
  redactSecrets,
  safeFetchImageBytes,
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
    "Volcengine",
    "DashScope",
    "SiliconFlow",
  ]);
  assert.equal(opts.providers.length, 5);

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
      model: "wanx2.1-t2i-turbo",
      key: "sk-dashsecret777",
    })
  ).doc;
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

test("compileBeadPrompt incorporates target, grid size, color cap, pinned memory, and remix mode", async () => {
  const bundle = buildSync({
    entryPoints: ["src/studio/ai-prompt.ts"],
    bundle: true,
    write: false,
    format: "esm",
  }).outputFiles[0].contents;
  const { compileBeadPrompt } = await import(
    "data:text/javascript;base64," + Buffer.from(bundle).toString("base64")
  );
  const p = compileBeadPrompt({
    prompt: "戴蓝围巾的橘猫",
    target: "pendant",
    size: 20,
    colors: 6,
    memory: ["保留蓝色围巾", "暖色调"],
    hasReference: true,
    isRemix: true,
    transparentBg: true,
  });
  assert.ok(p.startsWith("戴蓝围巾的橘猫" + String.fromCharCode(10)));
  assert.match(p, /保留蓝色围巾；暖色调/);
  assert.match(p, /20×20 格/);
  assert.match(p, /不超过 6 种主色块/);
  assert.match(p, /透明干净/);
  assert.match(p, /局部修改/);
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
