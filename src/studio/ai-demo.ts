import type { RestyleCardId } from "./prompt-registry";

// Original local illustration of two orange-cat candidates. No provider call.
export function demoCandidates() {
  return [false, true].map((second) => {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d")!;
    const shape = (color: string, points: number[]) => {
      g.fillStyle = color;
      g.beginPath();
      g.moveTo(points[0], points[1]);
      for (let i = 2; i < points.length; i += 2)
        g.lineTo(points[i], points[i + 1]);
      g.closePath();
      g.fill();
    };
    const disk = (
      color: string,
      x: number,
      y: number,
      w: number,
      h: number,
    ) => {
      g.fillStyle = color;
      g.beginPath();
      g.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
      g.fill();
    };
    const shadow = "#493448",
      orange = second ? "#db8556" : "#ef9a56";
    const scarf = second ? "#39776d" : "#476ead";
    const light = second ? "#84bca0" : "#8eb5eb";
    shape(shadow, [64, 134, 54, 37, 102, 63, 146, 62, 197, 37, 194, 143]);
    shape(orange, [70, 127, 65, 54, 106, 77, 145, 77, 185, 54, 180, 135]);
    shape("#f2abaa", [74, 89, 73, 65, 97, 85, 161, 83, 179, 64, 178, 89]);
    disk(shadow, 129, 124, 73, 63);
    disk(orange, 129, 123, 65, 55);
    disk("#ffe0a1", 130, 146, 40, 24);
    disk(shadow, 104, 119, 7, 10);
    disk(shadow, 155, 119, 7, 10);
    shape(shadow, [122, 132, 138, 132, 130, 140]);
    if (second) {
      disk("#ecaf96", 88, 138, 8, 5);
      disk("#ecaf96", 169, 138, 8, 5);
    }
    shape(
      shadow,
      [
        68, 166, 93, 156, 163, 156, 193, 172, 187, 198, 169, 202, 171, 225, 139,
        218, 114, 194, 83, 199,
      ],
    );
    shape(
      scarf,
      [
        77, 170, 94, 165, 161, 165, 185, 176, 179, 191, 160, 195, 162, 215, 144,
        209, 118, 186, 87, 191,
      ],
    );
    shape(light, [93, 170, 168, 170, 174, 177, 96, 180]);
    return c.toDataURL("image/png");
  });
}

// Deterministic flat-colour mock returned by the "model" in local demo mode.
// The subject intentionally sits inside a wide white margin so the restyle path
// exercises auto-trim + four-plan scoring exactly like a real response.
export function demoRestyleCandidate(cardId: RestyleCardId): string {
  const c = document.createElement("canvas");
  c.width = c.height = 384;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 384, 384);
  const disk = (color: string, x: number, y: number, rx: number, ry: number) => {
    g.fillStyle = color;
    g.beginPath();
    g.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    g.fill();
  };
  const rounded = (
    color: string,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ) => {
    g.fillStyle = color;
    g.beginPath();
    g.roundRect(x, y, w, h, r);
    g.fill();
  };
  if (cardId === "portrait-q") {
    rounded("#3c2f4a", 126, 104, 132, 88, 38);
    disk("#f4c9a8", 192, 180, 58, 66);
    rounded("#4c7bd9", 128, 222, 128, 66, 26);
    disk("#3c2f4a", 170, 176, 7, 9);
    disk("#3c2f4a", 214, 176, 7, 9);
    rounded("#c85c5c", 181, 205, 22, 7, 4);
  } else if (cardId === "line-clean") {
    disk("#1f2a36", 192, 192, 78, 78);
    disk("#5aa7c7", 192, 192, 64, 64);
    disk("#f0c14b", 192, 208, 32, 24);
    disk("#1f2a36", 166, 178, 8, 10);
    disk("#1f2a36", 218, 178, 8, 10);
  } else {
    // pet-chibi: round cat head, ears, muzzle and red collar.
    disk("#2a2030", 146, 142, 26, 30);
    disk("#2a2030", 238, 142, 26, 30);
    disk("#e88b4f", 146, 146, 18, 22);
    disk("#e88b4f", 238, 146, 18, 22);
    disk("#2a2030", 192, 184, 76, 72);
    disk("#e88b4f", 192, 184, 66, 62);
    disk("#ffe0a1", 192, 206, 36, 24);
    disk("#2a2030", 168, 174, 8, 11);
    disk("#2a2030", 216, 174, 8, 11);
    disk("#d94b4b", 192, 218, 12, 9);
    rounded("#d94b4b", 132, 242, 120, 20, 10);
  }
  return c.toDataURL("image/png");
}
