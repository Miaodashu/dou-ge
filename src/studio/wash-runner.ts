// Shared image preparation and wash pipeline.
//
// Mode A (WashPanel) and Mode B (RestylePanel) both end in the same place:
// auto-trim the subject, run the four wash plans, and pick the highest
// CraftScore. Keeping that pipeline here means the two entry points cannot
// drift apart -- and the restyle path gets the exact same buildability gate as
// the free path instead of a "single default conversion" shortcut.

import { Runner, load, type Config } from "../algorithm/runner";
import { connectShort } from "../algorithm/pendant";
import {
  pickWash,
  scoreWashCandidate,
  washSummary,
  washPlans,
  type WashCandidate,
} from "../algorithm/wash";
import {
  autoTrimSubjectFrame,
  evaluateCraftScore,
  type CraftScoreBreakdown,
} from "../algorithm/craft-harness";
import {
  decodeImage,
  readImagePixels,
  renderImageCanvas,
  validateImageFile,
  withDecodedFile,
} from "./image-io";
import type { PromptDialect } from "./prompt-registry";

export const RESTYLE_MAX_EDGE = 1024;
export const MODEL_IMAGE_MAX_EDGE = 768;

export class WashCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "WashCancelledError";
  }
}

export type WashPipelineResult = {
  before: number[];
  after: number[];
  afterCfg: Config;
  afterMode: number;
  trimmed: boolean;
  beforeScore: CraftScoreBreakdown;
  afterScore: CraftScoreBreakdown;
  planLabel: string;
  summary: string;
  candidates: Array<WashCandidate & { cfg: Config }>;
  elapsed: number;
};

export type WashPipelineOptions = {
  // The reference for the "before" plain conversion. In restyle mode this is
  // the original uploaded photo, not the model's redraw: the user's complaint is
  // "the photo turns to mush", so that is what they should compare against.
  beforeSource: string;
  // The image the four wash plans operate on (AI output in restyle mode).
  afterSource: string;
  size: number;
  maxColors?: number;
  // Optional stocked-palette filter (palette indices). When non-empty every
  // candidate is restricted to colours the user actually has on hand.
  allowed?: number[];
  isPendant: boolean;
  isCancelled?: () => boolean;
  // Optional abort signal so a cancelled / superseded run terminates the
  // worker instead of letting it finish in the background.
  signal?: AbortSignal;
};

export { fitWithinMaxSize as limitEdge } from "./image-io";

export function chooseRestyleDialect(
  negativePrompt: boolean | undefined,
): PromptDialect {
  return negativePrompt === true ? "split_negative" : "affirmative";
}

// Re-select one of the four wash plans without re-running the pipeline. Shared
// by the compact left panel and the large right-hand stage so both stay in sync.
export function applyWashCandidate(
  result: WashPipelineResult,
  index: number,
): WashPipelineResult {
  const candidate = result.candidates[index];
  if (!candidate) return result;
  return {
    ...result,
    after: candidate.grid,
    afterCfg: candidate.cfg,
    afterMode: candidate.plan.mode,
    afterScore: candidate.score,
    planLabel: candidate.plan.label,
    summary: washSummary(result.beforeScore, candidate.score),
  };
}

export function restylePipelineKey(
  size: number,
  maxColors: number,
  isPendant: boolean,
): string {
  return `${size}-${maxColors}-${isPendant ? "pendant" : "board"}`;
}

function renderPng(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxEdge: number,
): string {
  const canvas = renderImageCanvas(source, width, height, { maxEdge });
  if (!canvas) throw Error("浏览器无法处理图片");
  return canvas.toDataURL("image/png");
}

// Decode a user photo locally, apply its EXIF orientation, bound its long edge,
// and re-encode to PNG. Re-encoding drops all camera metadata (GPS, device
// serials) and keeps the upload below the gateway's pixel-bomb limit.
export async function prepareRestyleImage(file: File): Promise<string> {
  // Keep empty files on the decoder's existing error path.
  validateImageFile(file, { requireNonEmpty: false });
  return withDecodedFile(
    file,
    (source, width, height) => renderPng(source, width, height, RESTYLE_MAX_EDGE),
    { retryWithImage: true },
  );
}

// Normalise an already-encoded image (a data URL handed over from the free wash
// panel, for example) through the same EXIF-stripping, long-edge bound as an
// uploaded File. Any entry point into restyle must pass through one of these
// two functions, so the raw original image can never be sent to a provider.
export async function prepareRestyleDataUrl(url: string): Promise<string> {
  if (
    typeof url !== "string" ||
    !/^data:image\/(?:png|jpeg|webp);base64,/.test(url)
  )
    throw Error("照片格式不受支持");
  const im = await decodeImage(url);
  if (!im.naturalWidth || !im.naturalHeight)
    throw Error("无法打开图片，请换一张重试");
  return renderPng(im, im.naturalWidth, im.naturalHeight, RESTYLE_MAX_EDGE);
}

// Model responses may be PNG, JPEG or WebP (some vendors transcode). Accept all
// three and normalise to a bounded PNG before the preview / local wash uses it.
export async function normalizeModelImage(url: unknown): Promise<string> {
  if (
    typeof url !== "string" ||
    !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url) ||
    url.length > 22_000_000
  )
    throw Error("服务未返回可用的图片");
  const im = await decodeImage(url, "无法打开生成的图片");
  if (!im.naturalWidth || !im.naturalHeight)
    throw Error("无法打开生成的图片");
  return renderPng(im, im.naturalWidth, im.naturalHeight, MODEL_IMAGE_MAX_EDGE);
}

export async function runWashPipeline({
  beforeSource,
  afterSource,
  size,
  maxColors,
  allowed,
  isPendant,
  isCancelled,
  signal,
}: WashPipelineOptions): Promise<WashPipelineResult> {
  const cancelled = () => isCancelled?.() === true || signal?.aborted === true;
  const check = () => {
    if (cancelled()) throw new WashCancelledError();
  };
  if (signal?.aborted) throw new WashCancelledError();
  if (!afterSource) throw Error("没有得到图纸");
  const started = performance.now();
  const engine = new Runner();
  const onAbort = () => engine.dispose();
  signal?.addEventListener("abort", onAbort, { once: true });
  // Mini mode is a pendant-only capability (grids[9]); a board above 36 cells
  // cannot request it, so fall back to the large-board plan set instead of
  // silently dropping the fourth candidate.
  const effectivePendant = isPendant && size <= 36;
  const base: Config = {
    w: size,
    h: size,
    max: maxColors ?? (effectivePendant ? 8 : 16),
    ink: 65,
    remove: true,
    outline: true,
    shadows: true,
    mini: effectivePendant,
    frame: { zoom: 1, x: 0.5, y: 0.5 },
    ...(allowed?.length ? { allowed } : {}),
  };
  try {
    check();
    // 1. Decode a bounded working raster to compute auto-trim framing and
    // detect whether the input is a pseudo-pixel image needing walk-cut snap.
    const decoded = await load(afterSource);
    check();
    const sourceW = decoded.naturalWidth || decoded.width;
    const sourceH = decoded.naturalHeight || decoded.height;
    const probe = readImagePixels(decoded, sourceW, sourceH, { maxEdge: 512 });
    const trim = probe
      ? autoTrimSubjectFrame(probe.rgba, probe.width, probe.height, base.w, base.h)
      : {
          trimmed: false,
          occupancyBefore: 1,
          frame: base.frame,
          detectedGrid: undefined,
        };

    // The "before" reading is the mode-7 conversion with the plainest possible
    // config (untrimmed full frame, zero extra tolerance).
    const plain: Config = { ...base, bgTolerance: 0, minBeads: 0, max: 64 };
    const plainRun = await engine.run(beforeSource || afterSource, plain);
    check();
    const before = plainRun.grids[7] ?? [];
    if (!before.length) throw Error("没有得到图纸");

    // Run each plan with the auto-trimmed frame (and grid snap if pseudo-pixel
    // detected).
    const candidates: Array<WashCandidate & { cfg: Config }> = [];
    for (const plan of washPlans({ mini: effectivePendant })) {
      check();
      const cfg: Config = {
        ...base,
        frame: trim.frame,
        snap: trim.detectedGrid ? true : plan.patch.snap,
        ...plan.patch,
      };
      if (plan.patch.max !== undefined)
        cfg.max = Math.min(base.max, plan.patch.max);
      const out = await engine.run(afterSource, cfg);
      check();
      const raw = out.grids[plan.mode] ?? [];
      if (!raw.length || !raw.some((n) => n >= 0)) continue;
      const grid =
        effectivePendant && plan.mode === 9
          ? connectShort(raw, cfg.w, [])
          : raw;
      candidates.push({
        ...scoreWashCandidate(plan, grid, cfg.w, cfg.h, {
          isPendant: effectivePendant,
          removeBg: true,
        }),
        cfg,
      });
    }
    check();
    if (!candidates.length)
      throw Error("未识别出有效豆块，请换一张主体更清晰的照片重试");

    const picked = pickWash(candidates);
    const best =
      candidates.find((c) => c.plan.id === picked?.plan.id) ?? candidates[0];
    const beforeScore = evaluateCraftScore(before, base.w, base.h, {
      isPendant: effectivePendant,
      removeBg: true,
    });
    return {
      before,
      after: best.grid,
      afterCfg: best.cfg,
      afterMode: best.plan.mode,
      trimmed: trim.trimmed,
      beforeScore,
      afterScore: best.score,
      planLabel: best.plan.label,
      summary: washSummary(beforeScore, best.score),
      candidates,
      elapsed: Math.round(performance.now() - started),
    };
  } catch (e) {
    if (cancelled()) throw new WashCancelledError();
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    engine.dispose();
  }
}
