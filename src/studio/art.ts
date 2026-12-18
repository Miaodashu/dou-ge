// Original bead landscape for the welcome panel and offline demo.
export function scene(canvas: HTMLCanvasElement, beads = true, night = false) {
  const w = 74,
    h = 36,
    s = beads ? 14 : 12;
  canvas.width = w * s;
  canvas.height = h * s;
  const c = canvas.getContext("2d")!;
  const ramp = night
    ? ["#212855", "#384576", "#665b9b", "#a77aac", "#f2a1ae"]
    : ["#80c6c1", "#97d5cb", "#bde3ce", "#f9e5af", "#ffbd88"];
  const sea = night
    ? ["#383367", "#44518c", "#767abb"]
    : ["#358893", "#52a9ad", "#8fcdc1"];
  const sky = "#fff4c5",
    red = "#ef6945",
    ink = "#163c46";
  const map = Array.from({ length: h }, (_, y) =>
    Array.from({ length: w }, (_, x) => {
      let col = ramp[Math.min(4, Math.floor(y / 4))];
      if ((x - 25) ** 2 + (y - 12) ** 2 < 62) col = sky;
      if (y > 17 + Math.sin(x / 6) * 2 && x > 27) col = "#749b8d";
      if (y >= 21) {
        col = sea[(Math.floor(x / 5) + y * 3 + Math.floor((y * x) / 19)) % 3];
        if (Math.abs(x - 25) < (39 - y) * 0.44 && y % 3 !== 0)
          col = y % 2 ? sky : "#fad392";
      }
      if (y > 15 + x * 0.25 + Math.sin(x / 3) && x < 22) col = "#387575";
      if (y >= 27 + x * 0.14 && x < 34) col = ink;
      if (
        (y > 27 + (48 - x) * 0.47 && x > 28) ||
        (x > 50 && y >= 24 - (x - 52) * 0.13)
      )
        col = "#15494b";
      if (y >= 22 && Math.abs(x - 49) < (y - 20) * 2)
        col = y < 25 ? "#87ad6e" : "#204952";
      return col;
    }),
  );
  function rect(x: number, y: number, a: number, b: number, color: string) {
    for (let j = y; j < y + b; j++)
      for (let i = x; i < x + a; i++)
        if (map[j] && i >= 0 && i < w) map[j][i] = color;
  }
  for (const [x, y] of [
    [3, 8],
    [17, 4],
    [58, 8],
    [32, 13],
  ]) {
    rect(x, y, 11, 1, sky);
    rect(x + 2, y - 1, 6, 1, sky);
    rect(x + 4, y - 2, 3, 1, sky);
  }
  for (const [x, y] of [
    [9, 12],
    [34, 7],
    [39, 5],
  ]) {
    rect(x, y, 1, 1, ink);
    rect(x + 1, y + 1, 1, 1, ink);
    rect(x + 2, y, 1, 1, ink);
  }
  for (let y = 10; y < 24; y++) {
    const d = Math.floor((y - 9) / 5);
    rect(46 - d, y, 6 + d * 2, 1, ink);
    rect(47 - d, y, 4 + d * 2, 1, y >= 14 && y <= 17 ? red : "#fff6d4");
    rect(50 + d, y, 1, 1, y >= 14 && y <= 17 ? "#d75237" : "#c9dbbf");
  }
  rect(48, 4, 1, 3, ink);
  rect(45, 7, 8, 5, ink);
  rect(46, 8, 6, 3, "#ffc667");
  rect(48, 8, 1, 3, ink);
  rect(44, 11, 10, 1, ink);
  rect(46, 6, 6, 1, red);
  rect(47, 5, 4, 1, red);
  rect(48, 19, 2, 5, ink);
  rect(48, 13, 1, 2, ink);
  for (const [x, y] of [
    [3, 17],
    [9, 22],
    [64, 13],
    [69, 17],
    [59, 19],
    [15, 26],
  ]) {
    for (let k = 0; k < 11; k++) {
      const d = Math.floor(((k % 4) + k / 2) / 2);
      rect(x - d, y + k, 1 + 2 * d, 1, k % 3 ? "#205451" : "#277162");
    }
    rect(x, y + 10, 1, 4, ink);
  }
  for (let x = 0; x < w; x++)
    for (let y = 0; y < h; y++) {
      if (beads) continue;
      c.fillStyle = map[y][x];
      c.fillRect(x * s, y * s, s, s);
    }
  if (!beads) return;
  c.fillStyle = "#335459";
  c.fillRect(0, 0, canvas.width, canvas.height);
  map.forEach((row, y) =>
    row.forEach((color, x) => {
      c.fillStyle = color;
      c.beginPath();
      c.roundRect(x * s, y * s, s, s, 3.5);
      c.fill();
      c.fillStyle = "#0004";
      c.beginPath();
      c.arc(x * s + 7, y * s + 7, 3, 0, 2 * Math.PI);
      c.fill();
      c.fillStyle = "#ffffff55";
      c.fillRect(x * s + 3, y * s + 1, 8, 1.4);
    }),
  );
}
