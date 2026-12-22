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
  flattenPrompt,
  externalSpell,
  EXTERNAL_SPELLS,
  LIMITS,
  RESTYLE_CARDS,
  restyleCard,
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

test("guidance follows completeness: sparse drafts drift further", () => {
  // A sparse draft needs the model to add structure, so it must be allowed to
  // move further from the photo. A nearly complete draft needs the opposite --
  // any drift destroys detail that was already correct.
  const sparse = repairPromptFor(facts({ fill: 0.1 })).strength;
  const half = repairPromptFor(facts({ fill: 0.5 })).strength;
  const almost = repairPromptFor(facts({ fill: 0.9 })).strength;
  assert.ok(sparse > half, `sparse ${sparse} should exceed half ${half}`);
  assert.ok(half > almost, `half ${half} should exceed almost ${almost}`);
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

test("the three restyle cards exist and stay distinct", () => {
  assert.deepEqual(
    RESTYLE_CARDS.map((c) => c.id),
    ["pet-chibi", "portrait-q", "line-clean"],
  );
  for (const card of RESTYLE_CARDS) {
    assert.ok(card.title && card.subtitle, `${card.id} needs user-facing copy`);
    assert.ok(
      card.recommendedMaxColors >= 4 && card.recommendedMaxColors <= 20,
      `${card.id} colour cap ${card.recommendedMaxColors} is not a chart budget`,
    );
    assert.equal(restyleCard(card.id), card);
  }
  assert.throws(() => restyleCard("nope"));
  // Each card must actually ask for something different, or the UI's choice
  // between them is meaningless.
  const prompts = RESTYLE_CARDS.map(
    (c) =>
      c.buildPrompts({ size: 29, isPendant: true, dialect: "affirmative" })
        .prompt,
  );
  assert.equal(new Set(prompts).size, 3);
});

test("restyle cards pin the grid, the flat view and the white background", () => {
  // Same four load-bearing clauses as the repair prompt, for the same reasons:
  // without the grid the result cannot be sampled, without the flat view the
  // sampler walks off the lattice, and a tinted background becomes a phantom
  // silhouette.
  for (const card of RESTYLE_CARDS) {
    const { prompt } = card.buildPrompts({
      size: 24,
      isPendant: true,
      dialect: "affirmative",
    });
    assert.match(
      prompt,
      /24 列 × 24 行/,
      `${card.id} must state the grid size`,
    );
    assert.match(prompt, /正视角/, `${card.id} must demand a front view`);
    assert.match(
      prompt,
      /纯白色背景/,
      `${card.id} must demand a white background`,
    );
    assert.match(prompt, /不要.*文字/, `${card.id} must exclude text`);
    assert.ok(prompt.length <= LIMITS.prompt);
  }
});

test("line-clean stays close to the source while pet-chibi may redraw", () => {
  // This is the one number that differs meaningfully between cards. `line-clean`
  // is a repair -- a high strength destroys the composition it is supposed to
  // preserve -- while `pet-chibi` is asked to change the subject's proportions.
  const byId = Object.fromEntries(RESTYLE_CARDS.map((c) => [c.id, c]));
  const lineClean = byId["line-clean"].buildPrompts({
    size: 29,
    isPendant: true,
    dialect: "affirmative",
  }).strength;
  const pet = byId["pet-chibi"].buildPrompts({
    size: 29,
    isPendant: true,
    dialect: "affirmative",
  }).strength;
  assert.ok(
    lineClean < pet,
    `line-clean ${lineClean} should be below pet ${pet}`,
  );
  for (const card of RESTYLE_CARDS) {
    const s = card.buildPrompts({
      size: 29,
      isPendant: true,
      dialect: "affirmative",
    }).strength;
    assert.ok(
      s >= LIMITS.strengthMin && s <= LIMITS.strengthMax,
      `${card.id} strength ${s} out of the gateway band`,
    );
    // And the card's declared value must be the one actually used, or the UI
    // shows a strength that is not what gets sent.
    assert.equal(s, card.strength);
  }
});

test("restyle cards switch dialect: split negatives vs folded", () => {
  const card = restyleCard("pet-chibi");
  const split = card.buildPrompts({
    size: 24,
    isPendant: true,
    dialect: "split_negative",
  });
  const folded = card.buildPrompts({
    size: 24,
    isPendant: true,
    dialect: "affirmative",
  });

  // Split: a real negative field, no "avoid" text inline.
  assert.ok(
    split.negativePrompt,
    "split dialect must produce a negativePrompt",
  );
  assert.ok(split.prompt.length <= LIMITS.prompt);
  assert.ok(split.negativePrompt.length <= LIMITS.negative);
  assert.ok(
    !/避免出现/.test(split.prompt),
    "split prompt must not fold negatives in",
  );

  // Folded: nothing in the negative field, everything inline.
  assert.equal(folded.negativePrompt, undefined);
  assert.match(folded.prompt, /避免出现/);
  // The folds still have to carry the real faults.
  for (const fault of ["水印", "投影", "写实"])
    assert.match(folded.prompt, new RegExp(fault));
});

test("the keep-note slot survives and cannot blow the budget", () => {
  const card = restyleCard("pet-chibi");
  const withNote = card.buildPrompts({
    size: 24,
    isPendant: true,
    keepNote: "保留红项圈和左耳白斑",
    dialect: "affirmative",
  });
  assert.match(withNote.prompt, /保留红项圈和左耳白斑/);

  // Blank/whitespace notes must not leave an empty "必须保留这些特征：。" clause.
  for (const keepNote of ["", "   "]) {
    const p = card.buildPrompts({
      size: 24,
      isPendant: true,
      keepNote,
      dialect: "affirmative",
    });
    assert.ok(
      !/必须保留这些特征：。/.test(p.prompt),
      "empty note must be dropped",
    );
  }

  // An absurd note has to be truncated, not forwarded to a 400.
  const huge = card.buildPrompts({
    size: 24,
    isPendant: true,
    keepNote: "很长的备注".repeat(200),
    dialect: "affirmative",
  });
  assert.ok(huge.prompt.length <= LIMITS.prompt);
});

test("every restyle card stays inside the budgets across grid sizes", () => {
  for (const card of RESTYLE_CARDS) {
    for (const size of [16, 24, 29, 36, 64, 128]) {
      for (const isPendant of [true, false]) {
        for (const dialect of ["affirmative", "split_negative"]) {
          const p = card.buildPrompts({ size, isPendant, dialect });
          assert.ok(p.prompt.length > 0 && p.prompt.length <= LIMITS.prompt);
          if (p.negativePrompt)
            assert.ok(p.negativePrompt.length <= LIMITS.negative);
        }
      }
    }
  }
});
