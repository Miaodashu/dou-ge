import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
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
  assert.throws(() =>
    m.readWorkDocument({
      ...backup,
      works: [old, { ...old, palette: "wrong" }],
    }),
  );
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
    m.config(5, 4),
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
