import { readFileSync } from "node:fs";
import { stitchDualPngBuffers } from "./png-codec.mjs";
import {
  assertSafeHttpsUrl,
  inspectImageBytes,
  redactSecrets,
  safeFetchImageBytes,
  publicHttpsRequest,
  readLimitedJson,
  readLimitedText,
} from "./security.mjs";

const IMAGE_JSON_LIMIT = 26 * 1024 * 1024; // 24 MiB of base64 plus envelope
const PROBE_LIMIT = 4 * 1024 * 1024;
const ERROR_BODY_LIMIT = 64 * 1024;
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,96}$/;

// Real MARD palette codes (291 extended + 221 core compatible), used to reject
// invented colour ids from a vision model before they reach the UI.
export let MARD_CODES = new Set();
export let MARD_NAMES_ZH = new Map();
try {
  let loaded = false;
  try {
    const entries291 = JSON.parse(
      readFileSync(
        new URL("../src/assets/palette-mard-291.json", import.meta.url),
        "utf8",
      ),
    );
    if (Array.isArray(entries291) && entries291.length > 0) {
      MARD_CODES = new Set(entries291.map((item) => item.code));
      MARD_NAMES_ZH = new Map(
        entries291.map((item) => [item.code, item.nameZh || ""]),
      );
      loaded = true;
    }
  } catch {
    // Fall back to core 221 palette.json if isolated test dir omitted 291 file
  }
  if (!loaded) {
    const palette = JSON.parse(
      readFileSync(
        new URL("../src/assets/palette.json", import.meta.url),
        "utf8",
      ),
    );
    MARD_CODES = new Set(Object.keys(palette));
  }
} catch {
  MARD_CODES = new Set();
  MARD_NAMES_ZH = new Map();
}

// Extract all balanced `{ ... }` or `[ ... ]` blocks from model prose,
// respecting double-quoted strings and backslash escapes. Scanning all blocks
// rather than stopping at the first bracket prevents leading notes like
// `[校对说明]` or `{注: 暖光}` from crashing JSON.parse before the real payload.
function extractBalancedBlocks(input, openChar, closeChar) {
  const blocks = [];
  let cursor = 0;
  while (cursor < input.length) {
    const start = input.indexOf(openChar, cursor);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;
    for (let i = start; i < input.length; i++) {
      const ch = input[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          matchedEnd = i + 1;
          break;
        }
      }
    }
    if (matchedEnd > start) {
      blocks.push({ start, text: input.slice(start, matchedEnd) });
      cursor = matchedEnd;
    } else {
      cursor = start + 1;
    }
  }
  return blocks;
}

function stripThinkBlocks(input) {
  return String(input ?? "").replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, " ");
}

function extractFencedCodeBodies(input) {
  const bodies = [];
  const re = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(input)) !== null) {
    if (m[1]?.trim()) bodies.push(m[1].trim());
  }
  return bodies;
}

export function parseFirstValidJsonObject(input) {
  const stripped = stripThinkBlocks(input);
  const candidates = [...extractFencedCodeBodies(stripped), stripped];
  for (const candidate of candidates) {
    for (const block of extractBalancedBlocks(candidate, "{", "}")) {
      try {
        const val = JSON.parse(block.text);
        if (val && typeof val === "object" && !Array.isArray(val)) {
          return { found: true, value: val };
        }
      } catch {
        // Skip non-JSON prose braces and continue scanning.
      }
    }
  }
  return { found: false, value: null };
}

export function parseFirstValidPatchPayload(input) {
  // Strip <think>...</think>, prefer fenced ```json ... ``` blocks, skip prose
  // labels, and never descend into a parsed envelope or rescue incomplete JSON.
  const stripped = stripThinkBlocks(input);
  const sources = [...extractFencedCodeBodies(stripped), stripped];
  for (const src of sources) {
    const blocks = [
      ...extractBalancedBlocks(src, "{", "}"),
      ...extractBalancedBlocks(src, "[", "]"),
    ].sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const block of blocks) {
      if (block.start < cursor) continue;
      if (/[{[]/.test(src.slice(cursor, block.start))) break;
      cursor = block.start + block.text.length;
      try {
        const value = JSON.parse(block.text);
        return { found: true, value };
      } catch {
        if (/["{}[\]]/.test(block.text.slice(1, -1))) break;
      }
    }
  }
  return { found: false, value: null };
}

let cachedCanvasLib = undefined;
async function loadCanvasLib() {
  if (cachedCanvasLib !== undefined) return cachedCanvasLib;
  try {
    cachedCanvasLib = await import("@napi-rs/canvas");
  } catch {
    cachedCanvasLib = null;
  }
  return cachedCanvasLib;
}

// Stitch two validated reference images (Image 1: rectified photo with rulers;
// Image 2: current bead draft with cyan suspect boxes & rulers) side-by-side
// when an OpenAI-compatible or DashScope endpoint rejects multi-image arrays
// with HTTP 400, so the model never loses the second draft reference image.
export async function composeDualImageFallback(
  imageList,
  { forceNoCanvas = false } = {},
) {
  if (!Array.isArray(imageList) || imageList.length < 2) {
    return { image: imageList?.[0] ?? null, merged: false };
  }
  const lib = forceNoCanvas ? null : await loadCanvasLib();
  if (!lib?.createCanvas || !lib?.loadImage) {
    if (
      imageList[0]?.mime === "image/png" &&
      imageList[1]?.mime === "image/png"
    ) {
      try {
        const pngBytes = stitchDualPngBuffers(
          imageList[0].bytes,
          imageList[1].bytes,
        );
        return {
          image: { bytes: pngBytes, mime: "image/png" },
          merged: true,
        };
      } catch {
        // Fall through to first-image fallback.
      }
    }
    return { image: imageList[0], merged: false };
  }
  try {
    const [im1, im2] = await Promise.all([
      lib.loadImage(imageList[0].bytes),
      lib.loadImage(imageList[1].bytes),
    ]);
    if (im1.width <= 0 || im1.height <= 0 || im2.width <= 0 || im2.height <= 0) {
      return { image: imageList[0], merged: false };
    }
    const gap = 16;
    const headerH = 26;
    const rawTotalW = im1.width + gap + im2.width;
    const rawMaxH = Math.max(im1.height, im2.height);
    const scale = Math.min(
      1,
      2048 / Math.max(1, rawTotalW),
      (1080 - headerH) / Math.max(1, rawMaxH),
    );
    const w1 = Math.max(1, Math.round(im1.width * scale));
    const h1 = Math.max(1, Math.round(im1.height * scale));
    const w2 = Math.max(1, Math.round(im2.width * scale));
    const h2 = Math.max(1, Math.round(im2.height * scale));
    const totalW = w1 + gap + w2;
    const totalH = headerH + Math.max(h1, h2);

    const canvas = lib.createCanvas(totalW, totalH);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, totalW, totalH);

    ctx.fillStyle = "#1d2939";
    ctx.fillRect(0, 0, totalW, headerH);
    ctx.fillStyle = "#ffffff";
    ctx.font = "600 12px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("LEFT: Image 1 (Photo)", w1 * 0.5, headerH * 0.5);
    ctx.fillText(
      "RIGHT: Image 2 (Draft)",
      w1 + gap + w2 * 0.5,
      headerH * 0.5,
    );

    ctx.fillStyle = "#d0d5dd";
    ctx.fillRect(w1 + Math.floor(gap / 2) - 1, headerH, 2, totalH - headerH);

    ctx.drawImage(im1, 0, headerH, w1, h1);
    ctx.drawImage(im2, w1 + gap, headerH, w2, h2);

    const pngBytes = canvas.toBuffer("image/png");
    return {
      image: { bytes: pngBytes, mime: "image/png" },
      merged: true,
    };
  } catch {
    return { image: imageList[0], merged: false };
  }
}

const DUAL_STITCH_PROMPT_NOTE =
  "\n[单图并排对照说明：因接口限制，图 1（左侧 LEFT：正交拉直实拍图）与图 2（右侧 RIGHT：当前识别豆稿与青色可疑框）已左右并排合成为同一张对照图，两侧 1-based 行列标尺完全一致，请左右比对输出补丁 JSON。]";

// Clean whatever a vision model said into the shape the client expects.
import { requireComplete } from "./scan-contract.mjs";
export function sanitizeVisionAnalysis(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    let text = raw.trim();
    // Tolerate Markdown code fences and prose around the JSON object.
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
    const extracted = parseFirstValidJsonObject(text);
    if (!extracted.found) {
      throw new Error("视觉模型返回了无法解析的内容");
    }
    parsed = extracted.value;
  }
  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  requireComplete(obj);
  if (obj.dominantColors?.length > 24 || obj.watermarkRegions?.length > 16)
    throw Error("分析列表过长");
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const cleanText = (v, max = 40) =>
    typeof v === "string"
      ? v
          .replace(/[<>]/g, "")
          .trim()
          .slice(0, max)
      : "";

  const cleanBox = (value) => {
    if (!Array.isArray(value) || value.length !== 4) return null;
    if (!value.every(finite)) return null;
    const box = value.map(clamp01);
    if (box[0] >= box[2] || box[1] >= box[3]) return null;
    return box;
  };

  const cleanDims = (value) => {
    if (!finite(value)) return null;
    return Math.max(4, Math.min(128, Math.round(value)));
  };

  const cleanColorCount = (value) => {
    if (!finite(value)) return null;
    return Math.max(2, Math.min(48, Math.round(value)));
  };

  const backgroundRaw =
    typeof obj.backgroundType === "string" ? obj.backgroundType : "";
  const backgroundType = [
    "pegboard",
    "grid_mat",
    "plain",
    "unknown",
  ].includes(backgroundRaw)
    ? backgroundRaw
    : "unknown";

  const castRaw =
    obj.lightingCast && typeof obj.lightingCast === "object"
      ? obj.lightingCast
      : obj.colorCast && typeof obj.colorCast === "object"
        ? obj.colorCast
        : null;
  const lightingCast =
    castRaw &&
    !Array.isArray(castRaw) &&
    (cleanText(castRaw.kind ?? castRaw.type, 32) ||
      finite(castRaw.aOffset) ||
      finite(castRaw.bOffset) ||
      cleanText(castRaw.note ?? castRaw.description, 80))
      ? {
          kind: cleanText(castRaw.kind ?? castRaw.type, 32) || "neutral",
        aOffset: finite(castRaw.aOffset)
          ? Math.max(-0.12, Math.min(0.12, castRaw.aOffset))
          : 0,
        bOffset: finite(castRaw.bOffset)
          ? Math.max(-0.12, Math.min(0.12, castRaw.bOffset))
          : 0,
        note: cleanText(castRaw.note ?? castRaw.description, 80),
      }
    : null;

  const colorsRaw = Array.isArray(obj.dominantColors) ? obj.dominantColors : [];
  const dominantColors = [];
  for (const item of colorsRaw.slice(0, 24)) {
    if (!item) continue;
    if (typeof item === "string") {
      const hex = /^#[0-9a-fA-F]{6}$/.test(item.trim())
        ? item.trim().toLowerCase()
        : null;
      if (hex) dominantColors.push({ name: "", hex, mardCode: null, weight: 1 });
      continue;
    }
    if (typeof item !== "object") continue;
    const hex =
      typeof item.hex === "string" && /^#[0-9a-fA-F]{6}$/.test(item.hex.trim())
        ? item.hex.trim().toLowerCase()
        : null;
    const rawCode =
      typeof item.mardCode === "string"
        ? item.mardCode.trim().toUpperCase()
        : "";
    const mardCode =
      rawCode && (!MARD_CODES.size || MARD_CODES.has(rawCode)) ? rawCode : null;
    if (!hex && !mardCode) continue;
    dominantColors.push({
      name: cleanText(item.name, 24),
      hex,
      mardCode,
      weight: finite(item.weight)
        ? Math.max(0, Math.min(1, item.weight))
        : 1,
    });
  }

  const waterRaw = Array.isArray(obj.watermarkRegions)
    ? obj.watermarkRegions
    : [];
  const watermarkRegions = [];
  for (const item of waterRaw.slice(0, 16)) {
    const box = cleanBox(item);
    if (box) watermarkRegions.push(box);
  }

  return {
    subjectBox: cleanBox(obj.subjectBox),
    estimatedCols: cleanDims(obj.estimatedCols ?? obj.cols),
    estimatedRows: cleanDims(obj.estimatedRows ?? obj.rows),
    estimatedColorCount: cleanColorCount(
      obj.estimatedColorCount ?? obj.colorCount,
    ),
    backgroundType,
    lightingCast,
    dominantColors,
    watermarkRegions,
    confidence: finite(obj.confidence) ? clamp01(obj.confidence) : 0,
  };
}

// A 2xx response without a decision is not a transport outage. Do not
// publish an intermediate local reconstruction as successful model work.
function invalidVisionResponse(cause) {
  return Object.assign(new Error("上游未返回视觉分析结果", { cause }), {
    code: "INVALID_VISION_RESPONSE",
  });
}
async function readVisionResponse(res) {
  const text = await readLimitedText(res);
  try {
    const result = JSON.parse(text);
    if (!result || typeof result !== "object") throw new Error("缺少响应正文");
    if(result.error||result.incomplete_details||result.choices?.some(c=>c.finish_reason!=null&&c.finish_reason!=="stop")||
      result.candidates?.some(c=>c.finishReason!=null&&c.finishReason!=="STOP")||
      result.status==="incomplete"||result.stop_reason==="max_tokens") throw Error("视觉响应不完整");
    return result;
  } catch (err) {
    throw invalidVisionResponse(err);
  }
}

// Sanitize VLM sparse coordinate patches into strict 1-based `{ col, row, mardCode }`
// entries within `[1..cols] x [1..rows]` and `MARD_CODES` (plus optional `allowedCodes`).
export function sanitizeVisionPatch(
  raw,
  { cols = 128, rows = 128, allowedCodes, patchLimit = 512, rejectConflicts = false } = {},
) {
  let parsed = raw;
  if (typeof raw === "string") {
    let text = raw.trim();
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    const extracted = parseFirstValidPatchPayload(text);
    if (!extracted.found) {
      throw new Error("视觉模型返回了无法解析的补丁内容");
    }
    parsed = extracted.value;
  }

  const maxCol =
    typeof cols === "number" && Number.isInteger(cols) && cols >= 4 && cols <= 128
      ? cols
      : 128;
  const maxRow =
    typeof rows === "number" && Number.isInteger(rows) && rows >= 4 && rows <= 128
      ? rows
      : 128;

  let allowedSet = null;
  if (Array.isArray(allowedCodes) && allowedCodes.length > 0) {
    const valid = allowedCodes
      .filter((c) => typeof c === "string")
      .map((c) => c.trim().toUpperCase())
      .filter((c) => !MARD_CODES.size || MARD_CODES.has(c));
    allowedSet = new Set(valid);
  }

  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : { patches: parsed };
  if (!Array.isArray(obj.patches)) throw new Error("缺少视觉补丁列表");
  const rawList = obj.patches;
  if (rejectConflicts) {
    requireComplete(obj);
    if (rawList.length > patchLimit) throw Error("补丁列表过长");
  }
  if (
    !rawList.length &&
    [obj.errors, obj.rejected, obj.error].some((v) =>
      Array.isArray(v) ? v.length : Boolean(v),
    )
  )
    throw new Error("上游拒绝了补丁，已保留原稿");
  const byCoord = new Map();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const { col, row } = item;
    if (
      !Number.isInteger(col) ||
      !Number.isInteger(row) ||
      col < 1 ||
      col > maxCol ||
      row < 1 ||
      row > maxRow
    ) {
      continue;
    }

    if (typeof item.mardCode !== "string") continue;
    const rawCode = item.mardCode.trim().toUpperCase();
    if (!rawCode) continue;
    const mardCode = rawCode === "EMPTY" ? null : rawCode;
    if (mardCode !== null) {
      if (MARD_CODES.size && !MARD_CODES.has(rawCode)) continue;
      if (allowedSet && !allowedSet.has(rawCode)) continue;
    }

    const key = `${col},${row}`;
    if (
      rejectConflicts &&
      byCoord.has(key) &&
      byCoord.get(key).mardCode !== mardCode
    )
      throw new Error("视觉补丁包含相互冲突的坐标");
    if (!byCoord.has(key) && byCoord.size >= 512) continue;
    byCoord.set(key, { col, row, mardCode });
  }

  if (rawList.length && !byCoord.size && rejectConflicts)
    throw new Error("视觉补丁没有有效坐标或色号");

  const note =
    typeof obj.note === "string"
      ? obj.note.replace(/[<>]/g, "").trim().slice(0, 80)
      : typeof obj.summary === "string"
        ? obj.summary.replace(/[<>]/g, "").trim().slice(0, 80)
        : "";

  return {
    patches: [...byCoord.values()],
    note,
  };
}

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

const QUOTA_EXHAUSTED_MSG =
  "该模型当前无可用额度（配额为 0、余额不足或未开通计费），并非点击过快；可改用「AI 视觉精校」或切换其他已开通服务商";
const RATE_LIMIT_MSG = "请求过于频繁触发限流，请稍后再试";
const ZERO_QUOTA_RE =
  /\b(?:quota_)?limit(?:_value)?"?\s*[:=]\s*"?0\b|insufficient_(?:quota|balance)|billing(?:_not_active|_hard_limit|\s+details)?|check your plan and billing|arrearage|余额不足|欠费|未开通计费|配额为\s*0/i;
const RATE_WINDOW_RE =
  /requests?\s*per\s*(?:minute|second|day)|requestsper(?:minute|second|day)|rate[_\s-]*limit|\brpm\b|\brps\b|\btpm\b/i;

async function upstreamFailure(res, { fallbackStatus = 502, apiKey } = {}) {
  const raw = await readLimitedText(res, ERROR_BODY_LIMIT).catch(() => "");
  const detail = redactSecrets(raw, apiKey ? [apiKey] : []);
  const status = res.status;
  let message;
  if (status === 401 || status === 403) {
    message = "认证失败或无权使用该模型";
  } else if (status === 404) {
    message = "未找到该模型或接口路径";
  } else if (status === 402) {
    message = QUOTA_EXHAUSTED_MSG;
  } else if (status === 429) {
    const isZeroQuota =
      ZERO_QUOTA_RE.test(detail) ||
      (/resource_exhausted|freetier/i.test(detail) &&
        !RATE_WINDOW_RE.test(detail));
    message = isZeroQuota ? QUOTA_EXHAUSTED_MSG : RATE_LIMIT_MSG;
  } else {
    message = "上游图像服务暂不可用";
  }
  const err = new Error(message);
  err.status = status === 429 || status === 402 ? status : fallbackStatus;
  return err;
}

function visionOnlyCapabilities() {
  return {
    visionAnalyze: true,
    imageGenerate: false,
    referenceImage: false,
    transparentBg: false,
    negativePrompt: false,
    mode: "vision_only",
  };
}

function createOpenAICompatibleAdapter({
  id,
  label,
  baseUrl,
  defaultModel,
  allowCustomModel = true,
  models,
  visionModels = [],
  defaultVisionModel,
  allowedImageHosts,
  sendRequest,
  visionOnly = false,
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
    if (visionOnly || !String(model || "").trim()) {
      return visionOnlyCapabilities();
    }
    const preset = models.find((m) => m.id === model);
    if (preset) {
      return {
        visionAnalyze: true,
        imageGenerate: true,
        referenceImage: !!preset.referenceImage,
        transparentBg: !!preset.transparentBg,
        negativePrompt: supportsNegativePrompt,
        mode: "sync",
      };
    }
    const lower = String(model || "").toLowerCase();
    return {
      visionAnalyze: true,
      imageGenerate: true,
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
    defaultVisionModel,
    allowCustomModel,
    visionOnly,
    models,
    visionModels,
    capabilities: resolveCapabilities,
    async analyze({ apiKey, model, prompt, image, images, request, signal, singleAttempt = false }) {
      const imageList =
        Array.isArray(images) && images.length > 0
          ? images
          : image
            ? [image]
            : [];
      const makeMessages = (imgs, textPrompt = prompt) => [
        {
          role: "user",
          content: [
            { type: "text", text: textPrompt },
            ...imgs.map((img) => ({
              type: "image_url",
              image_url: {
                url: `data:${img.mime};base64,${img.bytes.toString("base64")}`,
                detail: "high",
              },
            })),
          ],
        },
      ];
      const useThinkingControl =
        id === "DeepSeek" ||
        id === "Volcengine" ||
        /deepseek/i.test(String(model || ""));
      const send = ({ imgs, textPrompt = prompt, withJsonFormat, withThinking }) =>
        sendRequest(request, cleanBase + "/chat/completions", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages: makeMessages(imgs, textPrompt),
            ...(withJsonFormat
              ? { response_format: { type: "json_object" } }
              : {}),
            ...(withThinking ? { thinking: { type: "disabled" } } : {}),
            temperature: 0.1,
            max_tokens: 4096,
          }),
          redirect: "error",
          signal,
        });
      let res = await send({
        imgs: imageList,
        withJsonFormat: true,
        withThinking: useThinkingControl,
      });
      // Some OpenAI-compatible endpoints reject `response_format`, `thinking`,
      // or multi-image content arrays with HTTP 400. Retry cleanly in order.
      if (!singleAttempt && res.status === 400) {
        await res.body?.cancel();
        res = await send({
          imgs: imageList,
          withJsonFormat: false,
          withThinking: false,
        });
      }
      if (!singleAttempt && res.status === 400 && imageList.length > 1) {
        await res.body?.cancel();
        const fallback = await composeDualImageFallback(imageList);
        res = await send({
          imgs: fallback.image ? [fallback.image] : [imageList[0]],
          textPrompt: fallback.merged
            ? prompt + DUAL_STITCH_PROMPT_NOTE
            : prompt,
          withJsonFormat: false,
          withThinking: false,
        });
      }
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
      }
      const doc = await readVisionResponse(res);
      const content = doc?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) return content;
      if (Array.isArray(content)) {
        const text = content
          .map((p) => (typeof p === "string" ? p : (p?.text ?? "")))
          .join("");
        if (text.trim()) return text;
      }
      throw invalidVisionResponse();
    },
    async probe({ apiKey, model, visionModel, request, signal }) {
      const probeModel = model || visionModel;
      if (probeMode !== "models_list" && !validModelId(probeModel)) {
        const err = new Error("缺少可用的模型 ID");
        err.status = 400;
        throw err;
      }
      const probePath =
        probeMode === "models_list"
          ? "/models"
          : "/models/" + encodeURIComponent(probeModel);
      const res = await sendRequest(request, cleanBase + probePath, {
        method: "GET",
        headers: { Authorization: "Bearer " + apiKey },
        redirect: "error",
        signal,
      });
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 400, apiKey });
      }
      await readLimitedText(res, PROBE_LIMIT);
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
      if (visionOnly || !String(model || "").trim() || !caps.imageGenerate) {
        const err = new Error(
          "当前服务仅支持视觉分析，未启用图像重绘模型；如需 AI 修图请切换支持生图的模型",
        );
        err.status = 400;
        throw err;
      }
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
        res = await sendRequest(request, cleanBase + "/images/generations", {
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
        res = await sendRequest(request, cleanBase + "/images/edits", {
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
        res = await sendRequest(request, cleanBase + "/images/generations", {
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
        throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
      }
      const doc = await readLimitedJson(res, IMAGE_JSON_LIMIT);
      return extractOpenAIStyleImage(doc, {
        request: (url, init) => sendRequest(request, url, init),
        signal,
        allowedHostSuffixes: allowedImageHosts,
        allowTinyTestStub,
      });
    },
  };
}

function createGeminiAdapter(sendRequest) {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const visionModels = [
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash（视觉分析）" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro（视觉分析）" },
  ];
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
    if (!String(model || "").trim()) return visionOnlyCapabilities();
    const preset = models.find((m) => m.id === model);
    if (preset) {
      return {
        visionAnalyze: true,
        imageGenerate: true,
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
      visionAnalyze: true,
      imageGenerate: true,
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
    defaultVisionModel: visionModels[0].id,
    allowCustomModel: true,
    visionOnly: false,
    models,
    visionModels,
    capabilities: resolveCapabilities,
    async analyze({ apiKey, model, prompt, image, images, request, signal, singleAttempt = false }) {
      const imageList =
        Array.isArray(images) && images.length > 0
          ? images
          : image
            ? [image]
            : [];
      const res = await sendRequest(request,
        `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { text: prompt },
                  ...imageList.map((img) => ({
                    inlineData: {
                      mimeType: img.mime,
                      data: img.bytes.toString("base64"),
                    },
                  })),
                ],
              },
            ],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.1,
            },
          }),
          redirect: "error",
          signal,
        },
      );
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
      }
      const doc = await readVisionResponse(res);
      const outParts = doc?.candidates?.[0]?.content?.parts;
      const text = Array.isArray(outParts)
        ? outParts.map((p) => p?.text ?? "").join("")
        : "";
      if (!text.trim()) throw invalidVisionResponse();
      return text;
    },
    async probe({ apiKey, model, visionModel, request, signal }) {
      const probeModel = model || visionModel;
      if (!validModelId(probeModel)) {
        const err = new Error("缺少可用的模型 ID");
        err.status = 400;
        throw err;
      }
      const res = await sendRequest(request,
        `${baseUrl}/models/${encodeURIComponent(probeModel)}`,
        {
          method: "GET",
          // Pass API key strictly via header so URLs never leak credentials in logs.
          headers: { "x-goog-api-key": apiKey },
          redirect: "error",
          signal,
        },
      );
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 400, apiKey });
      }
      await readLimitedText(res, PROBE_LIMIT);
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
      if (!String(model || "").trim() || !caps.imageGenerate) {
        const err = new Error(
          "当前服务仅支持视觉分析，未启用图像重绘模型；如需 AI 修图请切换支持生图的模型",
        );
        err.status = 400;
        throw err;
      }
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
        const res = await sendRequest(request,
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
          throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
        }
        const doc = await readLimitedJson(res, IMAGE_JSON_LIMIT);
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
      const res = await sendRequest(request,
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
        throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
      }
      const doc = await readLimitedJson(res, IMAGE_JSON_LIMIT);
      const outParts = doc?.candidates?.[0]?.content?.parts;
      const imgPart = Array.isArray(outParts)
        ? outParts.find((p) => p?.inlineData?.data)
        : null;
      if (!imgPart) throw new Error("未收到可用的图片");
      return parseBase64Field(imgPart.inlineData.data, { allowTinyTestStub });
    },
  };
}

function createDashScopeAdapter(sendRequest, { pollIntervalMs = 1500, maxPolls = 35 } = {}) {
  const apiBase = "https://dashscope.aliyuncs.com/api/v1";
  const compatBase = "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const compatModelsUrl = `${compatBase}/models`;
  const allowedImageHosts = ["aliyuncs.com", "alicdn.com"];
  const visionModels = [
    { id: "qwen3.7-plus", label: "Qwen3.7 Plus（均衡推荐 · 视觉分析）" },
    { id: "qwen4-max", label: "Qwen4 Max（旗舰高清 · 视觉分析）" },
    { id: "qwen3.8-flash", label: "Qwen3.8 Flash（极速低成本 · 视觉分析）" },
    { id: "qwen3-vl-plus", label: "Qwen3-VL Plus（视觉专精）" },
  ];
  const models = [
    {
      id: "qwen-image-3.0",
      label: "千问图像 3.0（支持参考图精修）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "qwen-image-3.0-pro",
      label: "千问图像 3.0 Pro（旗舰高保真改绘）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "qwen-image-2.1-turbo",
      label: "千问图像 2.1 Turbo（高性价比改绘）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "wan2.7-image",
      label: "万相 2.7（支持参考图改绘）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "wan2.7-image-pro",
      label: "万相 2.7 Pro（专业版改绘）",
      referenceImage: true,
      transparentBg: false,
    },
    {
      id: "z-image-turbo",
      label: "Z-Image Turbo（极速纯文生图）",
      referenceImage: false,
      transparentBg: false,
    },
  ];

  function resolveCapabilities(model) {
    const m = String(model || "").trim();
    if (!m) return visionOnlyCapabilities();
    const lower = m.toLowerCase();
    const preset = models.find((item) => item.id.toLowerCase() === lower);
    return {
      visionAnalyze: true,
      imageGenerate: true,
      referenceImage:
        preset?.referenceImage !== false &&
        !/^(?:z-image|(?:wanx?|wan)\d*(?:\.\d+)?-t2i)/i.test(m),
      transparentBg: false,
      negativePrompt: /^(?:qwen-image-3\.|wan2\.[12]-t2i|wanx)/i.test(m),
      mode: /^(?:wanx?|wan)2\.[012]-t2i/i.test(m) ? "async_poll" : "sync",
    };
  }

  function syncParameters(model, negativePrompt) {
    if (/^z-image/i.test(model)) {
      return { prompt_extend: false, size: "1024*1024" };
    }
    const parameters = { n: 1, watermark: false };
    if (/^qwen-image-/i.test(model)) {
      parameters.prompt_extend = false;
      if (/^qwen-image-3\./i.test(model) && negativePrompt) {
        parameters.negative_prompt = negativePrompt;
      }
    } else if (/^wan2\.7-image/i.test(model)) {
      parameters.size = "2K";
    }
    return parameters;
  }

  async function downloadImage(url, { request, signal, allowTinyTestStub }) {
    if (typeof url !== "string" || !url)
      throw new Error("未收到可用的图片地址");
    const bytes = await safeFetchImageBytes(url, {
      request: (u, init) => sendRequest(request, u, init),
      signal,
      allowedHostSuffixes: allowedImageHosts,
    });
    return normalizeImageOutput(bytes, { allowTinyTestStub });
  }

  const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      function finish() {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        if (signal?.aborted) reject(new Error("aborted"));
        else resolve();
      }
      const timer = setTimeout(finish, ms);
      signal?.addEventListener("abort", finish, { once: true });
    });

  return {
    id: "DashScope",
    label: "阿里百炼（千问图像 / 万相 / Qwen）",
    defaultModel: models[0].id,
    defaultVisionModel: visionModels[0].id,
    allowCustomModel: true,
    visionOnly: false,
    models,
    visionModels,
    capabilities: resolveCapabilities,
    async probe({ apiKey, request, signal }) {
      const res = await sendRequest(request, compatModelsUrl, {
        method: "GET",
        headers: { Authorization: "Bearer " + apiKey },
        redirect: "error",
        signal,
      });
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 400, apiKey });
      }
      await readLimitedText(res, PROBE_LIMIT);
    },
    async analyze({ apiKey, model, prompt, image, images, request, signal, singleAttempt = false }) {
      const imageList =
        Array.isArray(images) && images.length > 0
          ? images
          : image
            ? [image]
            : [];
      const makeMessages = (imgs, textPrompt = prompt) => [
        {
          role: "user",
          content: [
            { type: "text", text: textPrompt },
            ...imgs.map((img) => ({
              type: "image_url",
              image_url: {
                url: `data:${img.mime};base64,${img.bytes.toString("base64")}`,
                detail: "high",
              },
            })),
          ],
        },
      ];
      const modelId = String(model || "");
      const thinkingControl = /deepseek/i.test(modelId)
        ? { thinking: { type: "disabled" } }
        : /qwen/i.test(modelId)
          ? { enable_thinking: false }
          : {};
      const send = (imgs, options = {}, textPrompt = prompt) =>
        sendRequest(request, `${compatBase}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages: makeMessages(imgs, textPrompt),
            ...options,
            temperature: 0.1,
            max_tokens: 4096,
          }),
          redirect: "error",
          signal,
        });
      let res = await send(imageList, {
        response_format: { type: "json_object" },
        ...thinkingControl,
      });
      if (!singleAttempt && res.status === 400) {
        await res.body?.cancel();
        res = await send(imageList);
      }
      if (!singleAttempt && res.status === 400 && imageList.length > 1) {
        await res.body?.cancel();
        const fallback = await composeDualImageFallback(imageList);
        res = await send(
          fallback.image ? [fallback.image] : [imageList[0]],
          {},
          fallback.merged ? prompt + DUAL_STITCH_PROMPT_NOTE : prompt,
        );
      }
      if (!res.ok) {
        throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
      }
      const doc = await readVisionResponse(res);
      const content = doc?.choices?.[0]?.message?.content;
      if (typeof content === "string" && content.trim()) return content;
      if (Array.isArray(content)) {
        const text = content
          .map((p) => (typeof p === "string" ? p : (p?.text ?? "")))
          .join("");
        if (text.trim()) return text;
      }
      throw invalidVisionResponse();
    },
    async submitTask({
      apiKey,
      model,
      prompt,
      negativePrompt,
      request,
      signal,
    }) {
      const cleanNeg =
        typeof negativePrompt === "string" && negativePrompt.trim()
          ? negativePrompt.trim()
          : "";
      const submitRes = await sendRequest(request,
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
              ...(cleanNeg ? { negative_prompt: cleanNeg } : {}),
            },
          }),
          redirect: "error",
          signal,
        },
      );
      if (!submitRes.ok) {
        throw await upstreamFailure(submitRes, { fallbackStatus: 502, apiKey });
      }
      const submitDoc = await readLimitedJson(submitRes);
      const taskId = submitDoc?.output?.task_id;
      if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(taskId))
        throw new Error("未收到有效的异步任务号");
      return taskId;
    },
    async pollTask({ apiKey, taskId, request, signal, allowTinyTestStub = false }) {
      const pollRes = await sendRequest(request,
        `${apiBase}/tasks/${encodeURIComponent(taskId)}`,
        {
          method: "GET",
          headers: { Authorization: "Bearer " + apiKey },
          redirect: "error",
          signal,
        },
      );
      if (!pollRes.ok) {
        throw await upstreamFailure(pollRes, { fallbackStatus: 502, apiKey });
      }
      const doc = await readLimitedJson(pollRes);
      const status = doc?.output?.task_status;
      if (status === "SUCCEEDED") {
        const url = doc?.output?.results?.[0]?.url;
        return {
          done: true,
          image: await downloadImage(url, { request, signal, allowTinyTestStub }),
        };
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
      allowTinyTestStub = false,
    }) {
      const caps = resolveCapabilities(model);
      if (!caps.imageGenerate) {
        const err = new Error(
          "当前服务仅支持视觉分析，未启用图像重绘模型；如需 AI 修图请切换支持生图的模型",
        );
        err.status = 400;
        throw err;
      }
      if (reference && !caps.referenceImage) {
        const err = new Error(
          "当前所选百炼模型仅支持文字生图，请切换千问图像 3.0 或万相 2.7 等支持参考图修图的模型",
        );
        err.status = 400;
        throw err;
      }
      const m = model.trim();
      const cleanNeg =
        typeof negativePrompt === "string" && negativePrompt.trim()
          ? negativePrompt.trim()
          : "";
      const negative = caps.negativePrompt && cleanNeg ? cleanNeg : undefined;
      if (caps.mode === "sync") {
        const content = [];
        if (reference) {
          content.push({
            image: `data:${reference.mime};base64,${reference.bytes.toString("base64")}`,
          });
        }
        content.push({ text: prompt });
        const res = await sendRequest(
          request,
          `${apiBase}/services/aigc/multimodal-generation/generation`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: m,
              input: { messages: [{ role: "user", content }] },
              parameters: syncParameters(m, negative),
            }),
            redirect: "error",
            signal,
          },
        );
        if (!res.ok) {
          throw await upstreamFailure(res, { fallbackStatus: 502, apiKey });
        }
        const doc = await readLimitedJson(res, IMAGE_JSON_LIMIT);
        const parts = doc?.output?.choices?.[0]?.message?.content;
        const image = Array.isArray(parts)
          ? parts.find((item) => typeof item?.image === "string" && item.image)
          : null;
        const url = image?.image ?? doc?.output?.results?.[0]?.url;
        return downloadImage(url, { request, signal, allowTinyTestStub });
      }
      const taskId = await this.submitTask({
        apiKey,
        model: m,
        prompt,
        negativePrompt: negative,
        request,
        signal,
      });
      for (let i = 0; i < maxPolls; i++) {
        if (pollIntervalMs > 0) await sleep(pollIntervalMs, signal);
        const step = await this.pollTask({
          apiKey,
          taskId,
          request,
          signal,
          allowTinyTestStub,
        });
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
  lookup,
  transport,
  proxyUrl,
  noProxy,
  connectTls,
} = {}) {
  const network = { lookup, transport, proxyUrl, noProxy, connectTls };
  // Share the controlled transport across dev middleware and platform workers.
  // Protocol tests can substitute fetch, except for operator-defined gateways.
  const controlled = (url, init) => publicHttpsRequest(url, init, network);
  const sendRequest = (request, url, init) =>
    request && request !== fetch ? request(url, init) : controlled(url, init);
  const providers = [
    createOpenAICompatibleAdapter({
      sendRequest,
      id: "OpenAI",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-image-1",
      defaultVisionModel: "gpt-4o-mini",
      allowCustomModel: true,
      visionModels: [
        { id: "gpt-4o-mini", label: "GPT-4o mini（视觉分析）" },
        { id: "gpt-4o", label: "GPT-4o（视觉分析）" },
      ],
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
    createGeminiAdapter(sendRequest),
    createOpenAICompatibleAdapter({
      sendRequest,
      id: "DeepSeek",
      label: "DeepSeek 官方（V4.1-Flash 视觉分析）",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "",
      defaultVisionModel: "deepseek-flash",
      allowCustomModel: true,
      visionOnly: true,
      visionModels: [
        {
          id: "deepseek-flash",
          label: "DeepSeek V4.1 Flash（官方多模态视觉）",
        },
        {
          id: "deepseek-v4-flash",
          label: "DeepSeek V4 Flash（兼容别名）",
        },
      ],
      // DeepSeek official exposes /models and /chat/completions only; there is
      // no image generation endpoint, so `visionOnly` hides Stage B entirely.
      allowedImageHosts: [],
      probeMode: "models_list",
      models: [],
    }),
    createOpenAICompatibleAdapter({
      sendRequest,
      id: "Volcengine",
      label: "火山方舟（豆包 Seedream / SeedEdit）",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      defaultModel: "doubao-seededit-3-0-i2i-250628",
      defaultVisionModel: "deepseek-v4-1-flash-261214",
      allowCustomModel: true,
      visionModels: [
        {
          id: "deepseek-v4-1-flash-261214",
          label: "DeepSeek V4.1 Flash（视觉分析，首推预设）",
        },
        {
          id: "doubao-seed-1-6-vision-250815",
          label: "豆包 Seed 1.6 视觉（视觉分析）",
        },
        {
          id: "doubao-1-5-vision-pro-32k-250115",
          label: "豆包视觉 Pro（视觉分析，可填 ep- 接入点）",
        },
      ],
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
    createDashScopeAdapter(sendRequest, dashscopeOptions),
    createOpenAICompatibleAdapter({
      sendRequest,
      id: "SiliconFlow",
      label: "SiliconFlow（Kolors / FLUX）",
      baseUrl: "https://api.siliconflow.cn/v1",
      defaultModel: "Kwai-Kolors/Kolors",
      defaultVisionModel: "Qwen/Qwen2.5-VL-72B-Instruct",
      allowCustomModel: true,
      visionModels: [
        {
          id: "Qwen/Qwen2.5-VL-72B-Instruct",
          label: "Qwen2.5-VL 72B（视觉分析）",
        },
      ],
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
            sendRequest: (_request, url, init) => controlled(url, init),
            baseUrl: validCustom.href.replace(/\/$/, ""),
            defaultModel: "gpt-image-1",
            defaultVisionModel: "gpt-4o-mini",
            allowCustomModel: true,
            visionModels: [
              { id: "gpt-4o-mini", label: "GPT-4o mini（视觉分析）" },
            ],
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
        visionOnly: p.visionOnly === true,
        defaultModel: p.defaultModel,
        defaultVisionModel: p.defaultVisionModel ?? null,
        allowCustomModel: p.allowCustomModel,
        models: p.models,
        visionModels: p.visionModels ?? [],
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
