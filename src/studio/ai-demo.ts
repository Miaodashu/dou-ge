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
