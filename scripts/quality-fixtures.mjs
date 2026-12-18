import { createCanvas } from "@napi-rs/canvas";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
if (!dir) throw Error("请指定一个新的本地合成样本目录");
mkdirSync(dir);

let seed = 77;
function random() {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
}
const samples = Array.from({ length: 30 }, (_, i) => {
  const type = Math.floor(i / 10),
    n = i % 10;
  const c = createCanvas(300, 300),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#eee";
  ctx.fillRect(0, 0, 300, 300);
  for (let y = 12; y < 288; y += 3)
    for (let x = 12; x < 288; x += 3) {
      const v = Math.round(
        90 + n * 7 + x * 0.15 + Math.sin(y / 43) * 16 + (random() - 0.5) * 70,
      );
      ctx.fillStyle =
        type === 0
          ? "rgb(" + [v + 46, v, v - 25] + ")"
          : "rgb(" + [v, v + 9, v + 18] + ")";
      ctx.fillRect(x, y, 3, 3);
    }
  for (const x of [84, 182]) {
    ctx.fillStyle = x === 84 ? "#303740" : "#5a2b21";
    ctx.fillRect(x, 97, 36, 26);
    ctx.fillStyle = "white";
    ctx.fillRect(x + 9, 99, 6, 5);
  }
  if (type === 2) {
    ctx.strokeStyle = "#060606";
    ctx.lineWidth = 1.5 + n / 3;
    ctx.beginPath();
    ctx.moveTo(23, 162);
    ctx.quadraticCurveTo(122, 220, 270, 163);
    ctx.stroke();
  }
  const path = "stress" + i + ".png";
  writeFileSync(join(dir, path), c.toBuffer("image/png"));
  return {
    path,
    id: "S" + i,
    class: ["人像", "宠物", "动漫"][type],
    split: i % 10 < 5 ? "调试" : "封存",
    license: "自制合成图，仅做程序回归",
  };
});
const text = createCanvas(300, 180),
  pen = text.getContext("2d");
pen.fillStyle = "#fff";
pen.fillRect(0, 0, 300, 180);
pen.strokeStyle = "#111";
pen.lineWidth = 9;
for (const x of [32, 172]) pen.strokeRect(x, 20, 94, 140);
for (const [x, y] of [
  [32, 90],
  [172, 68],
  [172, 112],
]) {
  pen.beginPath();
  pen.moveTo(x, y);
  pen.lineTo(x + 94, y);
  pen.stroke();
}
writeFileSync(join(dir, "text.png"), text.toBuffer("image/png"));
samples.push({
  id: "T01",
  class: "文字",
  path: "text.png",
  license: "自制点阵字形",
});
writeFileSync(
  join(dir, "samples.json"),
  JSON.stringify({ synthetic: true, samples }, null, 2),
);
