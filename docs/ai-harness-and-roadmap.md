# 豆格（Dou-Ge）阶段总结、「AI 洗图与萌化台」转型方案与产品路线图

> 更新日期：2026-12-21  
> 核心战略演进：**砍掉高成本、开盲盒式的“从零文生图”，全面聚焦「不完美来图 → 标准可实拼好图纸」**——左手做 **AI 洗图与来图萌化台**，右手做 **[实拍拼豆板（半成品/成品）逆向还原图纸](board-scan-spec.md)**。

---

## 一、 本轮已完成底座改造总结

1. **拼豆转换核心（7 项升级 + 缺陷修复）**
   - 抽出 `src/algorithm/color.ts` 统一全库 **Oklab + CIEDE2000（$\Delta E\_{00}$）** 感知色差；
   - 实现局部对比度**语义锚点保护 + K-Medoids（PAM）限色**，防止眼珠高光、红唇等小面积关键点睛色被大色块吞没；
   - 新增 `src/algorithm/grid-snap.ts` 一维高通梯度周期识别与有界 Walk-Cuts 吸附，解决伪像素画格宽不均与接缝糊边；
   - 引入 **Oklab K-Centroid（$K=2$）防混色下采样**，消除跨色边界算术平均产生的灰褐杂边，并修复高饱和亮红被误判为黑墨线的缺陷；
   - 打通 **豆仓库存掩码选色（`allowed`）** 与备料缺货 **$\Delta E\_{00}$ 有货平替建议**；
   - 支持外框共识 **任意背景容差抠图 + 边缘前景反解（Color Unmixing）**，以及锚点安全的 **最少单色豆数归并（`minBeads`）** 与 **Oklab 蛇形 Atkinson 抖动（`dither`）**。
2. **多厂商网关与安全防线**
   - 抽离 `server/providers.mjs`（`ImageProviderAdapter`），支持 OpenAI、Google Gemini、火山方舟豆包、阿里百炼通义万相、SiliconFlow；
   - 落地 `server/security.mjs`（SSRF 私网/云元数据 IP 与 DNS 重绑定拦截、域名白名单下载、PNG/JPEG/WebP 帧头与 4096px 像素炸弹及 SVG 注入拦截、全量密钥脱敏、并发与速率限制）。
3. **历史支线清理与架构收敛**
   - 移除 `ai_core` 假会话栈与 `?lab=1` 第一代旧工作台及 Python `archive.py` 依赖，将「人像 / 宠物 / 动漫精修与杂色净化」合入新版 `Canvas.tsx`，前端 CSS 缩减 **26%**、JS 主包缩减 **52 kB**。

---

## 二、 战略聚焦决策：为什么不做“文生图”，专做“来图优化”？

### 1. 痛点与成本账对比

- **开放式文生图（不做）**：豆包、即梦等大厂应用已向C端完全免费开放文生图，自建文生图不仅每张承担 ¥0.05～¥0.50 算力成本，还要承受用户“抽卡不满意怪平台”的盲盒挫败感与极高的内容合规风险。
- **来图洗图与萌化重构（全力做）**：玩家手里**从来不缺图**（自家宠物/真人照片、表情包、或刚在豆包免费生成的漂亮插画），真正的痛点是**“好图一转拼豆就毁容”**（照片毛发碎成马赛克、豆包生成的伪像素格宽不一数不清、主体留白太多缩成 24 格看不见五官）。
- **确定性交付价值**：Before（糊脸/脏边/假网格）vs After（轮廓闭合、色块干净、直接对齐豆仓色号），价值一眼可见，每一分 AI 算力都花在刀刃上。

### 2. 收敛后的豆格三大核心入口

1. **标准转图台**：清晰插画 / 图标 → 快速转拼豆图纸 + 豆仓有货选色。
2. **AI 洗图与萌化台**（原「AI 创作」转型）：专攻 **豆包/网图伪像素洗净** + **真宠/人像照片平涂萌化重构** + **局部救火精修**。
3. **实拍识豆还原台**（新增裂变利器）：拍拼豆板上的半成品或熨烫成品 → 逆向还原标准色号图纸（详见 **[《实拍拼豆板逆向还原图纸设计规范》](board-scan-spec.md)**）。

---

## 三、 「AI 洗图与来图萌化台」详细技术与交互设计

### 1. 整体交互重构（告别聊天框，改为「洗图工作台」）

砍掉原有的多轮文字闲聊对话框，改为**以图片为中心**的三步式面板：

- **左栏：来图输入与优化模式选择**
  1. **上传待优化原图**（照片 / 豆包生成图 / 表情包 / 模糊网图）；
  2. **零成本借力入口 ——「还没有图？领拼豆生图咒语」按钮**：
     - 点击弹出 **《豆包 / 即梦高成稿率咒语锦囊》**（按“Q版宠物挂件 / 大头情侣头像 / 游戏像素道具”分类，用户选定格数如 24×24 后一键复制专属结构化提示词 → 去豆包免费生图 → 传回豆格一键洗成真图纸）；
  3. **三大优化模式切换**：
     - **模式 A：伪像素 / 插画极速洗图（纯本地算法 · 免费无限次）**
     - **模式 B：真宠 / 人像平涂萌化重构（AI 图生图 Img2Img · 核心消耗点数 / BYOK）**
     - **模式 C：模糊线稿 / 低清网图清晰化补线（AI 轻度重绘 · 消耗少量点数 / BYOK）**
- **右栏：Before / After 滑动对比与可拼性体检卡**
  - 实时对照「普通直转效果」vs「洗图/萌化后效果」，展示 **有效豆数、色号种数、连通块数、细连接风险提示**，满意后一键「进入像素编辑（自动带垫图）」。

---

### 2. 模式 A：伪像素 / 网图极速洗净管线（纯本地 Craft Harness，0 算力成本）

专门解决小红书最高频需求——“把豆包/Midjourney 生成的伪像素图或带白边插画洗成干净真图纸”。核心代码落于新建模块 `src/algorithm/craft-harness.ts`：

```text
[用户上传豆包伪像素图 / 插画]
       │
       ▼
1. Subject Auto-Trim（主体自动去留白满框）
   · 扫描四角与外框连通背景，提取前景有效像素包围盒 [minX, minY, maxX, maxY]
   · 若主体面积占比 < 60%，自动计算最优 Frame { x, y, zoom } 裁掉外圈空白，四周仅留 1 格呼吸边
       │
       ▼
2. Grid Periodicity & Walk-Cuts（伪像素识别与切线吸附）
   · 调用 detectPixelGrid 自动识别原图隐含逻辑格数（如识别出豆包实际画的是 34×38 格）
   · 开启 snapSupersampledDetail 吸附不等宽像素块，切掉 1px 抗锯齿模糊缝隙
       │
       ▼
3. Multi-Candidate CraftScore Gate（本地多参数并行打分择优）
   · Worker 内快速跑 4 组候选组合（标准精细 / 重绘闭合描边 / 自动背景容差 28 / 最少豆数 3）
   · 按 5 维可拼性指标自动选出最高分方案作为默认结果
```

#### 五维确定性可拼性评分 `CraftScore`（0～100 分）

1. **外框净空分（25 分）**：开启去底后，画板最外圈格子为空的比例（防止米灰底色残留铺满整板）；
2. **主体饱满分（20 分）**：非空豆占比处于黄金区间（挂件 `32%～72%`，避免主体缩成一团豆泥）；
3. **结构一体分（25 分，挂件模式加权）**：调用 `structure(grid, w)`，单连通块（`parts.length === 1`）且脆弱单豆桥（`weak.length`）最少者得高分；
4. **五官锚点存活分（15 分）**：对比高清参考格，高对比暗部（眼睛/鼻尖）与高光点未被吞没的比例；
5. **色块纯净分（15 分）**：非锚点单颗孤立杂豆（Confetti）占比越低得分越高。

---

### 3. 模式 B：真宠 / 人像平涂萌化重构管线（受控 Img2Img + 方言适配）

专门解决普通算法永远做不到的事——把毛发杂乱的真实猫狗/人物生活照，重构为**保留特征但色块干净、粗轮廓闭合的 Q 版拼豆底稿**。

#### (1) 前置本地预处理（省 Token、保特征、护隐私）

- 上传照片后先在浏览器本地完成主体居中裁剪与分辨率规整（最长边压缩至 `1024px` PNG/WebP，剥离 EXIF 地理位置等全部拍摄隐私元数据）。

#### (2) 受控 Img2Img 预设风格卡（`src/studio/prompt-registry.ts`）

不让用户手写复杂提示词，仅提供 **3 张强约束重构卡** + **1 行可选保留特征备注**（如 `"保留额头三花斑纹和红项圈"`）：

| 预设卡 ID    | 名称             | 核心视觉重构指令（针对拼豆落格专门调优）                                                                                                       | 适用场景                        |
| :----------- | :--------------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------ |
| `pet-chibi`  | **萌宠大头章**   | 提取动物毛色分界、耳朵形状与配饰；归纳为 6～10 种纯平涂色块（flat cel-shading），闭合粗黑外轮廓，圆润放大双眼，纯白干净底 `#FFFFFF` 无地面投影 | 猫狗/小宠生活照做 24～36 格挂件 |
| `portrait-q` | **Q 版半身头像** | 保留发型轮廓、发色、眼镜与服装领口特征；转为 2 头身日系扁平矢量贴纸风，面部零阴影杂色，五官简化高对比，纯白底                                  | 情侣照、爱豆照、头像挂件        |
| `line-clean` | **糊图修线去杂** | 严格保持原图构图与比例不变（高图像忠实度），仅清除 JPEG 噪点、渐变杂光与模糊抗锯齿，将色块拉平并补齐断开的轮廓黑线                             | 模糊网图、老旧表情包、截图修复  |

#### (3) 多厂商 `ImageProviderAdapter` 图生图升级（`server/providers.mjs`）

将原有的通用生图接口收紧为**专精图生图（Img2Img / Multimodal Edit）**：

- **正向与负向物理分离**：
  - 支持原生 `negative_prompt` 的厂商（火山豆包 SeedEdit、阿里百炼万相图像编辑、SiliconFlow Kolors）：通过 `negative_prompt` 字段显式排除 `"写实毛发纹理, 摄影景深模糊, 渐变阴影, 地面投影, 塑料拼豆圆孔网格, 文字水印, 复杂背景"`；
  - 多模态指令修图厂商（`Gemini 2.5 Flash Image`、`OpenAI gpt-image-1`）：采用纯正向肯定结构化指令 + 原生 `background: "transparent"`（小挂件直出透明通道免抠图）。
- **后置自动接力模式 A**：AI 重构出的干净平涂图返回浏览器后，**自动串联模式 A（Subject Auto-Trim 自动满框 + `CraftScore` 择优转豆）**，确保最终落到网格上的每一颗豆都干净利落。

---

### 4. 离线评测基准 Harness（`scripts/ai-harness-eval.mjs`）

在研发侧建立不依赖主观感觉的自动化评测脚本：

- 准备 20 张授权/合成的典型疑难输入图（白猫躺白毯、黑狗暗光脸、豆包歪斜伪像素图、双人半身照、模糊表情包）；
- 自动跑完「Img2Img 重构 / 本地洗图 → Auto-Trim → 转拼豆 → 输出 `CraftScore` 五维得分、连通块数、耗豆颗数与单次 API 成本」，生成并排可视化的 `ai-benchmark-report.html`，用客观数据筛选最具性价比的模型。

---

## 四、 「AI 洗图与来图萌化台」代码级接口契约与逐文件改造清单

### 1. 本地自愈与可拼性质检接口（`src/algorithm/craft-harness.ts`）

纯函数模块，零外部依赖，负责前景包围盒自动满框裁剪（`autoTrimFrame`）与 5 维确定性可拼性评分（`evaluateCraftScore`）：

```ts
import type { Frame } from "../render/render";
import type { Config } from "./runner";

export type TrimResult = {
  trimmed: boolean; // 是否触发了自动去留白放大
  occupancyBefore: number; // 原始前景像素面积占比 (0..1)
  frame: Frame; // 自动换算后的居中满框取景参数（四周留 1 格呼吸边）
  detectedGrid?: {
    // 若同时检测到规则伪像素网格则返回建议格数
    cols: number;
    rows: number;
    confidence: number;
  };
};

export type CraftScoreBreakdown = {
  total: number; // 综合总分 0..100
  borderCleanliness: number; // 外框净空分 0..25
  subjectOccupancy: number; // 主体饱满分 0..20
  connectivity: number; // 结构一体分 0..25（单块无细桥满分）
  featureSurvival: number; // 五官高对比锚点存活分 0..15
  colorPurity: number; // 色块纯净无孤立碎豆分 0..15
  partsCount: number; // 连通分量数
  weakBridges: number; // 单格脆弱连接数
  confettiCount: number; // 非锚点单颗杂豆数
};

export type HarnessCandidate = {
  label: string; // 例如 "标准洗图" | "闭合描边重绘" | "强力去灰底"
  cfg: Config;
  modeIndex: 7 | 8 | 9;
  grid: number[];
  score: CraftScoreBreakdown;
};

// 扫描 RGBA 缓冲区外框连通背景，计算将前景放大至目标画布 84% 占比的 Frame。
// 【关键数学红线】：必须严格匹配 src/render/frame.mjs 的 drawFrame() 坐标变换！
// 在 frame.mjs 中：scale = Math.min(cw / w, ch / h) * zoom, a = w * scale, left = (cw - a) * (a > cw ? frame.x : 0.5)。
// 因此将包围盒中心 (cx, cy) 对齐画布中心时，反解公式必须为：
//   frame.x = a > cw ? clamp01((cx * scale - cw / 2) / (a - cw)) : 0.5
//   frame.y = b > ch ? clamp01((cy * scale - ch / 2) / (b - ch)) : 0.5
// 且 zoom 须限制在 [1, 10] 内（对齐 model.ts readWork 的校验上界 10）。
export function autoTrimSubjectFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetW: number,
  targetH: number,
): TrimResult;

// 计算单张拼豆矩阵的 5 维可拼性评分：
// 【关键红线】：内部必须调用升级后的非递归 structure(grid, w, 128)（不可调默认 36 上限版，否则 >36 格返回空）；
// - 当 isPendant = true（16~36 格）：要求 parts.length === 1 且严罚 weak 单豆细桥；
// - 当 isPendant = false（大板平铺画）：允许多个面积 >= 6 的主体块，结构分仅惩罚面积 <= 2 的意外孤立浮豆碎片。
export function evaluateCraftScore(
  grid: number[],
  w: number,
  h: number,
  options: {
    isPendant: boolean;
    removeBg: boolean;
    referenceChart?: { w: number; h: number; grid: number[] };
  },
): CraftScoreBreakdown;

// 从同一原图的多组转图候选中选出 CraftScore 最高的一组
export function pickBestCraftCandidate(
  candidates: readonly HarnessCandidate[],
): HarnessCandidate;
```

### 2. 风格重构卡与豆包咒语锦囊契约（`src/studio/prompt-registry.ts`）

```ts
export type RestyleCardId = "pet-chibi" | "portrait-q" | "line-clean";
export type PromptDialect = "affirmative" | "split_negative";

export const LIMITS = {
  prompt: 2200, // 服务端 prompt 长度上限
  negative: 600, // 服务端 negativePrompt 长度上限
  strengthMin: 0.2,
  strengthMax: 0.9,
} as const;

export type RestyleCard = {
  id: RestyleCardId;
  title: string;
  subtitle: string;
  recommendedMaxColors: number; // 选卡时同步到前端颜色上限
  strength: number; // 卡片声明的 Img2Img 重绘力度（pet-chibi 0.68 / portrait-q 0.6 / line-clean 0.35）
  buildPrompts: (opts: {
    size: number;
    isPendant: boolean;
    keepNote?: string; // 用户填写的单行特征保留备注，如 "保留红项圈和左耳白斑"
    dialect: PromptDialect;
  }) => {
    prompt: string; // 纯正向重构指令，dialect === "affirmative" 时已折入「避免出现：…」
    negativePrompt?: string; // 仅 split_negative 方言返回独立负向词
    strength: number; // 与卡片 strength 一致
  };
};

export type SpellTarget = "repair" | "cartoonify" | "clean-lines";

export const EXTERNAL_SPELLS: Record<
  SpellTarget,
  { label: string; blurb: string }
>;

// 按目标格数生成可一键复制的豆包 / 即梦结构化提示词
export function externalSpell(
  target: SpellTarget,
  cols: number,
  rows: number,
): string;

export const RESTYLE_CARDS: readonly RestyleCard[];
export function restyleCard(id: RestyleCardId): RestyleCard;
```

### 3. 后端 `ImageProviderAdapter` 协议扩展（`server/providers.mjs` & `server/ai.mjs`）

- **`/api/studio/generate` 请求体新增可选字段**：
  ```ts
  type StudioGenerateBody = {
    prompt: string;
    negativePrompt?: string; // 新增：物理分离的负向提示词（<= 600 字符）
    image: string; // 图生图模式下必填（经本地压缩 <= 1024px 的 PNG/JPEG/WebP DataURL）
    strength?: number; // 可选重绘幅度 0.25..0.85（line-clean 用 0.35，pet-chibi 用 0.68）
    transparent?: boolean;
    confirm: true;
  };
  ```
- **各厂商适配器真实图生图（Img2Img）协议差异映射（严禁全部混用 `/images/edits` multipart）**：
  - `OpenAI`（`gpt-image-1`）：走 `POST /v1/images/edits`（`multipart/form-data`，字段 `image` + `prompt` + 可选 `background: "transparent"`），不传 `negativePrompt`（前端按 `dialect: "affirmative"` 编译纯正向指令）；
  - `Gemini`（`gemini-2.5-flash-image`）：走 `POST :generateContent` JSON，传入 `[textPart, inlineDataPart]`；
  - `Volcengine`（豆包 `doubao-seededit-3-0-i2i-250628` 或图生图 `ep-` 接入点）：**无 `/images/edits` 接口**！必须走 `POST /api/v3/images/generations`（`application/json`），传入 `{ model, prompt, image: "data:image/png;base64,...", response_format: "b64_json", size: "adaptive" }`；
  - `SiliconFlow`（`Kwai-Kolors/Kolors`）：同样走 `POST /v1/images/generations`（`application/json`），传入 `{ model, prompt, negative_prompt: negativePrompt, image: "data:image/png;base64,..." }`；
  - `DashScope`（通义万相）：当前仅文生图 `wanx2.1-t2i-*` 无需公网 OSS 中转，图生图因上游要求公网可访问 `base_image_url` 默认标记 `referenceImage: false`。
- **平台 Worker 租约超时保护（`server/platform/core.mjs`）**：
  - 开启真实 `providerConfig` 时，需将默认 `leaseMs = 30_000` 提升至 `120_000`（120 秒），并向 `liveAdapter.generate` 传入 `AbortSignal.timeout(leaseMs - 5_000)`，防止慢速生图超过 30 秒租约导致 `terminal('succeeded')` 因租约过期更新失败或被并发 Worker 误判 `unknown`。

### 4. 逐文件改造清单

| 文件路径                                         | 改动类型                | 具体修改内容与 E2E 兼容红线                                                                                                                                                                                                                                                            |
| :----------------------------------------------- | :---------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/algorithm/structure.ts`                     | **修改**                | 改为 `Int32Array` 显式栈非递归迭代式 Tarjan 算法，签名扩展 `maxDim = 36`，供大板传 `maxDim = 128` 安全调用                                                                                                                                                                             |
| `src/algorithm/craft-harness.ts`                 | **新增**                | 实现 `autoTrimSubjectFrame`（严格对齐 `frame.mjs` 反解公式）、`evaluateCraftScore`、`pickBestCraftCandidate`                                                                                                                                                                           |
| `src/studio/prompt-registry.ts`                  | **新增**                | 实现 3 张受控 Img2Img 萌化重构卡（`RESTYLE_CARDS`）与豆包/即梦咒语锦囊模板（`EXTERNAL_SPELLS`）                                                                                                                                                                                        |
| `server/providers.mjs` & `server/ai.mjs`         | **修改**                | 按厂商区分 `editTransport`（`openai_multipart` vs `json_generations_image` vs `gemini_inline`），支持 `negativePrompt` 与 `strength`                                                                                                                                                   |
| `server/platform/core.mjs`                       | **修改**                | 真实供应商模式下自动调高 `leaseMs = 120_000` 并绑定 `AbortSignal.timeout(leaseMs - 5_000)`                                                                                                                                                                                             |
| `src/studio/AIStudio.tsx` & `tests/ai-*.spec.js` | **重构 + 同步更新测试** | 改造为「AI 洗图与来图萌化台」时，**必须保留双栏响应式骨架（桌面左右分栏 / 390px 顶部切换）及密钥/参考图零落盘隐私契约**，并在同一提交中同步更新 `tests/ai-studio.spec.js`、`tests/ai-split.spec.js`、`tests/ai-preview-history.spec.js` 与 `tests/studio.spec.js:287-379` 的选择器断言 |
| `scripts/ai-harness-eval.mjs`                    | **新增**                | 离线批量评测脚本，输出多模型/多参数 `CraftScore` 与成本横向对比 HTML 报告                                                                                                                                                                                                              |
| `tests/craft-harness.test.mjs`                   | **新增**                | 验证非居中包围盒 `autoTrimSubjectFrame` 像素对齐精度、5 维 `CraftScore` 排序及咒语编译回归                                                                                                                                                                                             |

---

## 五、 全项目分阶段落地路线图（Updated Roadmap）

### Phase 1：上线「实拍拼豆板逆向还原图纸」（纯前端零成本 · 裂变获客首选）

- [x] 实现 `src/algorithm/board-scan.ts`：四角单应性透视拉直（3×3 Homography）、圆环避孔去反光采样、空钉 vs 白豆环孔分类器、二维光照阴影拉平与一键锚点豆白平衡校色（详见 **[board-scan-spec.md](board-scan-spec.md)**）；
- [x] 实现 `src/studio/BoardScan.tsx`：首页新增「实拍还原图纸」入口，提供带局部放大镜的四角对齐框、板规快选（`29×29` / `52×52`）与实时识别微调，一键转入画布补全或分享。

### Phase 2：将「AI 创作」改造为「AI 洗图与来图萌化台」

- [x] 新增 `src/algorithm/craft-harness.ts`：落地 **主体自动裁边满框（Auto-Trim）** 与 **5 维 `CraftScore` 本地多参数自动择优**；
- [x] 新增 `src/studio/prompt-registry.ts`：内置「豆包/即梦拼豆生图咒语锦囊」+ 3 张受控 Img2Img 萌化重构卡，升级 `providers.mjs` 支持正负向方言分离；
- [x] 重构 `src/studio/AIStudio.tsx` 为「AI 洗图与萌化台」（伪像素免费极速洗图 + 照片平涂萌化重构 Before/After 对照）。

### Phase 3：点数兑换闭环与多品牌耗材联动

- [ ] 在 `server/platform` 按重构档位定价（伪像素本地洗图 **0 点免费**；照片 AI 萌化重构 **10 点/次**），接入卡密/兑换码核销快速跑通早期变现；
- [ ] 备料与导出页增加多品牌参考色号切换（MARD / COCO / 漫漫 / 盼盼 / 咪小窝 / Artkal / Perler）与施工级多页拼接打印校准线。

### Phase 4：云端同步与线下自助拼豆店 SaaS 版

- [ ] 可选账号登录与跨设备（电脑修图 + 手机/平板跟拼）增量云同步；
- [ ] 线下门店专业版（锁定门店现货色卡、顾客扫码纯净跟拼模式、打印页定制门店品牌角标与库存预警）。
