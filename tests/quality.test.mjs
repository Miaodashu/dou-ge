import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPS,
  CLASSES,
  MODES,
  SIZES,
  TARGET,
  baseline,
  conditions,
  hashGrid,
  main,
  report,
  summarize,
  validateManifest,
} from "../scripts/quality.mjs";

function make(n = 30) {
  return Array.from({ length: n }, (_, i) => ({
    id: "S" + String(i + 1).padStart(2, "0"),
    class: CLASSES[i % 3],
    license: "CC0-1.0",
    path: "/private/sample-" + i + ".png",
    split: i % 2 ? "封存" : "调试",
  }));
}

// Local fixture: one readable sample, one corrupt sample, one missing sample.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "douge-quality-"));
  writeFileSync(join(dir, "ok-a.png"), "not-really-png");
  writeFileSync(join(dir, "corrupt.png"), "broken");
  const manifest = join(dir, "samples.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      samples: [
        { id: "S01", class: "人像", license: "CC0-1.0", path: "ok-a.png" },
        { id: "S02", class: "宠物", license: "CC0-1.0", path: "corrupt.png" },
        { id: "S03", class: "动漫", license: "CC0-1.0", path: "missing.png" },
      ],
    }),
  );
  const render = async (path, { w, h }) => {
    if (path.endsWith("corrupt.png")) throw Error("decode failed: " + path);
    return MODES.map((_, i) => new Array(w * h).fill(i - 1));
  };
  return { dir, manifest, render };
}

test("30 authorized samples expand to 180 fixed conditions and text stays separate", () => {
  const rows = conditions([
    ...make(),
    {
      id: "T1",
      class: "文字",
      license: "CC0-1.0",
      path: "/private/text.png",
      split: "调试",
    },
  ]);
  assert.equal(
    rows.length,
    30 * SIZES.length * CAPS.length + SIZES.length * CAPS.length,
  );
  assert.equal(rows.filter((r) => r.main).length, 180);
  assert.deepEqual(SIZES, [
    [29, 29],
    [53, 61],
    [80, 80],
  ]);
  assert.deepEqual(CAPS, [8, 16]);
  assert.equal(
    new Set(rows.map((r) => [r.id, r.w, r.h, r.max].join("/"))).size,
    rows.length,
  );
  assert.equal(
    rows.filter((r) => r.class === "文字").every((r) => !r.main),
    true,
  );
});

test("manifest gaps are reported and never silently dropped", () => {
  const { samples, gaps } = validateManifest({
    samples: [
      { id: "S01", class: "人像", license: "CC0-1.0", path: "/a.png" },
      { id: "S01", class: "人像", license: "CC0-1.0", path: "/b.png" },
      { id: "S02", class: "风景", license: "CC0-1.0", path: "/c.png" },
      { id: "S03", class: "宠物", license: "  ", path: "/d.png" },
      { id: "S04", class: "动漫", license: "CC0-1.0" },
      {
        id: "S05",
        class: "动漫",
        license: "CC0-1.0",
        path: "/e.png",
        split: "外部",
      },
      { id: "S06", class: "动漫", license: "CC0-1.0", path: "/f.png" },
    ],
  });
  assert.deepEqual(
    samples.map((s) => s.id),
    ["S01", "S06"],
  );
  assert.equal(samples[0].split, "调试");
  assert.equal(gaps.length, 5);
  assert.ok(gaps.every((g) => typeof g.reason === "string" && g.reason));
  assert.deepEqual(validateManifest({}).samples, []);
  assert.equal(validateManifest({}).gaps.length, 1);
});

test("manifest paths resolve inside the manifest folder and URLs are refused", () => {
  const doc = {
    samples: [
      { id: "S01", class: "人像", license: "CC0", path: "photos/a.png" },
      {
        id: "S02",
        class: "人像",
        license: "CC0",
        path: "https://example.com/a.png",
      },
      {
        id: "S03",
        class: "人像",
        license: "CC0",
        path: "data:image/png;base64,xx",
      },
    ],
  };
  const { samples, gaps } = validateManifest(doc, "/tmp/douge-manifest");
  assert.deepEqual(
    samples.map((s) => s.id),
    ["S01"],
  );
  assert.equal(samples[0].path, "/tmp/douge-manifest/photos/a.png");
  assert.equal(gaps.length, 2);
  assert.ok(gaps.every((g) => g.reason === "只接受本地文件路径"));
});

test("summary counts failures and unfinished instead of filtering them", () => {
  const rows = conditions(make());
  const records = rows.map((r, i) => ({
    ...r,
    status: i % 17 === 0 ? "失败" : i % 23 === 0 ? "未完成" : "成功",
  }));
  const s = summarize(records);
  assert.equal(s.overall.planned, 180);
  assert.equal(
    s.overall.failed,
    records.filter((r) => r.status === "失败").length,
  );
  assert.equal(
    s.overall.unfinished,
    records.filter((r) => r.status === "未完成").length,
  );
  assert.equal(s.overall.ok + s.overall.failed + s.overall.unfinished, 180);
  for (const c of CLASSES) assert.equal(s.main.get(c).planned, 60);
  assert.equal(s.complete, false);
  assert.equal(
    summarize(rows.map((r) => ({ ...r, status: "成功" }))).complete,
    true,
  );
  assert.equal(summarize([]).overall.planned, 0);
});

test("report keeps aggregates only and refuses to claim the quality target", () => {
  const rows = conditions(make());
  const records = rows.map((r) => ({
    ...r,
    status: "成功",
    ms: 5,
    colors: [2, 3, 4],
    beads: [10, 20, 30],
    hash: ["a", "b", "c"],
  }));
  const html = report({
    records,
    gaps: [{ id: "S31", reason: "缺少使用许可" }],
    summary: summarize(records),
    engine: "abc",
    version: "0.4.0",
  });
  assert.match(html, /180/);
  assert.match(html, /人像/);
  assert.match(html, /文字截图单列/);
  assert.match(html, /只作方向筛选/);
  assert.match(html, /不能宣布质量目标/);
  assert.ok(!html.includes("private"));
  assert.ok(!html.includes(".png"));
  assert.ok(!html.includes("sample-"));
  assert.ok(!html.includes("S31"));
  assert.ok(!/<tr><th>[^<]*<\/th><tr>/.test(html));
});

test("baseline artefact keeps matrices and hashes but no file paths", () => {
  const rows = conditions(make(1)).map((r) => ({
    ...r,
    status: "成功",
    grids: [
      Array(r.w * r.h).fill(0),
      Array(r.w * r.h).fill(1),
      Array(r.w * r.h).fill(2),
    ],
  }));
  const doc = baseline(rows, {
    engine: "abc",
    version: "0.4.0",
    flags: { ink: 65 },
  });
  assert.equal(doc.expected, 180);
  assert.equal(doc.expected, TARGET);
  assert.deepEqual(doc.modes, MODES);
  assert.equal(doc.records.length, 6);
  assert.ok(doc.records.every((r) => !("path" in r)));
  assert.equal(doc.records[0].grids.length, 3);
  assert.equal(doc.records[0].grids[1].length, 29 * 29);
  assert.equal(doc.records[0].hashes.length, 3);
  assert.match(doc.records[0].hashes[0], /^[0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(doc).includes("private"));
});

test("grid hashes are stable and distinguish different drawings", () => {
  const a = [0, 1, -1, 2];
  assert.equal(hashGrid(a), hashGrid([0, 1, -1, 2]));
  assert.notEqual(hashGrid(a), hashGrid([0, 1, 2, -1]));
});

test("baseline run keeps every condition, stores grids and skips missing or corrupt files", async () => {
  const { dir, manifest, render } = fixture();
  const out = join(dir, "report.html");
  const result = await main(["node", "quality.mjs", manifest, out], {
    render,
    engine: "engine-test.js",
    version: "0.4.0",
  });
  assert.equal(result.code, 0, result.message);
  assert.ok(existsSync(out));
  assert.ok(existsSync(out + ".baseline.json"));
  const doc = JSON.parse(readFileSync(out + ".baseline.json", "utf8"));
  assert.equal(doc.expected, 180);
  assert.equal(doc.modes.length, 3);
  assert.equal(doc.records.length, 18);
  const ok = doc.records.filter((r) => r.status === "成功");
  assert.equal(ok.length, 6);
  assert.equal(doc.records.filter((r) => r.status === "失败").length, 6);
  assert.equal(doc.records.filter((r) => r.status === "跳过").length, 6);
  assert.equal(ok[0].grids.length, 3);
  assert.equal(ok[0].grids[0].length, 29 * 29);
  assert.equal(ok[0].hashes.length, 3);
  assert.ok(!JSON.stringify(doc).includes(dir));
  const html = readFileSync(out, "utf8");
  assert.ok(!html.includes("ok-a.png"));
  assert.ok(!html.includes(".png"));
  assert.ok(!html.includes("S01"));
  assert.match(html, /18/);
  assert.match(html, /6/);
  assert.match(html, /不能宣布质量目标/);
});

test("existing report or baseline is never overwritten", async () => {
  const { dir, manifest, render } = fixture();
  const out = join(dir, "report.html");
  writeFileSync(out, "keep");
  const result = await main(["node", "quality.mjs", manifest, out], {
    render,
    engine: "engine-test.js",
  });
  assert.equal(result.code, 1);
  assert.equal(readFileSync(out, "utf8"), "keep");
});

test("built worker freezes baseline and computes the same real candidate as the application", async (t) => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const { rmSync } = await import("node:fs");
  const { dir, manifest } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = createCanvas(290, 290),
    ctx = c.getContext("2d");
  ctx.fillStyle = "#dcb387";
  ctx.fillRect(20, 20, 250, 250);
  ctx.fillStyle = "#2c2c2c";
  ctx.fillRect(72, 95, 15, 20);
  writeFileSync(join(dir, "ok-a.png"), c.toBuffer("image/png"));
  const path = join(dir, "real.html");
  const result = await main(["node", "quality.mjs", manifest, path]);
  assert.equal(result.summary.overall.ok, 6);
  const { records } = JSON.parse(readFileSync(path + ".baseline.json"));
  for (const r of records.filter((r) => r.status === "成功")) {
    assert.equal(r.candidate.length, r.w * r.h);
    assert.equal(
      r.changed,
      r.candidate.filter((v, i) => v !== r.grids[0][i]).length,
    );
    assert.deepEqual(r.hashes, r.grids.map(hashGrid));
    assert.ok(r.candidate.includes(-1));
    assert.ok(r.candidate.some((i) => i >= 0));
  }
});

test("mini evaluation fixes five sizes, records gaps, rejects cross-split duplicates", async () => {
  const { manifest, render, dir } = fixture();
  const args = ["node", "quality", manifest, join(dir, "mini.html"), "--mini"];
  const r = await main(args, { render });
  assert.equal(r.conditions, 30);
  assert.equal(r.summary.overall.ok, 10);
  const doc = JSON.parse(readFileSync(args[3] + ".baseline.json"));
  assert.deepEqual(
    doc.size.map(([w]) => w),
    [16, 20, 24, 29, 36],
  );
  const { samples } = JSON.parse(readFileSync(manifest));
  writeFileSync(join(dir, "renamed.png"), readFileSync(join(dir, "ok-a.png")));
  writeFileSync(
    manifest,
    JSON.stringify({
      samples: [
        samples[0],
        { ...samples[0], id: "S99", path: "renamed.png", split: "封存" },
      ],
    }),
  );
  for (const flags of [[], ["--mini"]]) {
    const out = join(
      dir,
      flags.length ? "mini-duplicate.html" : "normal-duplicate.html",
    );
    const result = await main(["node", "quality", manifest, out, ...flags], {
      render,
    });
    assert.equal(result.code, 2);
    assert.match(result.message, /不能同时进入调试与封存组/);
    assert(!existsSync(out));
    assert(!existsSync(out + ".baseline.json"));
  }
});
