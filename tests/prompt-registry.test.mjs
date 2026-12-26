// Prompt contracts for the image-model calls.
//
// These tests exist because prompts are the part of this feature that is easiest
// to break invisibly: a refactor can drop the grid size or the "flat front view"
// clause, every unit test on the algorithm still passes, and the only symptom is
// that the model returns a chart which cannot be sampled. So each assertion here
// names the real failure it prevents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  stdin: {
    contents: "export * from './prompt-registry'",
    resolveDir: fileURLToPath(new URL("../src/studio", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
});
const {
  repairPromptFor,
  orthographicCleanPromptFor,
  flattenPrompt,
  externalSpell,
  EXTERNAL_SPELLS,
  LIMITS,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

const facts = (over = {}) => ({
  cols: 53,
  rows: 78,
  fill: 0.48,
  colors: 23,
  lowConfidence: 210,
  kind: "pegboard_wip",
  ...over,
});

test("the repair prompt pins the grid size and the flat front view", () => {
  const p = repairPromptFor(facts());
  // Without the grid size the model returns a plausible chart at a resolution
  // that cannot be sampled back onto the lattice.
  assert.match(p.affirmative, /53 列 × 78 行/);
  // Without "flat front view" it reintroduces the photo's perspective and the
  // sampler walks off the grid.
  assert.match(p.affirmative, /正视角/);
  assert.match(p.affirmative, /无透视/);
  // Without the anti-beautify clause it redraws its own character instead.
  assert.match(p.affirmative, /不要美化/);
  assert.match(p.affirmative, /不要换风格/);
  // The sampler reads near-white as empty, so the background must be white.
  assert.match(p.affirmative, /纯白色背景/);
  assert.match(p.affirmative, /#FFFFFF/);
  // Background mat lines and shadows must be named explicitly for ironed pieces.
  assert.match(p.negative, /方格线/);
  assert.match(p.negative, /阴影/);
});

test("the repair prompt never feeds broken local-draft statistics back to the model", () => {
  // A misread cutting mat can make the local draft 80% full of phantom beads.
  // Saying "already detected ~80% / 3 colours, keep them" orders the model to
  // preserve the mistake. The prompt must describe only the photo and the VLM's
  // intrinsic colours.
  const p = orthographicCleanPromptFor({
    ...facts({ fill: 0.83, colors: 3, lowConfidence: 400 }),
    dominantColors: ["蟹壳红 #c0392b", "F5", "H1 白"],
  });
  assert.ok(
    !/已判出/.test(p.affirmative),
    "local draft statistics must not leak into the prompt",
  );
  assert.ok(!/83%/.test(p.affirmative), "fill percentage must not leak");
  assert.ok(!/3 种颜色/.test(p.affirmative), "colour count must not leak");
  // The VLM's intrinsic palette is legitimate guidance and must survive.
  assert.match(p.affirmative, /主色参考/);
  assert.match(p.affirmative, /蟹壳红 #c0392b/);
  assert.match(p.affirmative, /F5/);
});

test("the repair prompt always fits the gateway budgets", () => {
  // Sweep the extremes rather than one case: the builder trims clauses, so the
  // budget has to hold for every combination, not just the middle.
  for (const cols of [16, 29, 52, 100]) {
    for (const rows of [16, 29, 52, 100]) {
      for (const fill of [0, 0.02, 0.5, 0.99, 1]) {
        for (const colors of [1, 8, 40, 120]) {
          for (const kind of ["pegboard_wip", "ironed_piece"]) {
            const p = repairPromptFor({
              cols,
              rows,
              fill,
              colors,
              lowConfidence: 0,
              kind,
            });
            assert.ok(
              p.affirmative.length > 0 && p.affirmative.length <= LIMITS.prompt,
              `affirmative ${p.affirmative.length} over ${LIMITS.prompt} at ${cols}x${rows}`,
            );
            assert.ok(
              p.negative.length > 0 && p.negative.length <= LIMITS.negative,
              `negative ${p.negative.length} over ${LIMITS.negative}`,
            );
            // Negative folding must also respect the *prompt* budget.
            const flat = flattenPrompt(p);
            assert.ok(
              flat.length <= LIMITS.prompt,
              `flattened ${flat.length} over ${LIMITS.prompt}`,
            );
            assert.ok(
              p.strength >= LIMITS.strengthMin &&
                p.strength <= LIMITS.strengthMax,
              `strength ${p.strength} out of band`,
            );
          }
        }
      }
    }
  }
});

test("strength is fixed per photo kind and ignores broken draft fill", () => {
  // The local draft is most broken precisely when the model is needed (a mat
  // misread as 95% full). Feeding that broken fill into guidance ordered the
  // model to preserve the mistake, so guidance is now a fixed per-kind value.
  const ironedSparse = repairPromptFor(
    facts({ fill: 0.05, kind: "ironed_piece" }),
  ).strength;
  const ironedDense = repairPromptFor(
    facts({ fill: 0.95, kind: "ironed_piece" }),
  ).strength;
  assert.equal(ironedSparse, ironedDense);
  assert.equal(ironedSparse, 0.48);
  const wipSparse = repairPromptFor(
    facts({ fill: 0.05, kind: "pegboard_wip" }),
  ).strength;
  const wipDense = repairPromptFor(
    facts({ fill: 0.95, kind: "pegboard_wip" }),
  ).strength;
  assert.equal(wipSparse, wipDense);
  assert.equal(wipSparse, 0.44);
});

test("ironed pieces get no peg instructions", () => {
  // A melted piece has no pegs and no hole shadows. Telling the model about pegs
  // there is not merely useless: it invents a pegboard that is not in the photo.
  const wip = repairPromptFor(facts({ kind: "pegboard_wip" }));
  const ironed = repairPromptFor(facts({ kind: "ironed_piece" }));
  assert.match(wip.affirmative, /空钉位要画成纯白色空格/);
  assert.ok(
    !/空钉位要画成纯白色空格/.test(ironed.affirmative),
    "ironed prompt must not carry the pegboard positive instruction",
  );
  // The word 钉 may still appear -- but only inside a negation, never as an
  // instruction to draw one.
  assert.ok(
    !/不要把钉柱画成豆子/.test(ironed.affirmative),
    "ironed prompt must not warn about drawing peg posts",
  );
  assert.match(ironed.affirmative, /不要把孔洞画成黑点/);
  assert.match(ironed.negative, /钉板/);
  assert.notEqual(wip.negative, ironed.negative);
});

test("the negative prompt names the faults that actually shipped", () => {
  const p = repairPromptFor(facts());
  // Each of these corresponds to a reported failure mode.
  for (const fault of ["文字", "水印", "透视", "美化", "照片感", "3D 渲染"]) {
    assert.ok(
      p.negative.includes(fault),
      `negative prompt should suppress "${fault}"`,
    );
  }
});

test("flattening folds negatives into the affirmative text", () => {
  // Vendors that ignore `negative_prompt` (Gemini, most OpenAI-compatible image
  // endpoints) only see one string, so the negatives have to travel inline.
  const p = repairPromptFor(facts());
  const flat = flattenPrompt(p);
  assert.match(flat, /避免出现/);
  assert.ok(
    flat.includes(p.negative.slice(0, 8)),
    "the negative terms must survive flattening",
  );
  assert.ok(flat.length <= LIMITS.prompt);
});

test("external spells are generated per grid size", () => {
  const targets = Object.keys(EXTERNAL_SPELLS);
  assert.deepEqual(targets.sort(), ["cartoonify", "clean-lines", "repair"]);
  for (const t of targets) {
    const small = externalSpell(t, 29, 29);
    const large = externalSpell(t, 78, 104);
    // The grid size is the one thing a user pastes into a chat app and cannot
    // correct afterwards without rewriting the whole prompt.
    assert.match(small, /29 列 × 29 行/);
    assert.match(large, /78 列 × 104 行/);
    // Scale guidance has to change with size, or a 104-row prompt asks for the
    // chunky minimal shapes that only suit a 29-row chart.
    assert.notEqual(small, large);
    for (const text of [small, large]) {
      assert.match(text, /正视角/);
      assert.match(text, /不要.*文字/);
    }
  }
});

test("AC-05: confirmed palette codes + HEX override stale guesses in both repairPromptFor and externalSpell", () => {
  const confirmed = ["H7 #000000", "F5 #E10328", "A4 #FFF066"];
  const p = repairPromptFor({
    ...facts(),
    dominantColors: ["脏杂色 ZZ99 #123456"],
    confirmedColors: confirmed,
  });
  assert.match(p.affirmative, /严格限定仅使用以下已确认拼豆色号/);
  assert.match(p.affirmative, /H7 #000000/);
  assert.match(p.affirmative, /F5 #E10328/);
  assert.match(p.affirmative, /A4 #FFF066/);
  assert.ok(
    !p.affirmative.includes("ZZ99"),
    "stale unconfirmed colour must not leak when confirmedColors is provided",
  );
  assert.ok(flattenPrompt(p).length <= LIMITS.prompt);

  const spell = externalSpell("repair", 24, 24, confirmed);
  assert.match(spell, /24 列 × 24 行/);
  assert.match(spell, /H7 #000000/);
  assert.match(spell, /F5 #E10328/);
});
