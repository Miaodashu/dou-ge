import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './eval'",
    resolveDir: fileURLToPath(new URL("../src/storage", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const {
  createEntry,
  summary,
  report,
  validSample,
  sealedCoverage,
  KEY,
  load,
  save,
  clear,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

function coverageVote(sample, rater, extra = {}) {
  return createEntry({
    sample,
    rater,
    category: "人像",
    decision: "直接用",
    choice: "候选",
    complete: true,
    algo: "quality/1",
    baseline: "base",
    candidate: "candidate",
    snapshot: { config: { w: 29, h: 29 }, paletteId: "test", lock: [] },
    ...extra,
  });
}

function coverageSample(source, trials, extra = {}) {
  return {
    source,
    category: "人像",
    split: "封存",
    excluded: false,
    trials,
    ...extra,
  };
}

test("sealed coverage deduplicates sources and raters and excludes non-qualifying records", () => {
  const votes = (source) =>
    ["R01", "R02", "R03"].map((rater) => coverageVote(source, rater));
  const clean = Array.from({ length: 4 }, (_, i) =>
    coverageSample("S0" + i, votes("S0" + i)),
  );
  const report = sealedCoverage([
    ...clean,
    clean[0],
    coverageSample("DEBUG", votes("DEBUG"), { split: "调试" }),
    coverageSample("EXCLUDED", votes("EXCLUDED"), { excluded: true }),
    coverageSample("CONFLICT", votes("CONFLICT")),
    coverageSample("CONFLICT", votes("CONFLICT"), { category: "宠物" }),
    coverageSample("OVERLAP", votes("OVERLAP")),
    coverageSample("OVERLAP", votes("OVERLAP"), { split: "调试" }),
    coverageSample("S09", [
      coverageVote("S09", "R01"),
      coverageVote("S09", "r01"),
      coverageVote("S09", "R02"),
      coverageVote("S09", "R02", { choice: "基线" }),
      coverageVote("S09", ""),
      coverageVote("S09", "R03", { complete: false }),
      coverageVote("S09", "R04", { algo: "mini/1" }),
      coverageVote("OTHER", "R05"),
    ]),
  ]);
  assert.deepEqual(report[0], {
    category: "人像",
    enrolled: 5,
    covered: 4,
    target: 5,
    ready: false,
  });
  assert.ok(report.slice(1).every((row) => row.covered === 0 && !row.ready));
  assert.equal(
    sealedCoverage([...clean, coverageSample("S09", votes("S09"))])[0].ready,
    true,
  );
});

class Memory {
  constructor() {
    this.map = new Map();
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
  removeItem(k) {
    this.map.delete(k);
  }
}

test("sample codes are anonymous and reject paths or data URLs", () => {
  assert.equal(validSample("S01"), true);
  assert.equal(validSample("PET_07"), true);
  assert.equal(validSample("人像01"), false);
  assert.equal(validSample("/Users/me/photo.jpg"), false);
  assert.equal(validSample("C:\\photos\\a.png"), false);
  assert.equal(validSample("data:image/png;base64,xx"), false);
  assert.equal(validSample(""), false);
  assert.throws(() => createEntry({ sample: "/private/a.png" }));
});

test("entry keeps parameters, versions and both hashes but no image", () => {
  const e = createEntry({
    sample: "S01",
    category: "宠物",
    w: 53,
    h: 61,
    max: 12,
    ink: 65,
    remove: true,
    version: "0.4.0",
    palette: 221,
    algo: "quality/宠物/1",
    baseline: "aaaaaaaa",
    candidate: "bbbbbbbb",
    changed: 9,
    ms: 420,
  });
  assert.equal(e.sample, "S01");
  assert.equal(e.changed, 9);
  assert.equal(e.version, "0.4.0");
  assert.equal(e.palette, 221);
  assert.equal("image" in e, false);
  assert.equal("path" in e, false);
  assert.equal(e.complete, false);
  assert.deepEqual(e.issues, []);
});

test("entries round-trip through storage and survive a corrupt payload", () => {
  const s = new Memory();
  clear(s);
  const e = createEntry({
    sample: "S02",
    category: "人像",
    w: 29,
    h: 29,
    max: 8,
  });
  save(e, s);
  assert.equal(load(s).length, 1);
  s.setItem(KEY, "{not json");
  assert.deepEqual(load(s), []);
  s.setItem(KEY, JSON.stringify({ format: "other", entries: [e] }));
  assert.deepEqual(load(s), []);
});

test("summary separates categories and counts undecided as unfinished", () => {
  const make = (category, decision) =>
    createEntry({
      sample: "S" + Math.random().toString(36).slice(2, 6),
      category,
      w: 29,
      h: 29,
      max: 8,
      decision,
      changed: decision === "直接用" ? 4 : 10,
      ms: 100,
      complete: decision === "直接用",
    });
  const entries = [
    make("人像", "直接用"),
    make("人像", "还要修"),
    make("宠物", "都不满意"),
    make("动漫", undefined),
  ];
  const s = summary(entries);
  assert.equal(s.total, 4);
  assert.equal(s.byCategory.get("人像").直接用, 1);
  assert.equal(s.byCategory.get("人像").还要修, 1);
  assert.equal(s.byCategory.get("宠物").都不满意, 1);
  assert.equal(s.byCategory.get("动漫").未决定, 1);
  assert.equal(s.unfinished, 3);
  assert.equal(s.changed[0].median, 4);
});

test("double reject stays unfinished and never counts as a hand-edit sample", () => {
  const entries = [
    createEntry({
      sample: "S90",
      category: "宠物",
      w: 53,
      h: 61,
      max: 12,
      decision: "都不满意",
      changed: 41,
      ms: 500,
      complete: false,
    }),
    createEntry({
      sample: "S91",
      category: "人像",
      w: 53,
      h: 61,
      max: 12,
      decision: "还要修",
      changed: 17,
      ms: 500,
      complete: false,
    }),
    createEntry({
      sample: "S92",
      category: "动漫",
      w: 53,
      h: 61,
      max: 12,
      decision: "直接用",
      changed: 0,
      ms: 500,
      complete: true,
    }),
  ];
  const s = summary(entries);
  assert.equal(s.unfinished, 2);
  assert.equal(s.changed.length, 1);
  assert.equal(s.changed[0].n, 1);
  assert.equal(s.byCategory.get("宠物").都不满意, 1);
  const html = report(entries, { version: "0.4.0", palette: 221 });
  assert.ok(!html.includes("S90"));
  assert.ok(!html.includes("S91"));
  assert.ok(!html.includes("S92"));
});

test("save uses revision as an optimistic lock and keeps the newest write", () => {
  const s = new Memory();
  clear(s);
  const first = save(
    createEntry({ sample: "S70", category: "人像", w: 29, h: 29, max: 8 }),
    s,
  );
  assert.equal(first.entries[0].revision, 1);
  const stale = { ...first.entries[0] };
  const second = save(first.entries[0], s);
  assert.equal(second.entries[0].revision, 2);
  assert.equal(stale.revision, 1);
  assert.throws(() => save(stale, s));
  const kept = load(s);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].revision, 2);
  assert.equal(kept[0].sample, "S70");
});

test("report contains aggregates only and states what was not measured", () => {
  const e = createEntry({
    sample: "S03",
    category: "动漫",
    w: 53,
    h: 61,
    max: 16,
    decision: "直接用",
    changed: 2,
    ms: 300,
    complete: true,
  });
  const html = report([e], { version: "0.4.0", palette: 221 });
  assert.match(html, /动漫/);
  assert.match(html, /未实测/);
  assert.match(html, /53 × 61/);
  assert.ok(!html.includes("S03"));
  assert.ok(!html.includes("data:image"));
  assert.ok(!html.includes("/Users"));
});

test("pendant votes are stratified and blanks and ties stay outside win rate", () => {
  const entries = ["候选", "候选", "基线", "双拒", "平手", undefined].map(
    (choice) =>
      createEntry({
        sample: "P11",
        algo: "mini/1+join",
        choice,
        category: "动漫",
      }),
  );
  const html = report(entries, { version: "test", palette: 221 });
  assert.match(html, /66.7% \(2\/3\)/);
  assert(!html.includes("P11"));
});

test("paired medians count both sides once independent of the winner", () => {
  const entries = ["候选", "基线"].map((selected, i) => ({
    ...createEntry({
      sample: "P11",
      rater: "AB",
      algo: "mini/1",
      choice: selected,
      selected,
      complete: true,
      changed: i ? 10 : 1,
    }),
    peerChanged: i ? 3 : 8,
  }));
  const html = report(
    [...entries, { ...entries[0], rater: undefined, changed: 200 }],
    { version: "test", palette: 221 },
  );
  assert.match(html, /9 → 2 格 \/ 2 对/);
});
