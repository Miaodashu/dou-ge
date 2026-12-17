export type Frame = { zoom: number; x: number; y: number; angle?: number };
export function drawFrame(
  c: HTMLCanvasElement,
  img: HTMLImageElement,
  frame: Frame,
): [number, number];
