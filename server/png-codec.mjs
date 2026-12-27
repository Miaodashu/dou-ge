// Zero-dependency PNG 8/16-bit encoder & decoder built purely on Node's native
// `node:zlib`, with optional `@napi-rs/canvas` upgrade for JPEG/WebP in dev/CI.
import { deflateSync, inflateSync } from "node:zlib";
import { inspectImageBytes } from "./security.mjs";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_COMPRESSED_IDAT_BYTES = 24 * 1024 * 1024;

// ISO/IEC 15948 §11.2.2 legal (colorType -> allowed bitDepths) matrix.
const VALID_PNG_BIT_DEPTHS = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, "ascii");
  const out = Buffer.allocUnsafe(12 + dataBuf.length);
  out.writeUInt32BE(dataBuf.length, 0);
  typeBuf.copy(out, 4);
  dataBuf.copy(out, 8);
  const crcInput = out.subarray(4, 8 + dataBuf.length);
  out.writeUInt32BE(crc32(crcInput), 8 + dataBuf.length);
  return out;
}

export function encodePngRgba(rgba, width, height) {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (!(w > 0) || !(h > 0) || !rgba || rgba.length < w * h * 4) {
    throw new Error("无效的 RGBA 图像尺寸");
  }
  const stride = w * 4;
  const raw = Buffer.allocUnsafe(h * (1 + stride));
  const src = Buffer.from(rgba.buffer, rgba.byteOffset, w * h * 4);
  for (let y = 0; y < h; y++) {
    const dstRow = y * (1 + stride);
    raw[dstRow] = 0; // Filter 0 (None)
    src.copy(raw, dstRow + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // non-interlaced

  const idatData = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idatData),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(
  input,
  { maxDim = 4096, maxPixels = 16_777_216 } = {},
) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const check = inspectImageBytes(buf, { maxDim, maxPixels });
  if (!check.ok || check.mime !== "image/png") {
    throw new Error(check.reason || "不是有效的 PNG 图像");
  }

  let pos = 8;
  let seenIhdr = false;
  let seenIend = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  let idatTotalBytes = 0;
  const idatParts = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) {
      throw new Error("PNG 数据块截断");
    }
    if (pos === 8 && (type !== "IHDR" || len !== 13)) {
      throw new Error("PNG 首块必须为 13 字节标准 IHDR 头");
    }
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (seenIhdr) {
        throw new Error("PNG 含重复或乱序 IHDR 头");
      }
      if (len !== 13) throw new Error("IHDR 长度无效");
      seenIhdr = true;
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      const compression = chunkData[10];
      const filterMethod = chunkData[11];
      interlace = chunkData[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error("PNG 压缩或滤波方法不符合规范");
      }
    } else if (type === "PLTE") {
      if (!seenIhdr) throw new Error("PNG PLTE 出现在 IHDR 之前");
      plte = chunkData;
    } else if (type === "tRNS") {
      if (!seenIhdr) throw new Error("PNG tRNS 出现在 IHDR 之前");
      trns = chunkData;
    } else if (type === "IDAT") {
      if (!seenIhdr) throw new Error("PNG IDAT 出现在 IHDR 之前");
      idatTotalBytes += len;
      if (idatTotalBytes > MAX_COMPRESSED_IDAT_BYTES) {
        throw new Error("PNG 压缩数据体积超出安全上限");
      }
      idatParts.push(chunkData);
    } else if (type === "IEND") {
      if (len !== 0) throw new Error("PNG IEND 块长度无效");
      seenIend = true;
      pos = dataEnd + 4;
      break;
    }
    pos = dataEnd + 4;
  }

  if (!seenIend) {
    throw new Error("PNG 数据截断或缺少 IEND 结束块");
  }
  if (!seenIhdr || !width || !height || idatParts.length === 0) {
    throw new Error("PNG 缺少图像像素块");
  }
  if (
    width < 1 ||
    height < 1 ||
    width > maxDim ||
    height > maxDim ||
    width * height > maxPixels
  ) {
    throw new Error(`图像分辨率超出安全上限（最大 ${maxDim}×${maxDim}）`);
  }
  if (interlace !== 0) {
    throw new Error("暂不支持隔行扫描 PNG");
  }

  const allowedDepths = VALID_PNG_BIT_DEPTHS[colorType];
  if (!allowedDepths || !allowedDepths.includes(bitDepth)) {
    throw new Error("不支持或非法的 PNG 色彩类型与位深组合");
  }
  if (
    colorType === 3 &&
    (!plte || plte.length < 3 || plte.length % 3 !== 0)
  ) {
    throw new Error("索引色 PNG 缺少有效调色板 PLTE");
  }

  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : 4;

  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const expectedInflated = height * (1 + rowBytes);
  const inflated = inflateSync(Buffer.concat(idatParts), {
    maxOutputLength: expectedInflated + 4096,
  });
  if (inflated.length < expectedInflated) {
    throw new Error("PNG 解压像素长度不足");
  }

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcOff = y * (1 + rowBytes);
    const filter = inflated[srcOff];
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const rawByte = inflated[srcOff + 1 + x];
      const a = x >= bpp ? recon[rowStart + x - bpp] : 0;
      const b = y > 0 ? recon[prevStart + x] : 0;
      const c = y > 0 && x >= bpp ? recon[prevStart + x - bpp] : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error("未知的 PNG 滤波类型");
      recon[rowStart + x] = val;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  const readSubByteSample = (rowOff, x) => {
    const bitPos = x * bitDepth;
    const byteVal = recon[rowOff + (bitPos >> 3)];
    const shift = 8 - bitDepth - (bitPos & 7);
    const mask = (1 << bitDepth) - 1;
    return (byteVal >> shift) & mask;
  };
  const scaleBitSample = (v) => {
    if (bitDepth === 8) return v;
    if (bitDepth === 4) return v * 17;
    if (bitDepth === 2) return v * 85;
    if (bitDepth === 1) return v * 255;
    return v;
  };

  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        if (bitDepth === 16) {
          const s = rowOff + x * 8;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s + 2];
          rgba[dst + 2] = recon[s + 4];
          rgba[dst + 3] = recon[s + 6];
        } else {
          const s = rowOff + x * 4;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s + 1];
          rgba[dst + 2] = recon[s + 2];
          rgba[dst + 3] = recon[s + 3];
        }
      } else if (colorType === 2) {
        if (bitDepth === 16) {
          const s = rowOff + x * 6;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s + 2];
          rgba[dst + 2] = recon[s + 4];
          rgba[dst + 3] = 255;
        } else {
          const s = rowOff + x * 3;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s + 1];
          rgba[dst + 2] = recon[s + 2];
          rgba[dst + 3] = 255;
        }
      } else if (colorType === 3) {
        if (!plte) throw new Error("索引色 PNG 缺少调色板 PLTE");
        const idx = bitDepth === 8 ? recon[rowOff + x] : readSubByteSample(rowOff, x);
        const pOff = idx * 3;
        rgba[dst] = plte[pOff] ?? 0;
        rgba[dst + 1] = plte[pOff + 1] ?? 0;
        rgba[dst + 2] = plte[pOff + 2] ?? 0;
        rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 0) {
        const g =
          bitDepth === 16
            ? recon[rowOff + x * 2]
            : bitDepth === 8
              ? recon[rowOff + x]
              : scaleBitSample(readSubByteSample(rowOff, x));
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = 255;
      } else if (colorType === 4) {
        if (bitDepth === 16) {
          const s = rowOff + x * 4;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s];
          rgba[dst + 2] = recon[s];
          rgba[dst + 3] = recon[s + 2];
        } else {
          const s = rowOff + x * 2;
          rgba[dst] = recon[s];
          rgba[dst + 1] = recon[s];
          rgba[dst + 2] = recon[s];
          rgba[dst + 3] = recon[s + 1];
        }
      }
    }
  }

  return { rgba, width, height };
}

let cachedCanvasLib = undefined;
async function loadOptionalCanvas() {
  if (cachedCanvasLib !== undefined) return cachedCanvasLib;
  try {
    cachedCanvasLib = await import("@napi-rs/canvas");
  } catch {
    cachedCanvasLib = null;
  }
  return cachedCanvasLib;
}

export async function decodeImageBytesRgba(
  bytes,
  mime,
  { forceNoCanvas = false, canvasLoader = loadOptionalCanvas } = {},
) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const check = inspectImageBytes(buf);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }
  const actualMime = check.mime || mime;
  let pngErrMsg = null;
  if (actualMime === "image/png") {
    try {
      const out = decodePngRgba(buf);
      return { ok: true, ...out, mime: "image/png" };
    } catch (err) {
      pngErrMsg = err instanceof Error ? err.message : "PNG 解码失败";
      if (forceNoCanvas || !pngErrMsg.includes("隔行扫描")) {
        return { ok: false, reason: pngErrMsg };
      }
    }
  }
  if (!forceNoCanvas) {
    const lib = await canvasLoader();
    if (lib?.createCanvas && lib?.loadImage) {
      try {
        const img = await lib.loadImage(buf);
        const canvas = lib.createCanvas(img.width, img.height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, img.width, img.height).data;
        return {
          ok: true,
          rgba: new Uint8ClampedArray(data),
          width: img.width,
          height: img.height,
          mime: actualMime,
        };
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : pngErrMsg || "位图解码失败",
        };
      }
    }
  }
  return {
    ok: false,
    reason: pngErrMsg || "UNSUPPORTED_FORMAT_WITHOUT_CANVAS",
  };
}

// Pure zero-dependency side-by-side PNG stitcher used when `@napi-rs/canvas`
// is unavailable in production and an upstream VLM endpoint rejects 2-image arrays.
export function stitchDualPngBuffers(buf1, buf2) {
  const im1 = decodePngRgba(buf1);
  const im2 = decodePngRgba(buf2);
  const gap = 16;
  const headerH = 20;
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
  const out = new Uint8ClampedArray(totalW * totalH * 4).fill(255);

  for (let y = 0; y < headerH; y++) {
    for (let x = 0; x < totalW; x++) {
      const o = (y * totalW + x) * 4;
      out[o] = 29;
      out[o + 1] = 41;
      out[o + 2] = 57;
      out[o + 3] = 255;
    }
  }
  const blitScaled = (src, sw, sh, dstX, dstY, dw, dh) => {
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / dw));
        const si = (sy * sw + sx) * 4;
        const di = ((dstY + y) * totalW + (dstX + x)) * 4;
        out[di] = src[si];
        out[di + 1] = src[si + 1];
        out[di + 2] = src[si + 2];
        out[di + 3] = 255;
      }
    }
  };
  blitScaled(im1.rgba, im1.width, im1.height, 0, headerH, w1, h1);
  blitScaled(im2.rgba, im2.width, im2.height, w1 + gap, headerH, w2, h2);

  const divX = w1 + Math.floor(gap / 2);
  for (let y = headerH; y < totalH; y++) {
    const o = (y * totalW + divX) * 4;
    out[o] = 203;
    out[o + 1] = 213;
    out[o + 2] = 225;
    out[o + 3] = 255;
  }

  return encodePngRgba(out, totalW, totalH);
}
