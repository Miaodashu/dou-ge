import { drawFrame, type Frame } from "../render/render";
import { detectPixelGrid, type GridEstimate } from "./grid-snap";
export type Config = {
  w: number;
  h: number;
  max: number;
  ink: number;
  remove: boolean;
  bgTolerance?: number;
  snap?: boolean;
  allowed?: number[];
  minBeads?: number;
  dither?: number;
  outline?: boolean;
  shadows?: boolean;
  local?: boolean;
  mini?: boolean;
  frame: Frame;
};
export async function load(src: string) {
  const im = new Image();
  im.src = src;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      im.decode(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("图片解码超时，请重试")), 20_000);
      }),
    ]);
    return im;
  } finally {
    clearTimeout(timer);
  }
}
export async function reference(
  src: string,
  { w, h, frame }: Config,
  decoded?: HTMLImageElement,
) {
  const im = decoded ?? (await load(src));
  const c = document.createElement("canvas"),
    scale = 512 / Math.max(w, h);
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  drawFrame(c, im, frame);
  return c.toDataURL("image/png");
}
export async function inspectPixelGrid(
  src: string,
  frame: Frame,
  aspect = 1,
  decoded?: HTMLImageElement,
): Promise<GridEstimate> {
  const im = decoded ?? (await load(src));
  const c = document.createElement("canvas");
  const base = Math.min(
    512,
    Math.max(64, Math.max(im.naturalWidth || 256, im.naturalHeight || 256)),
  );
  c.width = aspect >= 1 ? base : Math.max(32, Math.round(base * aspect));
  c.height = aspect >= 1 ? Math.max(32, Math.round(base / aspect)) : base;
  drawFrame(c, im, frame);
  const rgba = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
  return detectPixelGrid(rgba, c.width, c.height);
}
export class Runner {
  private worker?: Worker;
  private last = "";
  private disposed = false;
  private cancel?: () => void;
  constructor(private readonly timeoutMs = 30_000) {}

  private resetWorker() {
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.onmessageerror = null;
      this.worker.terminate();
    }
    this.worker = undefined;
    this.last = "";
  }

  dispose() {
    this.disposed = true;
    this.cancel?.();
    this.resetWorker();
  }
  private running?: Promise<unknown>;
  private sequence = 0;
  async run(src: string, config: Config) {
    // Coalesce slider events without terminating a worker holding hot samples.
    const id = ++this.sequence;
    if (this.running) await this.running.catch(() => {});
    if (this.disposed || this.sequence !== id) throw Error("cancelled");
    const task = this.compute(src, config);
    this.running = task;
    try {
      return await task;
    } finally {
      if (this.running === task) this.running = undefined;
    }
  }
  private async compute(src: string, config: Config) {
    const job = {};
    this.job = job;
    let rejectDeadline!: (error: Error) => void;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    const timer = setTimeout(
      () => rejectDeadline(Error("图纸转换超时，请重试")),
      this.timeoutMs,
    );
    const cancel = () => rejectDeadline(Error("cancelled"));
    this.cancel = cancel;
    try {
      return await Promise.race([this.convert(src, config, job), deadline]);
    } catch (e) {
      this.resetWorker();
      throw e;
    } finally {
      clearTimeout(timer);
      if (this.cancel === cancel) this.cancel = undefined;
      if (this.job === job) this.job = undefined;
    }
  }

  private async convert(
    src: string,
    {
      w,
      h,
      max,
      ink,
      remove,
      bgTolerance,
      snap,
      allowed,
      minBeads,
      dither,
      frame,
      outline,
      shadows,
      local,
      mini,
    }: Config,
    job: object,
  ) {
    const key = JSON.stringify([
      src,
      w,
      h,
      remove,
      bgTolerance ?? 0,
      !!snap,
      allowed ?? null,
      frame,
      !!mini,
    ]);
    const start = performance.now();
    const reuse = !!this.worker && this.last === key;
    const img = reuse ? null : await load(src);
    if (this.disposed || this.job !== job) throw Error("cancelled");
    const data: Record<string, unknown> = {
      w,
      h,
      max,
      ink,
      remove,
      bgTolerance,
      snap,
      allowed,
      minBeads,
      dither,
      reuse,
      outline,
      shadows,
      local,
      mini,
    };
    const transfer: ArrayBuffer[] = [];
    if (img) {
      const c = document.createElement("canvas");
      // Keep cold and repeated miniature reads on the same canvas backend.
      if (mini) c.getContext("2d", { willReadFrequently: true });
      for (const size of [6, 16]) {
        c.width = w * size;
        c.height = h * size;
        drawFrame(c, img, frame);
        const pixels = c
          .getContext("2d")!
          .getImageData(0, 0, c.width, c.height).data;
        data[size === 6 ? "pixels" : "detail"] = pixels;
        transfer.push(pixels.buffer as ArrayBuffer);
      }
    }
    const worker = (this.worker ??= new Worker(
      new URL("./engine.ts", import.meta.url),
      { type: "module" },
    ));
    return new Promise<{ grids: number[][]; time: number }>(
      (resolve, reject) => {
        worker.onmessage = (e) => {
          this.last = key;
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          resolve({
            grids: e.data,
            time: Math.round(performance.now() - start),
          });
        };
        worker.onerror = () => reject(Error("图纸转换失败，请重试"));
        worker.onmessageerror = () => reject(Error("无法读取转换结果，请重试"));
        worker.postMessage(data, transfer);
      },
    );
  }
  private job?: object;
}
