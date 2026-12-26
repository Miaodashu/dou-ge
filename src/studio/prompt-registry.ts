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
  // Intrinsic colours reported by the VLM (semantic names, hex, or MARD codes).
  // These describe the real subject, not a possibly broken local draft.
  dominantColors?: readonly string[];
  // User-confirmed MARD palette entries (e.g. "H7 #000000"), strictly enforced
  // when `useConfirmedPalette` or `stockOnly` is active.
  confirmedColors?: readonly string[];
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
//
// Deliberately NOT included: statistics from the local draft (fill %, colour
// count). Those came from a classifier that is broken precisely when the user
// needs the model's help; feeding them in turns a wrong reading into an
// instruction to preserve it (e.g. a mat full of phantom beads tells the model
// to keep the whole background). The prompt describes only the photo and the
// VLM's intrinsic colours.
export function orthographicCleanPromptFor(facts: RepairFacts): CraftPrompt {
  const { cols, rows, kind } = facts;

  const surface =
    kind === "pegboard_wip"
      ? "拼豆钉板半成品实拍照片（能看到钉板与空钉）"
      : "已熨烫成型的拼豆成品照片（表面平整、无钉板、无钉孔）";

  const confirmed = (facts.confirmedColors ?? [])
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 20);
  const colors = [
    ...(facts.colorNames ?? []),
    ...(facts.dominantColors ?? []),
  ]
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 16);
  const colorHint = confirmed.length
    ? `严格限定仅使用以下已确认拼豆色号平涂（严禁混入色表外的杂色）：${confirmed.join("、")}。`
    : colors.length
      ? `主色参考：${colors.join("、")}。`
      : "";

  const affirmative = fit(
    [
      `把这张${surface}还原成一张扁平的拼豆图纸：${cols} 列 × ${rows} 行的规则网格，正视角，完全无透视、无阴影、无反光、无镜头畸变。`,
      "每一格画一颗圆形拼豆，豆子之间留清晰缝隙，豆心可留一个小圆孔；空白格留纯白色。",
      "严格保持原图的主体轮廓、姿态、构图与每一块颜色分布，不要美化、不要换风格、不要重绘成插画、不要添加或删除元素。",
      "把断开的外轮廓接上、把被遮挡或漏掉的内部格位补齐、把噪点碎色并成整块平涂。",
      kind === "pegboard_wip"
        ? "空钉位要画成纯白色空格，不要把钉柱画成豆子。"
        : "熨烫件没有钉孔，不要把孔洞画成黑点。",
      "纯白色背景（#FFFFFF），不要底纸方格线、刻度或桌面纹理，主体完整位于画面内且紧贴网格边缘。",
      "不要任何文字、字母、数字、水印、签名、边框、标尺或网格线。",
      colorHint,
    ]
      .filter(Boolean)
      .join(""),
    LIMITS.prompt,
  );

  const negative = fit(
    [
      "文字，字母，数字，水印，签名，logo，边框，网格线，标尺，图例，色号标签，",
      "切割垫方格线，底纸方格，桌面纹理，刻度线，阴影，投影，手影，暗角，",
      "照片感，真实照片，景深，虚化，镜头光晕，反光，明暗渐变，环境光，",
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

  // Guidance is fixed per photo kind. It deliberately ignores the local
  // draft's fill ratio: that ratio comes from the classifier that is broken
  // precisely when the model is needed (a misread cutting mat reads as 95%
  // full), and feeding it into strength made the prompt order the model to
  // preserve the mistake.
  const strength = clamp(
    kind === "ironed_piece" ? 0.48 : 0.44,
    LIMITS.strengthMin,
    LIMITS.strengthMax,
  );

  return { affirmative, negative, strength };
}

// Backwards-compatible name used by the existing call sites.
export function repairPromptFor(facts: RepairFacts): CraftPrompt {
  return orthographicCleanPromptFor(facts);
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
  confirmedColors?: readonly string[],
): string {
  const grid = `${cols} 列 × ${rows} 行`;
  const confirmed = (confirmedColors ?? [])
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 24);
  const paletteClause = confirmed.length
    ? `限定仅用以下已确认 MARD 色号平涂（不要混入其他过渡杂色）：${confirmed.join("、")}。`
    : "";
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
      paletteClause,
      "扁平正视角，无透视、无阴影、无反光。纯白色背景，主体完整在画面内。",
      "不要文字、水印、边框、网格线，不要写实照片感，不要 3D 渲染。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (target === "clean-lines") {
    return [
      "把这张图片清理成适合做拼豆图纸的干净扁平图：去掉背景杂物，把模糊的边缘重新描成连贯清晰的外轮廓，把零散噪点和杂色并成整块平涂色。",
      "保持原图主体的姿态、构图和颜色关系不变，只做结构清理，不要重画成别的角色、不要改风格。",
      scale,
      `画面按 ${grid} 的规则网格来构思，每个格子一颗圆豆。`,
      paletteClause,
      "扁平正视角，无透视、无阴影、无反光。纯白色背景，主体完整在画面内。",
      "不要文字、水印、边框、网格线，不要写实照片感。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "把这张拼豆实物照片还原成一张可以直接照着拼的图纸。",
    `按 ${grid} 的规则网格来画，每一格一颗圆豆，豆子之间留清晰缝隙，空白格留纯白色。`,
    "严格保持原图的人物轮廓、姿态、构图和每一块颜色分布，把断开的外轮廓接上、把漏掉的格子补齐、把噪点碎色并成整块平涂。不要美化、不要换风格、不要重绘成插画、不要添加或删除元素。",
    scale,
    paletteClause,
    "扁平正视角，完全无透视、无阴影、无反光。纯白色背景，主体完整在画面内，四周留一格空白边。",
    "不要文字、字母、数字、水印、边框、标尺或网格线。",
  ]
    .filter(Boolean)
    .join("\n");
}

// How a vendor wants to receive the negative terms. Vendors with a native
// `negative_prompt` field get them separately; the rest need them folded in, or
// the model never sees them at all (it does not error -- it just carries on
// drawing watermarks).
export type PromptDialect = "affirmative" | "split_negative";
