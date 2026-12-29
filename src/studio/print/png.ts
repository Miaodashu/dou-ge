// Encode scanline bands, avoiding a 200+ MB canvas and its second full-size
// readback. One zlib stream covers the entire image, including band boundaries.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let v = i;
  for (let j = 0; j < 8; j++) v = (v >>> 1) ^ (v & 1 ? 0xedb88320 : 0);
  return v;
});

function chunk(type: string, data = new Uint8Array()) {
  const result = new Uint8Array(12 + data.length);
  const view = new DataView(result.buffer);
  view.setUint32(0, data.length);
  result.set(new TextEncoder().encode(type), 4);
  result.set(data, 8);
  let crc = -1;
  for (let i = 4; i < result.length - 4; i++)
    crc = (crc >>> 8) ^ crcTable[(crc ^ result[i]) & 255];
  view.setUint32(result.length - 4, ~crc);
  return result;
}

export async function encodePng(
  width: number,
  height: number,
  paint: (ctx: CanvasRenderingContext2D, top: number, bottom: number) => void,
) {
  if (typeof CompressionStream === "undefined")
    throw Error("当前浏览器不支持高清图压缩，请更新浏览器或下载分区 PDF");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = 192;
  const ctx = canvas.getContext("2d", {
    alpha: false,
    willReadFrequently: true,
  });
  if (!ctx) throw Error("无法创建绘图画布，请关闭其他页面后重试");
  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  const compressed = new Response(stream.readable).arrayBuffer();
  try {
    const stride = width * 4;
    for (let top = 0; top < height; top += canvas.height) {
      const rows = Math.min(canvas.height, height - top);
      ctx.resetTransform();
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, rows);
      paint(ctx, top, top + rows);
      const rgba = ctx.getImageData(0, 0, width, rows).data;
      const bytes = new Uint8Array((stride + 1) * rows);
      for (let y = 0; y < rows; y++)
        bytes.set(
          rgba.subarray(y * stride, (y + 1) * stride),
          y * (stride + 1) + 1,
        );
      await writer.write(bytes);
    }
    await writer.close();
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    header.set([8, 6], 8); // 8-bit RGBA, filter byte 0 on every scanline
    return new Blob(
      [
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", header),
        chunk("IDAT", new Uint8Array(await compressed)),
        chunk("IEND"),
      ],
      { type: "image/png" },
    );
  } catch (error) {
    await Promise.allSettled([writer.abort(), compressed]);
    throw error;
  } finally {
    canvas.width = canvas.height = 0;
  }
}
