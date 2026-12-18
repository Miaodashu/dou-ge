import { drawFrame, type Frame } from "../render/render";
export type Config = {
  w: number;
  h: number;
  max: number;
  ink: number;
  remove: boolean;
  outline?: boolean;
  shadows?: boolean;
  local?: boolean;
  mini?: boolean;
  frame: Frame;
};
export async function load(src: string) {
  const im = new Image();
  im.src = src;
  await im.decode();
  return im;
}
export async function reference(src: string, { w, h, frame }: Config) {
  const im = await load(src);
  const c = document.createElement("canvas"),
    scale = 512 / Math.max(w, h);
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  drawFrame(c, im, frame);
  return c.toDataURL("image/png");
}
export class Runner {
  private worker = new Worker(new URL("./engine.ts", import.meta.url), {
    type: "module",
  });
  private last = "";
  private busy = false;
  private disposed = false;
  private cancel?: () => void;
  dispose() {
    this.disposed = true;
    this.cancel?.();
    this.worker.terminate();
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
  private async compute(
    src: string,
    { w, h, max, ink, remove, frame, outline, shadows, local, mini }: Config,
  ) {
    const key = JSON.stringify([src, w, h, remove, frame, !!mini]);
    const start = performance.now();
    const reuse = this.last === key && !this.busy;
    this.busy = true;
    const job = {};
    this.job = job;
    const img = reuse ? null : await load(src);
    if (this.disposed || this.job !== job) throw Error("cancelled");
    const data: any = {
      w,
      h,
      max,
      ink,
      remove,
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
    return new Promise<{ grids: number[][]; time: number }>(
      (resolve, reject) => {
        this.cancel = () => {
          this.worker.terminate();
          if (!this.disposed)
            this.worker = new Worker(new URL("./engine.ts", import.meta.url), {
              type: "module",
            });
          this.last = "";
          this.cancel = undefined;
          reject(Error("cancelled"));
        };
        this.worker.onmessage = (e) => {
          this.last = key;
          this.busy = false;
          this.cancel = undefined;
          resolve({
            grids: e.data,
            time: Math.round(performance.now() - start),
          });
        };
        this.worker.onerror = () => this.cancel?.();
        this.worker.postMessage(data, transfer);
      },
    );
  }
  private job = {};
}
