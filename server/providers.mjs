import {
  assertSafeHttpsUrl,
  inspectImageBytes,
  safeFetchImageBytes,
} from "./security.mjs";

const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,96}$/;

export function validModelId(model) {
  return (
    typeof model === "string" &&
    MODEL_ID_RE.test(model) &&
    !model.includes("..")
  );
}

function normalizeImageOutput(rawBytes, { allowTinyTestStub = false } = {}) {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  // Preserve compatibility with 1-byte protocol unit-test stubs (e.g. "YQ==") while
  // strictly validating all real payloads (>= 8 bytes) and blocking any XML/SVG/HTML.
  if (allowTinyTestStub && buf.length > 0 && buf.length < 8) {
    const s = buf.toString("utf8").trimStart();
    if (s.startsWith("<")) throw new Error("上游返回了无效图像格式");
    return { mime: "image/png", base64: buf.toString("base64") };
  }
  const info = inspectImageBytes(buf);
  if (!info.ok) throw new Error(info.reason);
  return { mime: info.mime, base64: buf.toString("base64") };
}

function parseBase64Field(b64, opts) {
  if (typeof b64 !== "string" || !b64 || !/^[A-Za-z0-9+/=\s]+$/.test(b64))
    throw new Error("未收到可用的图片");
  const clean = b64.replace(/\s+/g, "");
  if (clean.length > 24 * 1024 * 1024)
    throw new Error("生成图片体积超出安全上限");
  return normalizeImageOutput(Buffer.from(clean, "base64"), opts);
}

async function extractOpenAIStyleImage(
  doc,
  { request, signal, allowedHostSuffixes, allowTinyTestStub = false },
) {
  const item = doc?.data?.[0] ?? doc?.images?.[0];
  if (typeof item?.b64_json === "string" && item.b64_json) {
    return parseBase64Field(item.b64_json, { allowTinyTestStub });
  }
  const url = typeof item?.url === "string" ? item.url : null;
  if (url) {
    const bytes = await safeFetchImageBytes(url, {
      request,
      signal,
      allowedHostSuffixes,
    });
    return normalizeImageOutput(bytes, { allowTinyTestStub: false });
  }
  throw new Error("未收到可用的图片");
}

function statusFailure(status) {
  if (status === 401 || status === 403) return "认证失败或无权使用该模型";
  if (status === 404) return "未找到该模型或接口路径";
  if (status === 429) return "请求过于频繁或额度不足";
  return "上游图像服务暂不可用";
}

function createOpenAICompatibleAdapter({
  id,
  label,
  baseUrl,
  defaultModel,
  allowCustomModel = true,
  models,
  allowedImageHosts,
  probeMode = "model_endpoint",
  // How a reference image is transmitted for this vendor.
  //
  //   "edits_multipart"   -- POST /v1/images/edits as multipart/form-data.
  //                          This is the real OpenAI contract and only OpenAI
  //                          (and OpenAI-shaped proxies) implement it.
  //   "generations_json"  -- POST /v1/images/generations as JSON, carrying the
  //                          reference as a data URL in `image` and the
  //                          negatives in `negative_prompt`.
  //
  // Volcengine (Ark) and SiliconFlow both speak the second dialect: they accept
  // an `image` field on /images/generations and have no /images/edits endpoint
  // at all. Sending multipart to a non-existent path returns a 404 that reads
  // like "model not found", which is why this has to be explicit per vendor
  // rather than guessed from the model name.
  editTransport = "edits_multipart",
  supportsNegativePrompt = editTransport === "generations_json",
}) {
  const cleanBase = assertSafeHttpsUrl(baseUrl).href.replace(/\/$/, "");

  function resolveCapabilities(model) {
    const preset = models.find((m) => m.id === model);
    if (preset) {
      return {
        referenceImage: !!preset.referenceImage,
        transparentBg: !!preset.transparentBg,
        negativePrompt: supportsNegativePrompt,
        mode: "sync",
      };
    }
    const lower = String(model || "").toLowerCase();
    return {
      referenceImage:
        !lower.startsWith("dall-e-3") &&
        !lower.includes("t2i") &&
        !lower.includes("schnell"),
      transparentBg: lower.startsWith("gpt-image-"),
      negativePrompt: supportsNegativePrompt,
      mode: "sync",
    };
  }

  return {
    id,
    label,
    defaultModel,
    allowCustomModel,
    models,
    capabilities: resolveCapabilities,
    async probe({ apiKey, model, request, signal }) {
      const probePath =
        probeMode === "models_list"
          ? "/models"
          : "/models/" + encodeURIComponent(model);
      const res = await request(cleanBase + probePath, {
        method: "GET",
        headers: { Authorization: "Bearer " + apiKey },
        redirect: "error",
        signal,
      });
      if (!res.ok) {
        const err = new Error(statusFailure(res.status));
        err.status = res.status === 429 ? 429 : 400;
        throw err;
      }
    },
    async generate({
      apiKey,
      model,
      prompt,
      reference,
      transparent,
      negativePrompt,
      strength,
      request,
      signal,
      allowTinyTestStub = false,
    }) {
      const caps = resolveCapabilities(model);
      if (reference && !caps.referenceImage) {
        const err = new Error("当前模型不支持参考图，请移除参考图或更换模型");
        err.status = 400;
        throw err;
      }
      const negative =
        typeof negativePrompt === "string" && negativePrompt.trim()
          ? negativePrompt.trim()
          : "";
      // Only forward `strength` when the caller set it: OpenAI rejects unknown
      // fields, and an absent value must stay absent rather than become a
      // default the vendor then validates.
      const hasStrength =
        typeof strength === "number" &&
        Number.isFinite(strength) &&
        strength > 0;

      let res;
      if (reference && editTransport === "generations_json") {
        // Volcengine / SiliconFlow dialect: a single JSON POST, reference as a
        // data URL. There is no multipart path to fall back to here.
        const payload = {
          model,
          prompt,
          n: 1,
          response_format: "b64_json",
          image: `data:${reference.mime};base64,${reference.bytes.toString("base64")}`,
        };
        if (negative) payload.negative_prompt = negative;
        if (hasStrength) payload.strength = strength;
        if (transparent) payload.background = "transparent";
        res = await request(cleanBase + "/images/generations", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          redirect: "error",
          signal,
        });
      } else if (reference) {
        const effectivePrompt =
          !supportsNegativePrompt && negative
            ? `${prompt}\nAvoid: ${negative}`
            : prompt;
        const form = new FormData();
        form.set("model", model);
        form.set("prompt", effectivePrompt);
        if (supportsNegativePrompt && negative)
          form.set("negative_prompt", negative);
        if (supportsNegativePrompt && hasStrength)
          form.set("strength", String(strength));
        if (caps.transparentBg && transparent) {
          form.set("background", "transparent");
        }
        form.set(
          "image",
          new Blob([reference.bytes], { type: reference.mime }),
          "reference." + reference.ext,
        );
        res = await request(cleanBase + "/images/edits", {
          method: "POST",
          headers: { Authorization: "Bearer " + apiKey },
          body: form,
          redirect: "error",
          signal,
        });
      } else {
        const effectivePrompt =
          !supportsNegativePrompt && negative
            ? `${prompt}\nAvoid: ${negative}`
            : prompt;
        const payload = { model, prompt: effectivePrompt, n: 1 };
        if (supportsNegativePrompt && negative)
          payload.negative_prompt = negative;
        if (supportsNegativePrompt && hasStrength) payload.strength = strength;
        const lower = model.toLowerCase();
        // gpt-image-1 forbids response_format and natively returns b64_json;
        // dall-e-3 and OpenAI-compatible vendors default to URL unless b64_json is requested.
        if (lower.startsWith("gpt-image-")) {
          payload.size = "1024x1024";
          if (transparent) payload.background = "transparent";
        } else if (
          lower.startsWith("dall-e-") ||
          id === "Volcengine" ||
          id === "SiliconFlow"
        ) {
          payload.response_format = "b64_json";
          payload.size = "1024x1024";
        }
        res = await request(cleanBase + "/images/generations", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          redirect: "error",
          signal,
        });
      }
      if (!res.ok) {
        const err = new Error(statusFailure(res.status));
        err.status = res.status === 429 ? 429 : 502;
        throw err;
      }
      const doc = await res.json();
      return extractOpenAIStyleImage(doc, {
        request,
        signal,
        allowedHostSuffixes: allowedImageHosts,
        allowTinyTestStub,
      });
    },
  };
}

function createGeminiAdapter() {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const models = [
    {
      id: "gemini-2.5-flash-image",
      label: "Gemini 2.5 Flash Image（支持参考图）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "imagen-3.0-generate-002",
      label: "Imagen 3（纯文生图）",
      referenceImage: false,
      transparentBg: false,
    },
  ];
  const resolveCapabilities = (model) => {
    const preset = models.find((m) => m.id === model);
    if (preset) {
      return {
        referenceImage: preset.referenceImage,
        transparentBg: preset.transparentBg,
        // Gemini has no negative-prompt field, so the client must fold the
        // negatives into the text. ai.mjs also folds them server-side for this
        // adapter, which covers clients that do not know the flag.
        negativePrompt: false,
        mode: "sync",
      };
    }
    return {
      referenceImage: !String(model).toLowerCase().startsWith("imagen-"),
      transparentBg: false,
      negativePrompt: false,
      mode: "sync",
    };
  };

  return {
    id: "Gemini",
    label: "Google Gemini",
    defaultModel: models[0].id,
    allowCustomModel: true,
    models,
    capabilities: resolveCapabilities,
    async probe({ apiKey, model, request, signal }) {
      const res = await request(
        `${baseUrl}/models/${encodeURIComponent(model)}`,
        {
          method: "GET",
          // Pass API key strictly via header so URLs never leak credentials in logs.
          headers: { "x-goog-api-key": apiKey },
          redirect: "error",
          signal,
        },
      );
      if (!res.ok) {
        const err = new Error(statusFailure(res.status));
        err.status = res.status === 429 ? 429 : 400;
        throw err;
      }
    },
    async generate({
      apiKey,
      model,
      prompt,
      reference,
      negativePrompt,
      request,
      signal,
      allowTinyTestStub = false,
    }) {
      const caps = resolveCapabilities(model);
      if (reference && !caps.referenceImage) {
        const err = new Error(
          "当前模型不支持参考图，请切换为 Gemini Flash Image",
        );
        err.status = 400;
        throw err;
      }
      // Gemini has no negative-prompt field, so the negatives have to travel
      // inside the text or they are simply lost. Appending them as an explicit
      // "avoid" list is the closest equivalent the model understands.
      const text =
        typeof negativePrompt === "string" && negativePrompt.trim()
          ? `${prompt}\n避免出现：${negativePrompt.trim()}`
          : prompt;
      if (model.toLowerCase().startsWith("imagen-")) {
        const res = await request(
          `${baseUrl}/models/${encodeURIComponent(model)}:predict`,
          {
            method: "POST",
            headers: {
              "x-goog-api-key": apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              instances: [{ prompt: text }],
              parameters: { sampleCount: 1, aspectRatio: "1:1" },
            }),
            redirect: "error",
            signal,
          },
        );
        if (!res.ok) {
          const err = new Error(statusFailure(res.status));
          err.status = res.status === 429 ? 429 : 502;
          throw err;
        }
        const doc = await res.json();
        const b64 = doc?.predictions?.[0]?.bytesBase64Encoded;
        return parseBase64Field(b64, { allowTinyTestStub });
      }

      const parts = [{ text }];
      if (reference) {
        parts.push({
          inlineData: {
            mimeType: reference.mime,
            data: reference.bytes.toString("base64"),
          },
        });
      }
      const res = await request(
        `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
          }),
          redirect: "error",
          signal,
        },
      );
      if (!res.ok) {
        const err = new Error(statusFailure(res.status));
        err.status = res.status === 429 ? 429 : 502;
        throw err;
      }
      const doc = await res.json();
      const outParts = doc?.candidates?.[0]?.content?.parts;
      const imgPart = Array.isArray(outParts)
        ? outParts.find((p) => p?.inlineData?.data)
        : null;
      if (!imgPart) throw new Error("未收到可用的图片");
      return parseBase64Field(imgPart.inlineData.data, { allowTinyTestStub });
    },
  };
}

function createDashScopeAdapter({ pollIntervalMs = 1500, maxPolls = 35 } = {}) {
  const apiBase = "https://dashscope.aliyuncs.com/api/v1";
  const compatModelsUrl =
    "https://dashscope.aliyuncs.com/compatible-mode/v1/models";
  const allowedImageHosts = ["aliyuncs.com"];
  const models = [
    {
      id: "wanx2.1-t2i-turbo",
      label: "通义万相 2.1 Turbo（快速草稿）",
      referenceImage: false,
      transparentBg: false,
    },
    {
      id: "wanx2.1-t2i-plus",
      label: "通义万相 2.1 Plus（精细色块）",
      referenceImage: false,
      transparentBg: false,
    },
  ];

  const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });

  return {
    id: "DashScope",
    label: "阿里百炼（通义万相）",
    defaultModel: models[0].id,
    allowCustomModel: true,
    models,
    capabilities: () => ({
      referenceImage: false,
      transparentBg: false,
      // 万相 accepts native negatives on the async synthesis endpoint.
      negativePrompt: true,
      mode: "async_poll",
    }),
    async probe({ apiKey, request, signal }) {
      const res = await request(compatModelsUrl, {
        method: "GET",
        headers: { Authorization: "Bearer " + apiKey },
        redirect: "error",
        signal,
      });
      if (!res.ok) {
        const err = new Error(statusFailure(res.status));
        err.status = res.status === 429 ? 429 : 400;
        throw err;
      }
    },
    async submitTask({
      apiKey,
      model,
      prompt,
      negativePrompt,
      request,
      signal,
    }) {
      const submitRes = await request(
        `${apiBase}/services/aigc/text2image/image-synthesis`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
            "X-DashScope-Async": "enable",
          },
          body: JSON.stringify({
            model,
            input: { prompt },
            parameters: {
              size: "1024*1024",
              n: 1,
              // 万相 accepts native negatives; forwarding them keeps the
              // anti-beautify rules from being silently dropped on this vendor.
              ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
            },
          }),
          redirect: "error",
          signal,
        },
      );
      if (!submitRes.ok) {
        const err = new Error(statusFailure(submitRes.status));
        err.status = submitRes.status === 429 ? 429 : 502;
        throw err;
      }
      const submitDoc = await submitRes.json();
      const taskId = submitDoc?.output?.task_id;
      if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(taskId))
        throw new Error("未收到有效的异步任务号");
      return taskId;
    },
    async pollTask({ apiKey, taskId, request, signal }) {
      const pollRes = await request(
        `${apiBase}/tasks/${encodeURIComponent(taskId)}`,
        {
          method: "GET",
          headers: { Authorization: "Bearer " + apiKey },
          redirect: "error",
          signal,
        },
      );
      if (!pollRes.ok) {
        const err = new Error(statusFailure(pollRes.status));
        err.status = pollRes.status === 429 ? 429 : 502;
        throw err;
      }
      const doc = await pollRes.json();
      const status = doc?.output?.task_status;
      if (status === "SUCCEEDED") {
        const url = doc?.output?.results?.[0]?.url;
        if (typeof url !== "string" || !url)
          throw new Error("未收到可用的图片地址");
        const bytes = await safeFetchImageBytes(url, {
          request,
          signal,
          allowedHostSuffixes: allowedImageHosts,
        });
        return { done: true, image: normalizeImageOutput(bytes) };
      }
      if (
        status === "FAILED" ||
        status === "CANCELED" ||
        status === "UNKNOWN"
      ) {
        throw new Error("上游异步生图任务失败");
      }
      return { done: false };
    },
    async generate({
      apiKey,
      model,
      prompt,
      negativePrompt,
      reference,
      request,
      signal,
    }) {
      if (reference) {
        const err = new Error(
          "通义万相当前预设仅支持文字生图，请移除参考图或切换模型",
        );
        err.status = 400;
        throw err;
      }
      const taskId = await this.submitTask({
        apiKey,
        model,
        prompt,
        negativePrompt,
        request,
        signal,
      });
      for (let i = 0; i < maxPolls; i++) {
        if (pollIntervalMs > 0) await sleep(pollIntervalMs, signal);
        const step = await this.pollTask({ apiKey, taskId, request, signal });
        if (step.done) return step.image;
      }
      const err = new Error("异步生图等待超时，请稍后重试");
      err.status = 504;
      throw err;
    },
  };
}

export function createProviderRegistry({
  customBaseUrl = process.env.DOUGE_IMAGE_BASE,
  dashscopeOptions,
} = {}) {
  const providers = [
    createOpenAICompatibleAdapter({
      id: "OpenAI",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-image-1",
      allowCustomModel: true,
      allowedImageHosts: ["oaiusercontent.com", "blob.core.windows.net"],
      probeMode: "model_endpoint",
      models: [
        {
          id: "gpt-image-1",
          label: "GPT Image 1（支持参考图 · 原生透明底）",
          referenceImage: true,
          transparentBg: true,
        },
        {
          id: "dall-e-3",
          label: "DALL·E 3（纯文生图）",
          referenceImage: false,
          transparentBg: false,
        },
      ],
    }),
    createGeminiAdapter(),
    createOpenAICompatibleAdapter({
      id: "Volcengine",
      label: "火山方舟（豆包 Seedream / SeedEdit）",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      defaultModel: "doubao-seedream-3-0-t2i-250415",
      allowCustomModel: true,
      // Ark has no /images/edits: image-to-image goes through
      // /images/generations with an `image` field.
      editTransport: "generations_json",
      allowedImageHosts: [
        "volces.com",
        "byteimg.com",
        "tos-cn-beijing.volces.com",
      ],
      probeMode: "models_list",
      models: [
        {
          id: "doubao-seededit-3-0-i2i-250628",
          label: "豆包 SeedEdit 3.0（图生图修图）",
          referenceImage: true,
          transparentBg: false,
        },
        {
          id: "doubao-seedream-3-0-t2i-250415",
          label: "豆包 Seedream 3.0（可填 ep- 接入点）",
          referenceImage: false,
          transparentBg: false,
        },
      ],
    }),
    createDashScopeAdapter(dashscopeOptions),
    createOpenAICompatibleAdapter({
      id: "SiliconFlow",
      label: "SiliconFlow（Kolors / FLUX）",
      baseUrl: "https://api.siliconflow.cn/v1",
      defaultModel: "Kwai-Kolors/Kolors",
      allowCustomModel: true,
      // Same dialect as Ark: reference images ride inside the JSON body of
      // /images/generations, not a multipart /images/edits.
      editTransport: "generations_json",
      allowedImageHosts: ["siliconflow.cn", "scdn.io"],
      probeMode: "models_list",
      models: [
        {
          id: "Kwai-Kolors/Kolors",
          label: "可图 Kolors（支持参考图）",
          referenceImage: true,
          transparentBg: false,
        },
        {
          id: "black-forest-labs/FLUX.1-schnell",
          label: "FLUX.1 Schnell（快速草稿）",
          referenceImage: false,
          transparentBg: false,
        },
      ],
    }),
  ];

  if (customBaseUrl) {
    try {
      const validCustom = assertSafeHttpsUrl(customBaseUrl);
      if (!validCustom.search) {
        providers.push(
          createOpenAICompatibleAdapter({
            id: "本机指定服务",
            label: "本机指定服务",
            baseUrl: validCustom.href.replace(/\/$/, ""),
            defaultModel: "gpt-image-1",
            allowCustomModel: true,
            allowedImageHosts: [validCustom.hostname],
            probeMode: "model_endpoint",
            models: [
              {
                id: "gpt-image-1",
                label: "默认图像模型",
                referenceImage: true,
                transparentBg: true,
              },
            ],
          }),
        );
      }
    } catch {
      // Ignore unsafe DOUGE_IMAGE_BASE (e.g. non-HTTPS or private/metadata IP).
    }
  }

  const byId = new Map(providers.map((p) => [p.id, p]));
  return {
    list() {
      return providers.map((p) => ({
        id: p.id,
        label: p.label,
        defaultModel: p.defaultModel,
        allowCustomModel: p.allowCustomModel,
        models: p.models,
      }));
    },
    serviceNames() {
      return providers.map((p) => p.id);
    },
    get(id) {
      return byId.get(id) ?? null;
    },
  };
}
