// Pure pixel rotation for the photo-to-board wizard. Kept free of DOM types so
// it can be unit-tested in Node alongside the rest of the scan pipeline.

export function rotateRgba90Clockwise(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const nextWidth = height;
  const nextHeight = width;
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Clockwise: old (x, y) -> new (height - 1 - y, x).
      const nx = height - 1 - y;
      const ny = x;
      const src = (y * width + x) * 4;
      const dst = (ny * nextWidth + nx) * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
  }
  return { rgba: out, width: nextWidth, height: nextHeight };
}
