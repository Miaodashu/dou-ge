import { test } from "node:test";
import assert from "node:assert/strict";
import { build, buildSync } from "esbuild";
import { indexedDB } from "fake-indexeddb";
globalThis.indexedDB = indexedDB;
const code = buildSync({
  entryPoints: ["src/studio/model.ts"],
  format: "esm",
  bundle: true,
  write: false,
}).outputFiles[0].contents;
const m = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
test("project, reference privacy, import bounds and revised progress", () => {
  const p = m.createWork("试作", m.config(3, 2), [1, 2, 1, -1, 1, 1], "图片");
  p.done = [0, 1, 4];
  p.source = "fake";
  p.ref = "fake";
  const q = m.revise(p, [2, 2, 1, -1, -1, 1]);
  assert.deepEqual(q.done, [1]);
  const file = m.fileOf(q);
  assert(!JSON.stringify(file).includes("fake"));
  assert.deepEqual(m.readWork(file).grid, q.grid);
  assert.throws(() => m.readWork({ ...file, grid: [999] }));
});
test("revision conflicts prevent stale writes", async () => {
  const d = await m.readDB();
  await m.commit(d.rev, { ...d, rev: 1 });
  await assert.rejects(m.commit(d.rev, { ...d, rev: 1 }));
});

test("stock gap, spec separation, invalid batch, duplicate use and reversal", () => {
  const p = m.createWork("挂件", m.config(10, 12), Array(120).fill(0), "手绘");
  const key = m.stockKey(p.spec, 0);
  const db = m.ledger(m.empty(), "初始", { [key]: 86 });
  assert.equal(m.materials(p, db)[0].missing, 34);
  assert.equal(m.materials({ ...p, spec: m.specs[1] }, db)[0].missing, null);
  assert.throws(() => m.parseStock("A1,9\nA1,5", p.spec));
  assert.throws(() => m.parseStock("A1,99\nB1,-1", p.spec));
  assert.throws(() => m.ledger(db, "消耗", { [key]: -120 }, p.batch));
  const used = m.ledger(db, "消耗", { [key]: -86 }, p.batch);
  assert.throws(() => m.ledger(used, "消耗", { [key]: 0 }, p.batch));
  const back = m.ledger(
    used,
    "冲销",
    { [key]: 86 },
    undefined,
    used.logs[0].id,
  );
  assert.equal(back.stock[key], 86);
  assert.throws(() =>
    m.ledger(back, "重复", { [key]: 86 }, undefined, used.logs[0].id),
  );
});
test("multi-color stock shortage keeps every balance and ledger entry intact", () => {
  const a = m.stockKey(m.specs[0], 0);
  const b = m.stockKey(m.specs[0], 1);
  const db = m.ledger(m.empty(), "初始", { [a]: 8, [b]: 1 });
  const before = structuredClone(db);
  assert.throws(() => m.ledger(db, "消耗", { [a]: -4, [b]: -2 }, "multi"));
  assert.deepEqual(db, before);
});
test("draw tools preserve boundaries and support clipping preview", async () => {
  const code = buildSync({
    entryPoints: ["src/studio/draw.ts"],
    format: "esm",
    bundle: true,
    write: false,
  }).outputFiles[0].contents;
  const { draw, move, box } = await import(
    "data:text/javascript;base64," + Buffer.from(code).toString("base64")
  );
  const g = [0, -1, 1, 1, -1, -1];
  assert.deepEqual(draw(g, 3, 2, 2, 3, "填充"), [0, -1, 3, 1, -1, -1]);
  assert.deepEqual(draw(g, 3, 2, 2, 3, "换色"), [0, -1, 3, 3, -1, -1]);
  assert.deepEqual(draw(g, 3, 0, 5, 2, "矩形"), Array(6).fill(2));
  assert.deepEqual(
    move(g, 3, box(3, 0, 2), 0, 0, "水平翻转").next,
    [1, -1, 0, 1, -1, -1],
  );
  assert.equal(move(g, 3, box(3, 0, 2), 1, 0, "移动选区").clipped, true);
});
import { createServer } from "node:http";
import { aiService } from "../server/ai.mjs";
test("AI loopback adapter, model probe, confirmation, expiry invalidation and redaction", async (t) => {
  const calls = [];
  const handler = aiService(async (url, init) => {
    calls.push({ url, init });
    if (init.headers.Authorization === "Bearer fake-bad")
      return new Response("fake-bad", { status: 401 });
    return Response.json({ data: [{ b64_json: "YQ==" }] });
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = async (path, body, token = "", site = origin) => {
    const res = await fetch(origin + "/api/studio/" + path, {
      method: "POST",
      headers: {
        Origin: site,
        "X-Douge": "studio",
        "Content-Type": "application/json",
        "X-Studio-Session": token,
      },
      body: JSON.stringify(body),
    });
    const value = await res.json();
    assert(!JSON.stringify(value).includes("fake-"));
    return value;
  };
  const config = { service: "OpenAI", key: "fake-local", model: "mock" };
  assert.ok((await post("test", config, "", "https://else.invalid")).error);
  assert.ok(
    (await post("test", { ...config, service: "https://else.invalid" })).error,
  );
  assert.equal(calls.length, 0);
  assert.ok((await post("test", { ...config, key: "fake-bad" })).error);
  const { token } = await post("test", config);
  assert(token);
  assert.equal(calls.at(-1).init.method, "GET");
  assert.equal(calls.at(-1).init.body, undefined);
  assert.ok((await post("generate", { prompt: "test" }, token)).error);
  const body = { prompt: "test", confirm: true };
  assert.ok((await post("generate", body, token)).image);
  assert.match(calls.at(-1).url, /images\/generations$/);
  assert.ok(
    (
      await post(
        "generate",
        { ...body, image: "data:image/png;base64,YQ==" },
        token,
      )
    ).image,
  );
  assert.match(calls.at(-1).url, /images\/edits$/);
  await post("clear", {}, token);
  assert.ok((await post("generate", body, token)).error);
});

test("old standalone work and library backup import without overwriting identity or restoring images", () => {
  const old = {
    format: "douge/1",
    palette: m.palette,
    name: "旧版挂件",
    cfg: { w: 2, h: 2, max: 8, ink: 65, frame: { x: 0.5, y: 0.5, zoom: 1 } },
    grid: [0, 1, -1, 1],
    original: [0, 0, -1, 1],
    mode: 7,
    stage: "跟拼",
    done: [0, 3],
    ready: [0],
    spec: "MARD · 2.6 mm",
    bw: 29,
    bh: 29,
    id: "old-id",
    batch: "old-batch",
    source: "data:image/png;base64,old-source",
    ref: "data:image/png;base64,old-reference",
    keep: true,
  };
  const single = m.readWorkDocument(old);
  assert.equal(single.kind, "work");
  const w = single.work;
  assert.deepEqual(w.grid, old.grid);
  assert.deepEqual(w.original, old.original);
  assert.deepEqual(w.done, old.done);
  assert.notEqual(w.id, old.id);
  assert.notEqual(w.batch, old.batch);
  assert.equal(w.source, undefined);
  assert.equal(w.ref, undefined);
  const backup = JSON.parse(JSON.stringify(m.workLibraryOf([w])));
  assert.equal(backup.format, "douge-library/1");
  assert.equal(backup.works[0].format, "douge/1");
  const restored = m.readWorkDocument(backup).works[0];
  assert.deepEqual(restored.grid, old.grid);
  assert.notEqual(restored.id, w.id);
  const mixed = m.readWorkDocument({
    ...backup,
    works: [old, { ...old, palette: "wrong" }],
  });
  assert.equal(mixed.skipped, 1);
  assert.deepEqual(mixed.works.map((item) => item.grid), [old.grid]);
});

test("a synchronous IndexedDB write failure preserves its cause and rolls back", async () => {
  const before = await m.readDB();
  const work = m.createWork("未保存", m.config(1), [0], "自由绘制");
  work.name = () => "not structured-cloneable";
  await assert.rejects(
    m.commit(before.rev, {
      ...before,
      rev: before.rev + 1,
      works: [...before.works, work],
    }),
    { name: "DataCloneError" },
  );
  const after = await m.readDB();
  assert.equal(after.rev, before.rev);
  assert.deepEqual(after.works, before.works);
});

test("stockedPaletteIds, perceptual shortage substitute, and extended config persistence", () => {
  const spec = m.specs[0];
  // G1 (#ffe4d3) and G18 (#ffe3d5) are very close skin tones; F5 (#e10328) is vivid red
  const db = m.ledger(m.empty(), "盘点", {
    [spec + "/G1"]: 5,
    [spec + "/G18"]: 100,
    [spec + "/F5"]: 200,
  });
  const stocked = m.stockedPaletteIds(db.stock, spec);
  assert.equal(stocked.length, 3);

  // Palette order is A..E, F, G, H, M -> F5 is stocked[0], G1 is stocked[1], G18 is stocked[2]
  const [f5Idx, g1Idx, g18Idx] = stocked;
  // Work needs 20 of G1 (only 5 in stock -> shortage of 15)
  const work = m.createWork(
    "肤色测试",
    {
      ...m.config(5, 4),
      bgTolerance: 30,
      snap: true,
      minBeads: 3,
      dither: 40,
      allowed: stocked,
    },
    Array(20).fill(g1Idx),
    "图片转图",
  );
  const sub = m.substituteForShortage(work, db, g1Idx);
  assert.ok(sub);
  assert.equal(sub.id, g18Idx);
  assert.ok(sub.deltaE00 < 3);

  // Vivid red F5 with insufficient stock has no close perceptual substitute in {G1, G18}
  const redWork = m.createWork(
    "红色测试",
    m.config(25, 10),
    Array(250).fill(f5Idx),
    "图片转图",
  );
  assert.equal(m.substituteForShortage(redWork, db, f5Idx), null);

  // Round-trip extended Config fields through fileOf -> readWork
  const exported = JSON.parse(JSON.stringify(m.fileOf(work)));
  const imported = m.readWork(exported);
  assert.equal(imported.cfg.bgTolerance, 30);
  assert.equal(imported.cfg.snap, true);
  assert.equal(imported.cfg.minBeads, 3);
  assert.equal(imported.cfg.dither, 40);
  assert.deepEqual(imported.cfg.allowed, stocked);
});

async function bundleStudio(entry) {
  const { outputFiles } = await build({
    entryPoints: [entry],
    format: "esm",
    bundle: true,
    write: false,
    jsx: "automatic",
    loader: { ".css": "empty" },
    plugins: [
      {
        name: "external-react-singleton",
        setup(b) {
          b.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, (args) => ({
            path: import.meta.resolve(args.path),
            external: true,
          }));
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}

test("workbench-ux: config dirty detection covers every conversion parameter", async () => {
  const { cfgEquals, frameEquals } = await bundleStudio("src/studio/NewWork.tsx");
  const base = m.config(24);
  assert.equal(cfgEquals(base, { ...base, frame: { ...base.frame } }), true);
  assert.equal(
    cfgEquals({ ...base, allowed: [1, 2] }, { ...base, allowed: [1, 2] }),
    true,
  );
  assert.equal(cfgEquals(base, { ...base, w: 16 }), false);
  assert.equal(cfgEquals(base, { ...base, max: 32 }), false);
  assert.equal(cfgEquals(base, { ...base, remove: false }), false);
  assert.equal(cfgEquals(base, { ...base, bgTolerance: 40 }), false);
  assert.equal(cfgEquals(base, { ...base, minBeads: 3 }), false);
  assert.equal(cfgEquals(base, { ...base, dither: 20 }), false);
  assert.equal(cfgEquals(base, { ...base, ink: 80 }), false);
  assert.equal(cfgEquals(base, { ...base, allowed: [1, 2] }), false);
  assert.equal(
    cfgEquals({ ...base, allowed: [1, 2] }, { ...base, allowed: [2, 1] }),
    false,
  );
  assert.equal(
    frameEquals(base.frame, { ...base.frame, zoom: 1.2 }),
    false,
  );
  assert.equal(
    frameEquals(base.frame, { ...base.frame, x: 0.4 }),
    false,
  );
  assert.equal(
    frameEquals(base.frame, { ...base.frame, angle: 15 }),
    false,
  );
});

test("workbench-ux: ruler labels thin out without overlapping at any zoom", async () => {
  const { rulerStep, rulerLabels } = await bundleStudio("src/studio/Canvas.tsx");
  assert.equal(rulerStep(30), 1);
  assert.equal(rulerStep(22), 1);
  assert.equal(rulerStep(10), 5);
  assert.equal(rulerStep(5.6), 5);
  assert.equal(rulerStep(5.5), 10);
  assert.equal(rulerStep(3), 10);
  assert.equal(rulerStep(2), 20);
  assert.ok(rulerStep(0.8) >= 20);
  const dense = rulerLabels(24, 30);
  assert.deepEqual(dense, Array.from({ length: 24 }, (_, i) => i));
  for (const [count, cellPx] of [
    [52, 8],
    [96, 3.65],
    [128, 2.1],
    [96, 1.2],
  ]) {
    const labels = rulerLabels(count, cellPx);
    assert.ok(labels.includes(0), "first column must be labelled");
    assert.ok(labels.length >= 2);
    for (let i = 1; i < labels.length; i++) {
      assert.ok(
        (labels[i] - labels[i - 1]) * cellPx >= 22,
        `overlap at ${count}/${cellPx}: ${labels[i - 1]} -> ${labels[i]}`,
      );
    }
    assert.ok(labels.every((i) => i >= 0 && i < count));
  }
});

test("workbench-ux: rulerStep guards zero, negative, NaN and infinite cell widths", async () => {
  const { rulerStep, rulerLabels } = await bundleStudio("src/studio/Canvas.tsx");
  assert.equal(rulerStep(0), 10);
  assert.equal(rulerStep(-5), 10);
  assert.equal(rulerStep(NaN), 10);
  assert.equal(rulerStep(Infinity), 10);
  assert.deepEqual(rulerLabels(0, 0), []);
  assert.ok(rulerLabels(96, NaN).includes(0));
});

test("workbench-ux: rotating the warp quad clockwise keeps corners upright and convex", async () => {
  const { rotateQuadClockwise, rectifyQuadRgba } = await bundleStudio(
    "src/studio/RefQuadWarp.tsx",
  );
  const { isConvexClockwiseQuad } = await bundleStudio(
    "src/algorithm/board-scan.ts",
  );
  const { rotateRgba90Clockwise } = await bundleStudio(
    "src/algorithm/image-rotate.ts",
  );
  const corners = [
    { x: 0, y: 0 },
    { x: 19, y: 0 },
    { x: 19, y: 9 },
    { x: 0, y: 9 },
  ];
  const rotatedCorners = rotateQuadClockwise(corners, 10);
  // Old bottom-left becomes the new top-left, and every corner shifts to the
  // next clockwise quadrant so the quad still starts at TL in the rotated image.
  assert.deepEqual(rotatedCorners, [
    { x: 0, y: 0 },
    { x: 9, y: 0 },
    { x: 9, y: 19 },
    { x: 0, y: 19 },
  ]);
  assert.equal(isConvexClockwiseQuad(rotatedCorners), true);

  // Asymmetric 20x10 source: TL red, TR green, BR yellow, BL blue.
  const sw = 20,
    sh = 10;
  const rgba = new Uint8ClampedArray(sw * sh * 4);
  const put = (x0, y0, r, g, b) => {
    for (let y = y0; y < y0 + 5; y++)
      for (let x = x0; x < x0 + 10; x++) {
        const o = (y * sw + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
  };
  put(0, 0, 255, 0, 0);
  put(10, 0, 0, 255, 0);
  put(10, 5, 255, 255, 0);
  put(0, 5, 0, 0, 255);
  const rot = rotateRgba90Clockwise(rgba, sw, sh);
  assert.equal(rot.width, 10);
  assert.equal(rot.height, 20);
  const out = rectifyQuadRgba(
    rot.rgba,
    rot.width,
    rot.height,
    10,
    20,
    rotatedCorners,
  );
  const px = (cx, cy) => {
    const x = Math.floor((cx + 0.5) * out.cellPx);
    const y = Math.floor((cy + 0.5) * out.cellPx);
    const o = (y * out.width + x) * 4;
    return [out.rgba[o], out.rgba[o + 1], out.rgba[o + 2]];
  };
  // The rectified result stays upright: old BL (blue) is now at top-left.
  assert.deepEqual(px(1, 1), [0, 0, 255]);
  assert.deepEqual(px(8, 1), [255, 0, 0]);
  assert.deepEqual(px(8, 18), [0, 255, 0]);
  assert.deepEqual(px(1, 18), [255, 255, 0]);
});

test("workbench-ux: perspective rectification keeps the canvas aspect and bounds memory", async () => {
  const {
    refWarpOutputSize,
    rectifyQuadRgba,
    defaultQuadCorners,
    rememberRefWarp,
    recallRefWarp,
    refWarpMemorySize,
    resetRefWarpMemory,
  } = await bundleStudio("src/studio/RefQuadWarp.tsx");
  for (const [w, h] of [
    [16, 24],
    [24, 16],
    [29, 29],
    [96, 96],
  ]) {
    const out = refWarpOutputSize(w, h);
    assert.equal(out.width, w * out.cellPx);
    assert.equal(out.height, h * out.cellPx);
    assert.ok(out.width / out.height === w / h);
    assert.ok(out.cellPx >= 8 && out.cellPx <= 24);
  }
  const sw = 80,
    sh = 120;
  const rgba = new Uint8ClampedArray(sw * sh * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200;
    rgba[i + 1] = 80;
    rgba[i + 2] = 40;
    rgba[i + 3] = 255;
  }
  const corners = defaultQuadCorners(sw, sh);
  const warped = rectifyQuadRgba(rgba, sw, sh, 16, 24, corners);
  assert.equal(warped.width, 16 * warped.cellPx);
  assert.equal(warped.height, 24 * warped.cellPx);
  assert.equal(warped.width / warped.height, 16 / 24);
  assert.equal(warped.rgba.length, warped.width * warped.height * 4);
  assert.equal(warped.rgba[0], 200);

  resetRefWarpMemory();
  assert.equal(refWarpMemorySize(), 0);
  const makeEntry = (i) => ({
    rawUrl: "raw-" + i,
    warpedUrl: "warped-" + i,
    corners,
    rotationSteps: 0,
  });
  for (let i = 0; i < 10; i++) rememberRefWarp("work-" + i, makeEntry(i));
  assert.equal(refWarpMemorySize(), 8);
  assert.equal(recallRefWarp("work-0"), undefined);
  assert.equal(recallRefWarp("work-1"), undefined);
  assert.equal(recallRefWarp("work-2").warpedUrl, "warped-2");
  // Recalling work-2 made it the most recent, so work-3 is next to evict.
  rememberRefWarp("work-10", makeEntry(10));
  assert.equal(refWarpMemorySize(), 8);
  assert.equal(recallRefWarp("work-3"), undefined);
  assert.equal(recallRefWarp("work-2").warpedUrl, "warped-2");
  assert.equal(recallRefWarp("work-10").warpedUrl, "warped-10");
  resetRefWarpMemory();
});

test("workbench-ux: export board cuts and badge visibility handle normal and extreme splits", async () => {
  const { exportBoardPlan } = await bundleStudio("src/studio/Make.tsx");
  const mkPart = (sx, sy, cols, rows) =>
    Array.from(
      { length: cols * rows },
      (_, i) => (sy + Math.floor(i / cols)) * 96 + sx + (i % cols),
    );
  const parts4 = [
    mkPart(0, 0, 52, 52),
    mkPart(52, 0, 44, 52),
    mkPart(0, 52, 52, 44),
    mkPart(52, 52, 44, 44),
  ];
  const plan = exportBoardPlan(96, 96, 52, 52, parts4, 400, 400);
  assert.deepEqual(plan.vertical, [52]);
  assert.deepEqual(plan.horizontal, [52]);
  assert.deepEqual(
    plan.badges.map((b) => b.label),
    ["P1", "P2", "P3", "P4"],
  );
  assert.ok(plan.badges.every((b) => b.showBadge));
  const tiny = exportBoardPlan(
    96,
    96,
    8,
    8,
    Array.from({ length: 144 }, () => [0]),
    400,
    400,
  );
  assert.equal(tiny.vertical.length, 11);
  assert.equal(tiny.horizontal.length, 11);
  assert.ok(tiny.badges.every((b) => !b.showBadge));
  const parts4Small = [
    mkPart(0, 0, 48, 48),
    mkPart(48, 0, 48, 48),
    mkPart(0, 48, 48, 48),
    mkPart(48, 48, 48, 48),
  ];
  const smallCanvas = exportBoardPlan(96, 96, 48, 48, parts4Small, 40, 40);
  assert.ok(smallCanvas.badges.every((b) => !b.showBadge));
});

test("reject partial cells and isolate damaged drafts in backups and local storage", async () => {
  const grid = Array(36).fill(0);
  const good = m.createWork("完整", m.config(6), grid, "图片");
  const bad = { ...good, id: "broken", cfg: m.config(8, 4.5) };
  for (const cfg of [bad.cfg, m.config(4.5, 5), m.config(129, 1), m.config(7)]) {
    assert.throws(() => m.createWork("损坏", cfg, grid, "图片"));
    assert.throws(() => m.readWork({ ...m.fileOf(good), cfg }));
  }
  assert.throws(() => m.createWork("过小", m.config(3), Array(9).fill(0), "实拍还原"));
  const recovered = m.readWorkDocument(m.workLibraryOf([bad, good]));
  assert.equal(recovered.skipped, 1);
  assert.deepEqual(recovered.works.map(w => w.grid), [grid]);
  const d = await m.readDB();
  await m.commit(d.rev, { ...d, rev: d.rev + 1, works: [bad, good] });
  const local = await m.readDB();
  assert.deepEqual(local.works.map(w => w.id), [good.id]);
  assert.deepEqual(local.quarantined.map(w => [w.id, w.grid]), [[bad.id, grid]]);
});

test("board slices clip both axes and mirror the whole source before paging", async () => {
  const { boardLayout, boardSource, sliceTile } = await bundleStudio(
    "src/studio/make-tiles.ts",
  );
  const w = 78,
    h = 99;
  const work = {
    cfg: { w, h },
    grid: Array.from({ length: w * h }, (_, i) => i),
    original: Array.from({ length: w * h }, (_, i) => 10000 + i),
  };
  for (const [size, cols, rows, lastW, lastH] of [
    [52, 2, 2, 26, 47],
    [29, 3, 4, 20, 12],
  ]) {
    const layout = boardLayout(w, h, size, size);
    assert.equal(layout.tiles.length, cols * rows);
    const last = layout.tiles.at(-1);
    assert.deepEqual(
      [last.col, last.row, last.x0, last.y0, last.tileW, last.tileH],
      [cols - 1, rows - 1, w - lastW, h - lastH, lastW, lastH],
    );
    for (const original of [false, true]) {
      for (const mirror of [false, true]) {
        const { grid } = boardSource(work, original, mirror);
        const pixel = (x, y) =>
          (original ? 10000 : 0) + y * w + (mirror ? w - 1 - x : x);
        for (let i = 0; i < cols * rows; i++) {
          const tile = sliceTile(layout, i, grid, true);
          const x = (i % cols) * size,
            y = Math.floor(i / cols) * size;
          const tw = Math.min(w - x, size),
            th = Math.min(h - y, size);
          assert.equal(layout.indexAt(x + tw - 1, y + th - 1), i);
          assert.deepEqual(
            [tile.x0, tile.y0, tile.tileW, tile.tileH],
            [x, y, tw, th],
          );
          assert.deepEqual(tile.position(0), { x, y });
          assert.deepEqual(tile.position(tw * th - 1), {
            x: x + tw - 1,
            y: y + th - 1,
          });
          assert.deepEqual(
            tile.data,
            Array.from({ length: tw * th }, (_, k) =>
              pixel(x + (k % tw), y + Math.floor(k / tw)),
            ),
          );
          const row = (r) =>
            Array.from({ length: tw }, (_, k) => pixel(x + k, r));
          const column = (c) =>
            Array.from({ length: th }, (_, k) => pixel(c, y + k));
          assert.deepEqual(tile.seam, {
            top: y ? row(y - 1) : undefined,
            bottom: y + th < h ? row(y + th) : undefined,
            left: x ? column(x - 1) : undefined,
            right: x + tw < w ? column(x + tw) : undefined,
          });
        }
        assert.equal(sliceTile(layout, 0, grid, false).seam, undefined);
      }
    }
  }
  const single = boardLayout(w, h, w, h);
  assert.equal(sliceTile(single, 0, work.grid, true).seam, undefined);
});

test("scan tuning reuses an identical solution and refreshes only affected inputs", async () => {
  const { solveScan } = await bundleStudio("src/studio/scan/scan-geometry.ts");
  const { extractBoardFeatures } = await bundleStudio(
    "src/algorithm/board-scan.ts",
  );
  const cols = 4,
    rows = 4,
    width = 96,
    height = 96;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  const geometry = {
    cols,
    rows,
    width,
    height,
    rgba,
    warpedUrl: "",
    features: extractBoardFeatures(rgba, cols, rows, 24),
  };
  const options = {
    emptySensitivity: 50,
    watermarkInpaint: true,
    allowedPaletteIds: [0, 1],
  };
  const first = solveScan(geometry, options);
  const again = solveScan(first, {
    ...options,
    allowedPaletteIds: [0, 1],
    emptySeedCells: undefined,
    anchors: undefined,
  });
  assert.equal(again, first);
  const tuned = solveScan(first, { ...options, emptySensitivity: 60 });
  assert.notEqual(tuned.result, first.result);
  assert.equal(tuned.features, first.features);
  const masked = solveScan(tuned, {
    ...options,
    emptySensitivity: 60,
    watermarkRegions: [[0, 0, 0.5, 0.5]],
  });
  assert.notEqual(masked.features, tuned.features);
  assert.equal(first.features, geometry.features);
});

test("AC-07: fx wrappers degrade cleanly without WebGL or DOM globals in Node", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const fx = await bundleStudio("src/studio/fx.tsx");
  assert.equal(fx.probeWebGLAvailable(), false);

  // Inactive stage loader renders nothing at all
  assert.equal(
    renderToStaticMarkup(
      React.createElement(fx.PixelMosaicStageLoader, {
        active: false,
        label: "正在生成…",
      }),
    ),
    "",
  );

  // Active stage loader renders static fallback + status label without throwing
  const activeHtml = renderToStaticMarkup(
    React.createElement(fx.PixelMosaicStageLoader, {
      active: true,
      label: "正在生成豆稿…",
      orbState: "shaping",
    }),
  );
  assert.match(activeHtml, /data-fx-loader="active"/);
  assert.match(activeHtml, /data-fx-fallback="true"/);
  assert.match(activeHtml, /正在生成豆稿…/);
  assert.ok(
    !/role="status"/.test(activeHtml),
    "loader overlay must not emit duplicate role=status",
  );

  // BeamAction & BeamPanel preserve child button semantics without browser globals
  const btnHtml = renderToStaticMarkup(
    React.createElement(
      fx.BeamAction,
      { active: true, fullWidth: true },
      React.createElement("button", { type: "button" }, "AI 补丁精修"),
    ),
  );
  assert.match(btnHtml, /AI 补丁精修/);
});

test("scan-guard AC-06: AI capability badges, non-JSON gateway errors, and hostname-aware privacy copy", async () => {
  const ai = await bundleStudio("src/studio/AI.tsx");

  // 1. Hostname-aware privacy copy never falsely claims local-only on public HTTPS domains
  const loopback = ai.describeDeploymentPrivacy("127.0.0.1", false);
  assert.equal(loopback.mode, "loopback");
  assert.match(loopback.aiDialogCopy, /本机回环/);
  assert.match(loopback.uploadStepCopy, /不落盘/);

  const publicSite = ai.describeDeploymentPrivacy("douge.pengonline.com", false);
  assert.equal(publicSite.mode, "public_https");
  assert.match(publicSite.aiDialogCopy, /HTTPS 网关转发至您所选的模型服务商/);
  assert.ok(!/本机回环/.test(publicSite.aiDialogCopy));
  assert.ok(!/本机回环/.test(publicSite.uploadStepCopy));

  const staticPreview = ai.describeDeploymentPrivacy("douge.pengonline.com", true);
  assert.equal(staticPreview.mode, "static_preview");

  // 2. Non-JSON gateway errors distinguish 502/504/413 from unstarted local service
  assert.match(
    ai.classifyNonJsonGatewayError(502, "douge.pengonline.com"),
    /服务网关或上游响应异常（HTTP 502）.*已保留当前豆稿/,
  );
  assert.match(
    ai.classifyNonJsonGatewayError(413, "douge.pengonline.com"),
    /HTTP 413/,
  );
  assert.match(
    ai.classifyNonJsonGatewayError(200, "127.0.0.1"),
    /本机 AI 服务未就绪/,
  );
  assert.match(
    ai.classifyNonJsonGatewayError(200, "douge.pengonline.com"),
    /未启用 AI 网关服务/,
  );

  // 3. Three-tier capability badges (`看图识别` / `局部补丁修正` / `整图重绘`)
  const pureVision = ai.computeCapabilityBadges({
    connected: true,
    visionOnlyProvider: true,
    model: "",
    capabilities: {
      visionAnalyze: true,
      imageGenerate: false,
      referenceImage: false,
      transparentBg: false,
    },
    imageVerified: false,
  });
  assert.deepEqual(
    pureVision.map((b) => [b.title, b.tone]),
    [
      ["看图识别", "ok"],
      ["局部补丁修正", "ok"],
      ["整图重绘", "off"],
    ],
  );

  const unverifiedRedraw = ai.computeCapabilityBadges({
    connected: true,
    visionOnlyProvider: false,
    model: "doubao-seededit-3-0-i2i-250628",
    capabilities: {
      visionAnalyze: true,
      imageGenerate: true,
      referenceImage: true,
      transparentBg: false,
    },
    imageVerified: false,
  });
  assert.equal(unverifiedRedraw[2].title, "整图重绘");
  assert.equal(unverifiedRedraw[2].tone, "warn");
  assert.match(unverifiedRedraw[2].status, /未验证/);
});

test("AC-02: MARD-291/v1 extended archive & stock compatibility while keeping legacy MARD-221 byte-compatible and blocking out-of-bounds tampered saves", async () => {
  // 1) Legacy <=220 work exports with legacy 221 `palette` hash and imports cleanly
  const coreWork = m.createWork("旧色卡兼容", m.config(2, 2), [0, -1, 5, 220], "手绘");
  const coreDoc = m.fileOf(coreWork);
  assert.equal(coreDoc.palette, m.palette);
  const { catalogVersion: _cv, ...legacyDocWithoutCatalog } = coreDoc;
  void _cv;
  assert.deepEqual(m.readWork(legacyDocWithoutCatalog).grid, coreWork.grid);

  // 2) Extended MARD-291 work containing R13 / R17 / R22 round-trips via fileOf / readWork / readDB and parseStock
  const stockDelta = m.parseStock("R17,306\nR22,215\nR13,160", m.specs[0]);
  const dbWithExt = m.ledger(m.empty(), "入库扩展色", stockDelta);
  const r17Key = `${m.specs[0]}/R17`;
  assert.equal(dbWithExt.stock[r17Key], 306);

  // Extract exact indices of R17, R22, R13 via stockedPaletteIds
  const extIds = m.stockedPaletteIds(dbWithExt.stock, m.specs[0]);
  assert.equal(extIds.length, 3);
  assert.ok(extIds.every((id) => id >= 221 && id < 291));

  const extGrid = Array(16).fill(-1);
  extGrid[0] = extIds[0];
  extGrid[1] = extIds[1];
  extGrid[2] = extIds[2];
  const extWork = m.createWork("东坡肉扩展稿", m.config(4, 4), extGrid, "实拍还原");
  const extDoc = m.fileOf(extWork);
  assert.equal(extDoc.catalogVersion, "MARD-291/v1");
  assert.equal(extDoc.palette, m.palette291);
  const reloadedExt = m.readWork(extDoc);
  assert.deepEqual(reloadedExt.grid, extGrid);
  assert.equal(reloadedExt.catalogVersion, "MARD-291/v1");
  const mats = m.materials(reloadedExt, dbWithExt);
  assert.equal(mats.length, 3);
  assert.ok(mats.every((row) => row.missing === 0));

  // 3) Negative cases: out-of-range index 291, -2, legacy-221 claiming index 250, or unknown catalogVersion
  assert.throws(() => m.readWork({ ...extDoc, grid: [291, ...extGrid.slice(1)] }), /不兼容/);
  assert.throws(() => m.readWork({ ...extDoc, grid: [-2, ...extGrid.slice(1)] }), /不兼容/);
  assert.throws(
    () => m.readWork({ ...coreDoc, catalogVersion: "MARD-221/v1", grid: [extIds[0], 0, 0, 0] }),
    /不兼容/,
  );
  assert.throws(() => m.readWork({ ...coreDoc, catalogVersion: "MARD-999/v9" }), /不兼容/);
  assert.throws(() => m.materials({ ...coreWork, catalogVersion: "MARD-999/v9" }, dbWithExt), /色卡版本/);
});

test("scan display groups and pending flags follow grid history without retaining the reference", () => {
  const p = m.createWork("实采", m.config(4,4), Array(16).fill(2), "实拍还原");
  p.ref = "photo-only";
  p.scanAppearance = {version:1,groups:Array(16).fill(0),swatches:["#334455"]};
  p.scanFlags = [{i:4,id:2,source:"inferred"}];
  const grid = p.grid.slice();
  grid[4] = 3;
  const q = m.revise(p,grid);
  assert.equal(q.scanAppearance.groups[4],-1);
  assert.equal(q.scanAppearance.groups[5],0);
  assert.deepEqual(q.scanFlags,[]);
  const doc = m.fileOf(q);
  assert.ok(!JSON.stringify(doc).includes("photo-only"));
  const loaded = m.readWork(doc);
  assert.deepEqual(loaded.scanAppearance,q.scanAppearance);
  const restored = m.revise(loaded,loaded.history[0].grid);
  assert.deepEqual(restored.scanAppearance,p.scanAppearance);
  assert.deepEqual(restored.scanFlags,p.scanFlags);
  assert.throws(()=>m.readWork({...doc,scanAppearance:{...q.scanAppearance,swatches:["red"]}}));
});

test("active card and scan locks survive extended original and history", () => {
  const p=m.createWork("校准",m.config(4,4),Array(16).fill(1),"实拍还原");
  p.catalogVersion="MARD-221/v1";
  p.original=Array(16).fill(265);
  p.scanLocks=[{i:1,id:1,kind:"paint"}];
  p.scanLimit=24;
  p.scanOriginal={w:5,h:6,grid:Array(30).fill(265),catalogVersion:"MARD-291/v1"};
  p.scanFlags=[{i:2,id:1,source:"ai-review",inferred:true}];
  const file=m.fileOf(p);
  const loaded=m.readWork(file);
  assert.equal(loaded.catalogVersion,p.catalogVersion);
  assert.deepEqual(loaded.scanLocks,p.scanLocks);
  assert.equal(loaded.scanLimit,24);
  assert.deepEqual(loaded.scanFlags,p.scanFlags);
  assert.equal(loaded.scanOriginal.grid.length,30);
  assert.throws(()=>m.readWork({...file,scanOriginal:{...p.scanOriginal,w:6}}));
  assert.throws(()=>m.readWork({...file,scanLocks:[{i:1,id:2,kind:"paint"}]}));
  assert.throws(()=>m.fileOf({...p,catalogVersion:"unknown"}));
});

test("bulk substitutions preserve locks, active card and original",()=>{
 const p=m.createWork("scan",m.config(4,4),Array(16).fill(2),"实拍还原");
 p.scanLocks=[{i:0,id:2,kind:"anchor"}];
 p.catalogVersion="MARD-221/v1";
 assert.deepEqual(m.bulkReplace(p,2,265),p.grid);
 const q=m.revise(p,m.bulkReplace(p,2,3));
 assert.equal(q.grid[0],2);
 assert.equal(q.grid[1],3);
 assert.deepEqual(q.scanLocks,p.scanLocks);
 assert.deepEqual(q.original,p.grid);
 assert.deepEqual(q.history[0].scanLocks,p.scanLocks);
});

test("AC-01 & AC-02: MARD-249/v1 solid palette tier allows R1..R28, rejects P/Q/T/Y/ZG optical beads, and skips scanLocks in shortage substitutes", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  assert.equal(
    sha("src/assets/palette.json"),
    "23bf686e30a47f365ebd335f961d1f4a9386dcd6997cf5b34a12b15665aef6c3",
  );
  assert.equal(
    sha("src/assets/palette-mard-291.json"),
    "33304119835c1e0397ccd993f6437b323e3232f0dddc110dc6d4c22c30120a7b",
  );

  const colorCode = buildSync({
    entryPoints: ["src/algorithm/color.ts"],
    format: "esm",
    bundle: true,
    write: false,
  }).outputFiles[0].contents;
  const col = await import(
    "data:text/javascript;base64," + Buffer.from(colorCode).toString("base64")
  );
  assert.equal(col.CATALOG_MARD_249, "MARD-249/v1");
  assert.equal(col.solidPaletteIds.length, 249);
  const r17 = col.paletteCodes.indexOf("R17");
  const p12 = col.paletteCodes.indexOf("P12");
  const zg2 = col.paletteCodes.indexOf("ZG2");
  assert.equal(col.isSolidPaletteId(r17), true);
  assert.equal(col.isSolidPaletteId(p12), false);
  assert.equal(col.isSpecialOpticalPaletteId(p12), true);
  assert.equal(col.isSpecialOpticalPaletteId(zg2), true);
  assert.equal(col.isSpecialOpticalPaletteId(r17), false);

  // MARD-249/v1 archive round-trip with R17 succeeds; tampering P12 fails!
  const grid = Array(16).fill(0);
  grid[0] = r17;
  const w249 = m.createWork("实色249作品", m.config(4, 4), grid, "实拍还原");
  w249.catalogVersion = "MARD-249/v1";
  w249.scanLocks = [{ i: 0, id: r17, kind: "anchor" }];
  const doc249 = m.fileOf(w249);
  assert.equal(doc249.catalogVersion, "MARD-249/v1");
  assert.equal(doc249.palette, m.palette291);
  const loaded249 = m.readWork(doc249);
  assert.equal(loaded249.catalogVersion, "MARD-249/v1");
  assert.deepEqual(loaded249.grid, grid);
  assert.throws(
    () => m.readWork({ ...doc249, grid: [p12, ...grid.slice(1)], scanLocks: undefined }),
    /色卡版本不兼容/,
  );

  // bulkReplace & substituteForShortage under MARD-249/v1 allow R-series, reject P12, and skip scanLocks
  assert.deepEqual(m.bulkReplace(w249, 0, p12), w249.grid);
  const replaced = m.bulkReplace(w249, r17, 1);
  assert.equal(replaced[0], r17, "locked cell 0 must be skipped by bulkReplace");

  // H2 shortage: stock has P12 (optical, closer) and H1 (solid). Under MARD-249/v1, P12 must be excluded!
  const h2 = col.paletteCodes.indexOf("H2");
  const h1 = col.paletteCodes.indexOf("H1");
  const wSub = m.createWork("缺豆平替", m.config(4, 4), [h2, h2, h2, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1], "实拍还原");
  wSub.catalogVersion = "MARD-249/v1";
  wSub.scanLocks = [{ i: 0, id: h2, kind: "anchor" }];
  const db = m.ledger(m.empty(), "入库", {
    [`${wSub.spec}/P12`]: 50,
    [`${wSub.spec}/H1`]: 2, // exactly covers the 2 unlocked H2 cells!
  });
  const sub = m.substituteForShortage(wSub, db, h2);
  assert.ok(sub, "2 unlocked H2 cells should match 2 stocked H1 beads");
  assert.equal(sub.id, h1, "optical P12 must never be suggested under MARD-249/v1");
});
