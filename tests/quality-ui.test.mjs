import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './quality'",
    resolveDir: fileURLToPath(new URL("../src/algorithm", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const { candidate, CATEGORIES, changed } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);
const codes = Object.keys(
  JSON.parse(
    readFileSync(
      new URL("../src/assets/palette.json", import.meta.url),
      "utf8",
    ),
  ),
);
const [skin, nearSkin, line, highlight, white, eye, gapFill] = [
  "G1",
  "G18",
  "H7",
  "H1",
  "H1",
  "F5",
  "H5",
].map((k) => codes.indexOf(k));

test("three content categories are exposed and unknown input falls back safely", () => {
  assert.deepEqual(CATEGORIES, ["人像", "宠物", "动漫"]);
  const grid = [0, 0, 0, 0];
  for (const category of CATEGORIES) {
    const out = candidate(grid, 2, 2, category);
    assert.equal(out.grid.length, grid.length);
    assert.equal(out.kind, category);
  }
  const fallback = candidate(grid, 2, 2, "未知");
  assert.deepEqual(fallback.grid, grid);
  assert.equal(fallback.changed, 0);
});

test("portrait merges one isolated near-colour speckle in flat areas only", () => {
  const grid = Array(9).fill(skin);
  grid[4] = nearSkin;
  const out = candidate(grid, 3, 3, "人像").grid;
  assert.equal(out[4], skin);
  assert.equal(changed(grid, out), 1);
  const accent = [skin, line, skin, skin, highlight, skin, skin, skin, skin];
  const kept = candidate(accent, 3, 3, "人像").grid;
  assert.equal(kept[1], line);
  assert.equal(kept[4], highlight);
  const hole = [skin, skin, -1, skin, skin, skin, skin, skin, skin];
  assert.equal(candidate(hole, 3, 3, "人像").grid[2], -1);
});

test("pet keeps a differently coloured eye and a white patch", () => {
  const grid = Array(9).fill(skin);
  grid[4] = nearSkin;
  assert.equal(candidate(grid, 3, 3, "宠物").grid[4], skin);
  const rare = Array(9).fill(skin);
  rare[4] = eye;
  assert.equal(candidate(rare, 3, 3, "宠物").grid[4], eye);
  const patch = Array(9).fill(skin);
  patch[4] = white;
  assert.equal(candidate(patch, 3, 3, "宠物").grid[4], white);
});

test("anime bridges a one-cell gap only with dark stroke evidence", () => {
  const base = [line, gapFill, line];
  assert.equal(
    candidate([line, -1, line], 3, 1, "动漫", [line, line, line]).grid[1],
    -1,
  );
  assert.equal(candidate(base, 3, 1, "动漫", [line, line, line]).grid[1], line);
  assert.equal(
    changed(base, candidate(base, 3, 1, "动漫", [line, line, line]).grid),
    1,
  );
  assert.equal(
    candidate(base, 3, 1, "动漫", [line, -1, line]).grid[1],
    gapFill,
  );
  assert.equal(candidate(base, 3, 1, "动漫").grid[1], gapFill);
  const painted = [line, highlight, line];
  assert.equal(
    candidate(painted, 3, 1, "动漫", [line, line, line]).grid[1],
    highlight,
  );
  const mixed = [line, -1, gapFill];
  assert.equal(candidate(mixed, 3, 1, "动漫", [line, line, line]).grid[1], -1);
});

test("candidates stay inside the existing colour set and never add entries", () => {
  const grid = Array(25).fill(skin);
  grid[12] = nearSkin;
  for (const category of CATEGORIES) {
    const out = candidate(grid, 5, 5, category, grid).grid;
    assert.equal(out.length, grid.length);
    for (const id of out)
      assert.ok(id === -1 || id === skin || id === nearSkin);
  }
});

test("caller-locked cells are never touched", () => {
  const grid = Array(9).fill(skin);
  grid[4] = nearSkin;
  assert.equal(candidate(grid, 3, 3, "人像", undefined, [4]).grid[4], nearSkin);
});

test("diagonal interruption needs evidence and cannot close an empty or highlighted eye", () => {
  const g = Array(9).fill(skin);
  g[0] = g[8] = line;
  g[4] = gapFill;
  const evidence = g.slice();
  evidence[4] = line;
  assert.equal(candidate(g, 3, 3, "动漫", evidence).grid[4], line);
  assert.equal(candidate(g, 3, 3, "动漫", g).grid[4], gapFill);
  for (const id of [-1, white]) {
    g[4] = id;
    assert.equal(candidate(g, 3, 3, "动漫", evidence).grid[4], id);
  }
});
