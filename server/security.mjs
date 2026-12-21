import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";

const BLOCKED_HOST_SUFFIXES = [
  "localhost",
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];

function ipv4Octets(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

// Block loopback, RFC1918 private, link-local, cloud metadata (169.254.169.254 &
// Alibaba Cloud 100.100.100.200 in 100.64.0.0/10), multicast, and IPv6 equivalents.
export function isBlockedIp(rawIp) {
  if (typeof rawIp !== "string" || !rawIp) return true;
  const ip = rawIp.trim().toLowerCase();
  const ver = isIP(ip);
  if (ver === 4) {
    const o = ipv4Octets(ip);
    if (!o) return true;
    const [a, b] = o;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ver === 6) {
    if (
      ip === "::" ||
      ip === "::1" ||
      ip === "0:0:0:0:0:0:0:1" ||
      ip === "0:0:0:0:0:0:0:0"
    )
      return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7 ULA
    if (/^fe[89ab]/.test(ip)) return true; // fe80::/10 link-local
    if (ip.startsWith("ff")) return true; // multicast
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice(7);
      if (isIP(tail) === 4) return isBlockedIp(tail);
      const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16),
          lo = parseInt(hexMatch[2], 16);
        const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedIp(v4);
      }
      return true;
    }
    return false;
  }
  return true;
}

export function assertSafeHttpsUrl(rawUrl, { allowedHostSuffixes } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    throw new Error("无效的上游地址");
  }
  if (u.protocol !== "https:" || u.username || u.password || u.hash)
    throw new Error("上游地址必须为无凭据的 HTTPS 链接");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("上游主机名无效");
  if (
    BLOCKED_HOST_SUFFIXES.some((s) =>
      s.startsWith(".") ? host.endsWith(s) : host === s,
    )
  ) {
    throw new Error("禁止访问内网或本地主机名");
  }
  if (isIP(host) !== 0 && isBlockedIp(host)) {
    throw new Error("禁止访问私有或保留网段 IP");
  }
  if (Array.isArray(allowedHostSuffixes) && allowedHostSuffixes.length > 0) {
    const matched = allowedHostSuffixes.some((suffix) => {
      const clean = suffix.replace(/^\./, "").toLowerCase();
      return host === clean || host.endsWith("." + clean);
    });
    if (!matched) throw new Error("图片下载地址不在受信任厂商域名白名单内");
  }
  return u;
}

export async function verifyHostPublicDns(hostname, resolveFn = lookup) {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(clean) !== 0) {
    if (isBlockedIp(clean)) throw new Error("禁止访问私有或元数据 IP");
    return;
  }
  const records = await resolveFn(clean, { all: true });
  if (!Array.isArray(records) || records.length === 0)
    throw new Error("无法解析上游域名");
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error("检测到 DNS 解析指向内网或保留地址，已拦截");
    }
  }
}

export async function safeFetchImageBytes(
  rawUrl,
  {
    request = fetch,
    allowedHostSuffixes = [],
    signal,
    maxBytes = 16 * 1024 * 1024,
    checkDns = request === fetch,
    resolveFn = lookup,
  } = {},
) {
  const u = assertSafeHttpsUrl(rawUrl, { allowedHostSuffixes });
  if (checkDns) await verifyHostPublicDns(u.hostname, resolveFn);
  const res = await request(u.href, {
    method: "GET",
    redirect: "error",
    headers: { Accept: "image/png,image/jpeg,image/webp" },
    signal,
  });
  if (!res.ok) throw new Error("拉取生成图片失败");
  const lenHeader = Number(res.headers.get("content-length") || 0);
  if (lenHeader > maxBytes) throw new Error("生成图片体积超出安全上限");
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error("生成图片体积超出安全上限");
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("生成图片体积超出安全上限");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

// Inspect PNG / JPEG / WebP binary headers without full pixel decompression.
// Blocks SVG/HTML XSS smuggling and decompression pixel bombs (> maxDim or > maxPixels).
export function inspectImageBytes(
  input,
  { maxDim = 4096, maxPixels = 16_777_216 } = {},
) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) return { ok: false, reason: "空图像数据" };

  // Block XML / HTML / SVG script payloads immediately even if tiny.
  const headStr = buf
    .subarray(0, Math.min(64, buf.length))
    .toString("utf8")
    .trimStart()
    .toLowerCase();
  if (
    headStr.startsWith("<") ||
    headStr.includes("<svg") ||
    headStr.includes("<script") ||
    headStr.includes("<!doctype") ||
    headStr.includes("<html")
  ) {
    return { ok: false, reason: "不允许使用 SVG 或网页标记图像" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = buf.readUInt32BE(16),
      height = buf.readUInt32BE(20);
    return checkDims("image/png", width, height, maxDim, maxPixels);
  }

  // JPEG: FF D8 FF ... SOFn marker
  if (
    buf.length >= 4 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    let pos = 2;
    while (pos + 4 <= buf.length) {
      if (buf[pos] !== 0xff) {
        pos++;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos++;
      if (pos >= buf.length) break;
      const marker = buf[pos++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(pos + 3),
          width = buf.readUInt16BE(pos + 5);
        return checkDims("image/jpeg", width, height, maxDim, maxPixels);
      }
      pos += segLen;
    }
    return { ok: false, reason: "JPEG 头部损坏或缺少尺寸信息" };
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (
      chunk === "VP8 " &&
      buf[23] === 0x9d &&
      buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      const width = buf.readUInt16LE(26) & 0x3fff,
        height = buf.readUInt16LE(28) & 0x3fff;
      return checkDims("image/webp", width, height, maxDim, maxPixels);
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1,
        height = ((bits >>> 14) & 0x3fff) + 1;
      return checkDims("image/webp", width, height, maxDim, maxPixels);
    }
    if (chunk === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return checkDims("image/webp", width, height, maxDim, maxPixels);
    }
    return { ok: false, reason: "WebP 头部损坏或无法识别帧尺寸" };
  }

  return { ok: false, reason: "仅支持有效的 PNG、JPEG 或 WebP 位图" };
}

function checkDims(mime, width, height, maxDim, maxPixels) {
  if (!width || !height || width < 1 || height < 1)
    return { ok: false, reason: "图像尺寸无效" };
  if (width > maxDim || height > maxDim || width * height > maxPixels)
    return {
      ok: false,
      reason: `图像分辨率超出安全上限（最大 ${maxDim}×${maxDim}）`,
    };
  return { ok: true, mime, width, height };
}

export function redactSecrets(message, secrets = []) {
  let out = String(message || "请求失败");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 4) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(sk|rk|pk|ak|ep)-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, "[REDACTED]");
  return out;
}

export function safeTokenEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8"),
    bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

// Sliding-window rate limiter + active concurrency guard per key.
export class SlidingRateGuard {
  constructor({ windowMs = 60_000, maxRequests = 20, maxConcurrent = 2 } = {}) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxConcurrent = maxConcurrent;
    this.buckets = new Map();
  }

  acquire(key, now = Date.now()) {
    let entry = this.buckets.get(key);
    if (!entry) {
      entry = { hits: [], active: 0 };
      this.buckets.set(key, entry);
    }
    const cutoff = now - this.windowMs;
    entry.hits = entry.hits.filter((t) => t > cutoff);
    if (entry.active >= this.maxConcurrent) {
      return { ok: false, reason: "当前有生成任务正在进行，请稍候再试" };
    }
    if (entry.hits.length >= this.maxRequests) {
      return { ok: false, reason: "请求过于频繁，请稍后再试" };
    }
    entry.hits.push(now);
    entry.active++;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          entry.active = Math.max(0, entry.active - 1);
        }
      },
    };
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [k, entry] of this.buckets) {
      entry.hits = entry.hits.filter((t) => t > cutoff);
      if (entry.hits.length === 0 && entry.active === 0) this.buckets.delete(k);
    }
  }
}
