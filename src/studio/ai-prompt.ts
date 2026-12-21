export type BeadPromptInput = {
  prompt: string;
  target: "pendant" | "pattern";
  size: number;
  colors: number;
  memory?: readonly string[];
  hasReference?: boolean;
  isRemix?: boolean;
  transparentBg?: boolean;
};

// Dynamically compile user idea + bead craft parameters + pinned session memory
// into a structured generation prompt tailored for clean bead pixelation.
export function compileBeadPrompt({
  prompt,
  target,
  size,
  colors,
  memory = [],
  hasReference = false,
  isRemix = false,
  transparentBg = false,
}: BeadPromptInput): string {
  const cleanPrompt = prompt.trim().slice(0, 1200);
  const scaleRule =
    size <= 24
      ? `极小尺寸图纸（约 ${size}×${size} 格）：单主体居中占满画面 75% 以上，粗轮廓、超大平涂色块，五官极简高对比，严禁细碎装饰和 1 像素悬空细丝。`
      : size <= 40
        ? `紧凑图纸（约 ${size}×${size} 格）：主体突出，外轮廓闭合连贯，减少细碎纹理与背景杂物。`
        : `标准拼豆图纸（约 ${size}×${size} 格）：主体清晰，分区色块明确，明暗过渡控制在有限色阶内。`;

  const colorRule =
    colors <= 8
      ? `严格极简配色（不超过 ${colors} 种主色块），扁平插画色块，禁止柔和摄影渐变与阴影杂色。`
      : `控制整图配色在 ${colors} 色以内，使用干净明确的色块区分光影，避免噪点与复杂材质纹理。`;

  const craftRule =
    target === "pendant"
      ? "拼豆一体小挂件参考图：各部位彼此紧贴相连成一整块，无孤立漂浮元素。"
      : "拼豆平面图纸参考图：构图完整均衡，边缘利落。";

  const bgRule = transparentBg
    ? "背景完全透明干净，主体边缘利落无半透明光晕。"
    : "纯白干净背景，无投影、无渐变底色，方便自动去底。";

  const editRule = isRemix
    ? "在参考图原有主体构图与比例基础上按指令做局部修改，未提及部分保持一致。"
    : hasReference
      ? "参考所附图片的形象特征与配色进行创作。"
      : "";

  const pinned = memory
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 8);
  const memoryLine = pinned.length
    ? `会话固定要求：${pinned.join("；")}。`
    : "";

  return [
    cleanPrompt,
    memoryLine,
    editRule,
    craftRule,
    scaleRule,
    colorRule,
    bgRule,
    "不要任何文字、字母、水印、边框、网格线，也不要直接画成塑料圆孔豆粒。",
  ]
    .filter(Boolean)
    .join(String.fromCharCode(10));
}
