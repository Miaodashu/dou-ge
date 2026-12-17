// Fit the rotated bounding box before zooming. Pan uses viewport coordinates.
export function drawFrame(c, img, frame) {
  const ctx = c.getContext("2d");
  const w = img.naturalWidth || img.width,
    h = img.naturalHeight || img.height;
  const theta = ((frame.angle ?? 0) * Math.PI) / 180;
  const cos = Math.abs(Math.cos(theta)),
    sin = Math.abs(Math.sin(theta));
  const bw = w * cos + h * sin,
    bh = w * sin + h * cos;
  const scale = Math.min(c.width / bw, c.height / bh) * frame.zoom;
  const a = bw * scale,
    b = bh * scale;
  const left = (c.width - a) * (a > c.width ? frame.x : 0.5),
    top = (c.height - b) * (b > c.height ? frame.y : 0.5);
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.save();
  ctx.imageSmoothingQuality = "high";
  if (theta === 0) ctx.drawImage(img, left, top, a, b);
  else {
    ctx.translate(left + a / 2, top + b / 2);
    ctx.rotate(theta);
    ctx.drawImage(
      img,
      (-w * scale) / 2,
      (-h * scale) / 2,
      w * scale,
      h * scale,
    );
  }
  ctx.restore();
  return [a - c.width, b - c.height];
}
