const FILE_ERROR = "请用不超过 32 MB 的 JPG、PNG 或 WebP 图片";
const OPEN_ERROR = "无法打开图片，请换一张重试";

export function validateImageFile(
  file: Pick<File, "type" | "size">,
  {
    maxBytes = 32 * 1024 * 1024,
    checkType = true,
    requireNonEmpty = true,
    sizeError = FILE_ERROR,
    typeError = FILE_ERROR,
  } = {},
) {
  if (!file || (requireNonEmpty && file.size <= 0) || file.size > maxBytes)
    throw Error(sizeError);
  if (
    checkType &&
    !["image/png", "image/jpeg", "image/webp"].includes(file.type)
  )
    throw Error(typeError);
}

export function fitWithinMaxSize(
  width: number,
  height: number,
  maxEdge: number,
) {
  if (!(width > 0) || !(height > 0)) throw Error("图片尺寸无效");
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function readFileAsDataUrl(
  file: File,
  error = "读取失败",
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal?.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => signal?.removeEventListener("abort", abort);
    reader.onabort = () => reject(signal?.reason);
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(Error(error));
    reader.readAsDataURL(file);
  });
}

export function loadImage(src: string, error = "图片解码失败") {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(Error(error));
    img.src = src;
  });
}

export async function decodeImage(
  src: string,
  error: string | null = OPEN_ERROR,
) {
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch (cause) {
    if (!error) throw cause;
    throw Error(error);
  }
  return img;
}

// Only restyle retries a failed bitmap decode. Drawing and cancellation errors
// must always propagate, even when the alternate decoder is available.
export async function withDecodedFile<T>(
  file: File,
  render: (source: CanvasImageSource, width: number, height: number) => T,
  {
    retryWithImage = false,
    signal,
  }: { retryWithImage?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      });
    } catch (error) {
      if (!retryWithImage) throw error;
    }
    if (bitmap) {
      try {
        signal?.throwIfAborted();
        if (!retryWithImage || (bitmap.width && bitmap.height))
          return await render(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close?.();
      }
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await decodeImage(url, retryWithImage ? OPEN_ERROR : null);
    signal?.throwIfAborted();
    if (retryWithImage && (!img.naturalWidth || !img.naturalHeight))
      throw Error(OPEN_ERROR);
    return await render(img, img.naturalWidth, img.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

type RenderOptions = {
  maxEdge: number;
  imageSmoothingEnabled?: boolean;
  whiteBackground?: boolean;
};

function drawImage(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  options: RenderOptions,
  readPixels: boolean,
) {
  const { width, height } = fitWithinMaxSize(
    sourceWidth,
    sourceHeight,
    options.maxEdge,
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext(
    "2d",
    readPixels ? { willReadFrequently: true } : undefined,
  );
  if (!ctx) return null;
  if (options.imageSmoothingEnabled !== undefined)
    ctx.imageSmoothingEnabled = options.imageSmoothingEnabled;
  if (options.whiteBackground) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(source, 0, 0, width, height);
  return { canvas, ctx, width, height };
}

export function readImagePixels(
  source: CanvasImageSource,
  width: number,
  height: number,
  options: RenderOptions,
) {
  const drawn = drawImage(source, width, height, options, true);
  if (!drawn) return null;
  const image = drawn.ctx.getImageData(0, 0, drawn.width, drawn.height);
  return { rgba: image.data, width: drawn.width, height: drawn.height };
}

export function renderImageCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
  options: RenderOptions,
) {
  return drawImage(source, width, height, options, false)?.canvas ?? null;
}

export function pixelsToDataUrl(px: {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}): string {
  const canvas = document.createElement("canvas");
  canvas.width = px.width;
  canvas.height = px.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(px.width, px.height);
  img.data.set(px.rgba);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}
