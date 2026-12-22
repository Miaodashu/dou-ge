// Every prompt the product sends to an image model, in one place.
//
// Prompts were previously string literals scattered next to their call sites.
// That made three things impossible, all of which matter for a feature whose
// whole value is "the model returns something usable":
//
//   1. no contract to test -- a prompt could lose the grid size or the "flat
//      front view" clause in a refactor and nothing would fail;
//   2. no adaptivity -- the same sentence went to a 13-colour finished piece and
//      a 52-colour half-built board, though those need opposite instructions;
//   3. no budget -- the server rejects prompts over 2200 chars and negative
//      prompts over 600, and that limit was discovered at request time.
//
// So prompts are data here: a small set of `facts` in, a validated
// `{ affirmative, negative, strength }` out. The call site stays thin.
//
// The wording rules below are not stylistic preferences. Each one exists because
// the named failure actually happened while tuning against the real fixtures.

export type RepairFacts = {
  cols: number;
  rows: number;
  // How much of the board is already occupied, 0..1. Drives how loudly the
  // prompt insists on "keep the figure, it is mostly correct".
  fill: number;
  // Distinct bead colours in the current draft.
  colors: number;
  // Cells the classifier could not prove either way.
  lowConfidence: number;
  // `pegboard_wip` (a board with pegs showing) vs `ironed_piece` (a melted piece
  // on a plain surface). Ironed pieces have no pegs, no hole shadows and no board
  // grid, so instructions about pegs are actively wrong for them.
  kind: "pegboard_wip" | "ironed_piece";
  // The user restricted the palette to in-stock colours.
  stockOnly?: boolean;
  // Palette codes present, for naming the actual plastics. Optional because the
  // caller may not have them resolved.
  colorNames?: readonly string[];
};

export type CraftPrompt = {
  affirmative: string;
  // Sent as `negative_prompt` on vendors that accept it, and appended to the
  // affirmative text on vendors that do not.
  negative: string;
  // Img2Img guidance scale. Low values let the model drift from the photo; high
  // values make it copy the photo's perspective and lighting back in. The band
  // that produced usable charts was 0.35..0.6.
  strength: number;
};

// Server-side budgets. Kept here so a prompt can never be constructed that the
// gateway will reject -- the failure belongs in a unit test, not in front of a
// user who just waited 20 seconds for a model call.
export const LIMITS = {
  // ai.mjs: `b.prompt.length > 2200` -> 400.
  prompt: 2200,
  // Enforced by ai.mjs for the optional negativePrompt field.
  negative: 600,
  strengthMin: 0.2,
  strengthMax: 0.9,
} as const;

// Cheap, deterministic length estimate used by the builders below. The budget is
// measured in JS string length, exactly as the server measures it, so counting
// code points would be wrong for the emoji/CJK mix these prompts use.
export function promptLength(s: string): number {
  return s.length;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// Trim trailing clauses until the text fits, on a sentence boundary. Dropping
// whole trailing rules is safe because they are ordered by importance; cutting
// mid-sentence would produce a prompt that reads as broken to the model.
function fit(text: string, max: number): string {
  if (text.length <= max) return text;
  const parts = text.split(/(?<=。)/);
  let out = "";
  for (const p of parts) {
    if ((out + p).length > max) break;
    out += p;
  }
  // Nothing fit as a whole sentence: hard-slice as the last resort rather than
  // sending something the gateway will reject.
  return out || text.slice(0, max);
}

// ---------------------------------------------------------------------------
// Photo -> bead chart repair
// ---------------------------------------------------------------------------

// The core of the feature: turn a rectified photo into a *samplable* flat chart.
//
// Four clauses are load-bearing, each because removing it broke a real run:
//   1. `cols x rows` -- without it the model returns a plausible chart at a
//      resolution that cannot be sampled back onto the lattice;
//   2. `扁平正视角` -- without it the model reintroduces the photo's perspective
//      and the sampler walks off the grid;
//   3. `不要美化 / 不要换风格` -- "enhance" makes it redraw its own character,
//      which is the single most common complaint about this kind of tool;
//   4. `纯白色背景` -- the sampler reads near-white as an empty cell, so a
//      tinted or gradient background turns into a phantom silhouette.
export function repairPromptFor(facts: RepairFacts): CraftPrompt {
  const { cols, rows, fill, colors, kind } = facts;
  const pct = Math.round(fill * 100);

  const surface =
    kind === "pegboard_wip"
      ? "拼豆钉板半成品实拍照片（能看到钉板与空钉）"
      : "已熨烫成型的拼豆成品照片（表面平整、无钉板、无钉孔）";

  const affirmative = fit(
    [
      `把这张${surface}还原成一张扁平的拼豆图纸：${cols} 列 × ${rows} 行的规则网格，正视角，完全无透视、无阴影、无反光、无镜头畸变。`,
      "每一格画一颗圆形拼豆，豆子之间留清晰缝隙，豆心可留一个小圆孔；空白格留纯白色。",
      "严格保持原图的人物轮廓、姿态、构图与每一块颜色分布，不要美化、不要换风格、不要重绘成插画、不要添加或删除元素。",
      `当前自动识别已判出约 ${pct}% 的格位、${colors} 种颜色：请以这些已判出的格位为基准修补，不要推翻整体构图。`,
      "把断开的外轮廓接上、把被遮挡或漏掉的内部格位补齐、把噪点碎色并成整块平涂。",
      kind === "pegboard_wip"
        ? "空钉位要画成纯白色空格，不要把钉柱画成豆子。"
        : "熨烫件没有钉孔，不要把孔洞画成黑点。",
      "纯白色背景，主体完整位于画面内，四周留出一格空白边。",
      "不要任何文字、字母、数字、水印、签名、边框、标尺或网格线。",
    ].join(""),
    LIMITS.prompt,
  );

  const negative = fit(
    [
      "文字，字母，数字，水印，签名，logo，边框，网格线，标尺，图例，色号标签，",
      "照片感，真实照片，景深，虚化，镜头光晕，反光，投影，明暗渐变，环境光，",
      "透视，俯拍，倾斜，旋转，梯形变形，桶形畸变，",
      "写实渲染，3D 渲染，塑料质感，珠子高光，金属反光，",
      "美化，插画化，动漫化，换风格，重绘，换脸，改造型，添加配饰，添加背景元素，",
      "渐变色，柔和过渡，抗锯齿模糊，噪点，杂色，碎色块，",
      facts.kind === "pegboard_wip"
        ? "把钉柱画成豆子，把钉板缝隙画成豆子，棋盘格背景。"
        : "钉孔，钉板，钉柱，棋盘格背景。",
    ].join(""),
    LIMITS.negative,
  );

  // Guidance: a sparse draft needs the model to add structure, so it should be
  // allowed to move further from the photo. A nearly complete draft needs the
  // opposite -- any drift destroys detail that was already correct.
  const strength = clamp(
    fill < 0.25 ? 0.62 : fill < 0.55 ? 0.52 : fill < 0.8 ? 0.42 : 0.34,
    LIMITS.strengthMin,
    LIMITS.strengthMax,
  );

  return { affirmative, negative, strength };
}

// Some vendors ignore `negative_prompt` entirely (Gemini, and most
// OpenAI-compatible image endpoints). For those the negatives have to be folded
// into the affirmative text as "avoid ..." clauses, or the model never sees them.
export function flattenPrompt(p: CraftPrompt): string {
  const merged = `${p.affirmative}避免出现：${p.negative}`;
  return fit(merged, LIMITS.prompt);
}

// ---------------------------------------------------------------------------
// External spells
// ---------------------------------------------------------------------------
//
// A different job: these are copy-paste prompts for consumer chat/image apps
// (豆包, 即梦, 元宝) that users reach for when they have no API key. They are
// written for a human to paste, so the wording is deliberately chatty and the
// grid size is spelled out in the way those tools respond to best.

export type SpellTarget = "repair" | "cartoonify" | "clean-lines";

export const EXTERNAL_SPELLS: Record<
  SpellTarget,
  { label: string; blurb: string }
> = {
  repair: {
    label: "实拍照片转拼豆图纸",
    blurb: "手里有实物照片，想得到一张能照着拼的图纸",
  },
  cartoonify: {
    label: "来图萌化 Q 版",
    blurb: "有人像或宠物照片，想变成圆头大眼的拼豆风格",
  },
  "clean-lines": {
    label: "糊图修线去杂",
    blurb: "图片太糊、背景太乱，想先清理再转图纸",
  },
};

export function externalSpell(
  target: SpellTarget,
  cols: number,
  rows: number,
): string {
  const grid = `${cols} 列 × ${rows} 行`;
  const scale =
    cols * rows <= 900
      ? "小尺寸图纸，主体要占满画面、轮廓粗、色块大、五官极简，不要细碎装饰。"
      : cols * rows <= 2500
        ? "中等尺寸图纸，主体居中偏大，外轮廓连贯，减少细碎纹理。"
        : "大尺寸图纸，主体清晰，分区色块明确，明暗过渡控制在少量色阶内。";

  if (target === "cartoonify") {
    return [
      `把这张照片里的主体改画成 Q 版拼豆风格：圆头、大眼、比例夸张可爱，但必须保留原照片的五官特征、发型、服装颜色和标志性配饰，让人一眼认出是同一个人/同一只宠物。`,
      scale,
      `画面按 ${grid} 的规则网格来构思，每个格子一颗圆豆，色块平整、边界清晰。`,
      "扁平正视角，无透视、无阴影、无反光。纯白色背景，主体完整在画面内。",
      "不要文字、水印、边框、网格线，不要写实照片感，不要 3D 渲染。",
    ].join("\n");
  }

  if (target === "clean-lines") {
    return [
      "把这张图片清理成适合做拼豆图纸的干净扁平图：去掉背景杂物，把模糊的边缘重新描成连贯清晰的外轮廓，把零散噪点和杂色并成整块平涂色。",
      "保持原图主体的姿态、构图和颜色关系不变，只做结构清理，不要重画成别的角色、不要改风格。",
      scale,
      `画面按 ${grid} 的规则网格来构思，每个格子一颗圆豆。`,
      "扁平正视角，无透视、无阴影、无反光。纯白色背景，主体完整在画面内。",
      "不要文字、水印、边框、网格线，不要写实照片感。",
    ].join("\n");
  }

  return [
    "把这张拼豆实物照片还原成一张可以直接照着拼的图纸。",
    `按 ${grid} 的规则网格来画，每一格一颗圆豆，豆子之间留清晰缝隙，空白格留纯白色。`,
    "严格保持原图的人物轮廓、姿态、构图和每一块颜色分布，把断开的外轮廓接上、把漏掉的格子补齐、把噪点碎色并成整块平涂。不要美化、不要换风格、不要重绘成插画、不要添加或删除元素。",
    scale,
    "扁平正视角，完全无透视、无阴影、无反光。纯白色背景，主体完整在画面内，四周留一格空白边。",
    "不要文字、字母、数字、水印、边框、标尺或网格线。",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Controlled restyle cards (Img2Img)
// ---------------------------------------------------------------------------
//
// The repair prompt above assumes the source is already a chart. These three
// assume the opposite: the source is a *photo*, and the model is being asked to
// reconstruct it. That is the one thing a local algorithm genuinely cannot do --
// a 24x24 pendant cannot carry fur texture, so a real cat photo has to be
// redrawn as flat colour blocks before it is worth converting.
//
// Three cards, not a free-text box. The reason is not convenience: an open
// prompt on an Img2Img endpoint reliably produces a redraw of a *different*
// character, and the user has no way to tell that happened until they have
// already spent the call. Each card is a fixed reconstruction contract with one
// optional free-text slot for a feature the user wants preserved.

export type RestyleCardId = "pet-chibi" | "portrait-q" | "line-clean";

// How a vendor wants to receive the negative terms. Vendors with a native
// `negative_prompt` field get them separately; the rest need them folded in, or
// the model never sees them at all (it does not error -- it just carries on
// drawing watermarks).
export type PromptDialect = "affirmative" | "split_negative";

export type RestyleCard = {
  id: RestyleCardId;
  title: string;
  subtitle: string;
  // Colours beyond this stop being a hand-designed chart and start being a
  // quantiser artefact. The UI seeds its colour cap with it.
  recommendedMaxColors: number;
  // Img2Img guidance per card. `line-clean` has to stay close to the source --
  // it is a repair, not a redraw -- while `pet-chibi` is asked to change the
  // proportions of the subject, which needs room to move.
  strength: number;
  buildPrompts: (opts: {
    size: number;
    isPendant: boolean;
    // One line of "keep this" from the user, e.g. "保留红项圈和左耳白斑".
    keepNote?: string;
    dialect: PromptDialect;
  }) => { prompt: string; negativePrompt?: string; strength: number };
};

// The negatives that are true for all three cards. Each corresponds to a fault
// that shipped: fur texture survives quantisation as grey mush, a soft shadow
// becomes a second figure, and "photorealistic" is what a model produces when it
// decides to ignore the flat-fill instruction.
const ALL_CARD_NEGATIVE =
  "写实毛发纹理，摄影质感，景深虚化，柔和渐变阴影，地面投影，复杂背景，场景元素，文字，字母，数字，水印，签名，logo，边框，网格线，照片感，3D 渲染，塑料质感，珠光高光，金属反光，多个人物，多余肢体，畸变的脸，模糊，噪点，JPEG 压缩块";

// A flat, front-lit, white-background reconstruction contract.
//
// The trailing clauses are the ones the *converter* needs rather than the user:
//   * `纯白色背景` -- the sampler reads near-white as an empty cell, so a tinted
//     or gradient background becomes a phantom silhouette;
//   * `四周留一格空白边` -- without it the subject runs to the frame edge and the
//     auto-trim has no background left to anchor on;
//   * `不要文字` -- a caption or watermark becomes beads, and it is unrecoverable
//     after conversion because it is not distinguishable from the figure.
function restylePrompt(
  body: string,
  opts: {
    size: number;
    isPendant: boolean;
    keepNote?: string;
    dialect: PromptDialect;
    // Carried through so the card declares its guidance once, on the card,
    // rather than duplicating the number at the call site.
    strength: number;
  },
): { prompt: string; negativePrompt?: string; strength: number } {
  const { size, isPendant, keepNote, dialect, strength } = opts;
  const grid = `${size} 列 × ${size} 行`;
  const scale = isPendant
    ? "主体要占满画面、轮廓粗、色块大、五官极简，不要细碎装饰或背景物件。"
    : "主体居中偏大，外轮廓连贯，分区色块明确，减少细碎纹理。";

  const note = keepNote?.trim()
    ? `必须保留这些特征：${keepNote.trim().slice(0, 80)}。`
    : "";

  const affirmative = fit(
    [
      body,
      scale,
      note,
      `画面按 ${grid} 的规则网格来构思，每个格子一颗圆豆，色块平整、边界清晰、同一色块内不要渐变。`,
      "扁平正视角，无透视、无阴影、无反光，纯白色背景，主体完整位于画面内，四周留出一格空白边。",
      "不要任何文字、字母、数字、水印、签名、边框、标尺或网格线。",
    ]
      .filter(Boolean)
      .join(""),
    LIMITS.prompt,
  );

  if (dialect === "split_negative")
    return {
      prompt: affirmative,
      negativePrompt: fit(ALL_CARD_NEGATIVE, LIMITS.negative),
      strength,
    };

  // Folded dialect: the negatives have to become part of the positive text, and
  // the *whole thing* still has to fit the prompt budget, so `fit` runs on the
  // merged string rather than on each half.
  return {
    prompt: fit(`${affirmative}避免出现：${ALL_CARD_NEGATIVE}`, LIMITS.prompt),
    strength,
  };
}

const PET_CHIBI: RestyleCard = {
  id: "pet-chibi",
  title: "萌宠大头章",
  subtitle: "猫狗小宠生活照 → 圆头大眼的挂件底稿",
  recommendedMaxColors: 10,
  strength: 0.68,
  buildPrompts: (opts) =>
    restylePrompt(
      "把这张宠物照片改画成 Q 版拼豆风格的萌宠大头章：提取毛色的分界、耳朵形状和身上的配饰，归纳成 6 到 10 种纯平涂色块（flat cel-shading），加闭合的粗黑外轮廓，把眼睛适度放大变圆但不改变眼色。",
      { ...opts, strength: 0.68 },
    ),
};

const PORTRAIT_Q: RestyleCard = {
  id: "portrait-q",
  title: "Q 版半身头像",
  subtitle: "情侣照 / 爱豆照 / 自拍 → 2 头身日系扁平贴纸风",
  recommendedMaxColors: 12,
  strength: 0.6,
  buildPrompts: (opts) =>
    restylePrompt(
      "把这张人物照片改画成 2 头身的 Q 版半身头像：保留发型轮廓、发色、眼镜和服装领口这些能认出是谁的特征，转成日系扁平矢量贴纸风，面部不要阴影杂色，五官简化并提高对比。",
      { ...opts, strength: 0.6 },
    ),
};

const LINE_CLEAN: RestyleCard = {
  id: "line-clean",
  title: "糊图修线去杂",
  subtitle: "模糊网图 / 老旧表情包 → 边缘清晰的可转图纸",
  recommendedMaxColors: 14,
  strength: 0.35,
  buildPrompts: (opts) =>
    restylePrompt(
      "严格保持原图的主体构图与比例不变（高图像忠实度），只做清理：清除 JPEG 噪点、渐变杂光与模糊的抗锯齿边缘，把色块拉平，把断开的外轮廓黑线补齐连上，把零散杂色并成整块平涂。不要重画成别的角色、不要改风格、不要增删元素。",
      { ...opts, strength: 0.35 },
    ),
};

export const RESTYLE_CARDS: readonly RestyleCard[] = [
  PET_CHIBI,
  PORTRAIT_Q,
  LINE_CLEAN,
];

export function restyleCard(id: RestyleCardId): RestyleCard {
  const found = RESTYLE_CARDS.find((c) => c.id === id);
  if (!found) throw Error(`未知的重构卡：${id}`);
  return found;
}
