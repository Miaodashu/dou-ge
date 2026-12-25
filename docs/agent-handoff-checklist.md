# Agent 施工交接清单（Implementation & Handoff Checklist）

> 用途：供后续任意开发 Agent（Claude Code / Codex / Gemini / WorkBuddy）零上下文直接接手实施。  
> 关联设计规范：
>
> - [实拍拼豆板（半成品 / 成品）逆向还原图纸设计规范](board-scan-spec.md)
> - [「AI 洗图与萌化台」转型方案与产品路线图](ai-harness-and-roadmap.md)

---

## 零、 全局工程红线（接手必读，违反必挂测试）

1. **构建与验收基线命令**：
   - 全量类型检查 + 生产构建 + Node 单元测试：`npm test`
   - 全量浏览器端到端验收（390px 手机 + 1440px 桌面）：`npm run test:acceptance`（若本机未装 Playwright 浏览器缓存，可设 `DOUGE_CHROMIUM_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`）
2. **隐私与存储不变量（`tests/studio.spec.js:368` 会全库正则扫描断言）**：
   - **严禁**将 API Key、会话 `token`、或用户上传的未处理原始照片写入 `localStorage`、`sessionStorage` 或 `ai-projects` IndexedDB；
   - `Work` 默认 `keep: false`，写入 `douge-studio` IndexedDB 时 `access()` 会自动剥离 `source` 与 `ref`，仅在当前页面内存中保留；导出的 `douge/1` JSON（`fileOf()`）也必须剥离 `source` 与 `ref`。
3. **色卡兼容性不变量**：
   - **严禁修改 `src/assets/palette.json` 的顺序或键值**（MARD 221 色，索引 `0..220`，空格为 `-1`），`model.ts` 中的 `palette` 哈希签名依赖此顺序校验存档兼容性；多品牌色号只能在 UI 展示层做只读映射。
4. **响应式防溢出不变量**：
   - 多个 E2E 用例硬断言 `document.documentElement.scrollWidth <= viewportWidth + 1`（含 `390×844` 与 `710×820` 窄屏），任何新增按钮条必须支持 `flex-wrap: wrap` 且触控目标保持可点击。

---

## 一、 原子化施工包（按依赖顺序排列，可逐包独立提交或并行分发）

### WP-0：前置基础设施加固（`structure` 大板非递归化 + 平台租约对齐）

- **优先级**：P0（阻塞 WP-1 与 WP-2）
- **预估改动量**：2 个文件 + 2 组单测
- **任务清单**：
  - [x] **改造 `src/algorithm/structure.ts`**：
    - 将当前递归 `visit(i, parent, part)` 重写为基于 `Int32Array` 显式栈的**非递归迭代式 Hopcroft-Tarjan 连通分量与割点算法**（避免 `128×128` 满格棋盘 `16,384` 层递归触发 V8 `Maximum call stack size exceeded`）；
    - 函数签名改为 `export function structure(grid: number[], w: number, maxDim = 36): Structure`：不传第 3 参时保持 `w > 36` 返回空及 `Math.min(grid.length, w * 36)` 的历史契约（确保 `tests/structure.test.mjs:150` 100% 原样通过）；传入 `maxDim = 128` 时支持最大 `128×128` 大板。
  - [x] **加固 `server/platform/core.mjs` 真实供应商租约时长**：
    - 当传入非空的 `providerConfig` 时，将默认 `leaseMs` 从 `30_000` 调高至 `120_000`（`const effectiveLeaseMs = providerConfig ? Math.max(leaseMs, 120_000) : leaseMs`），并向 `liveAdapter.generate` 传入 `signal: AbortSignal.timeout(effectiveLeaseMs - 5_000)`，防止慢速生图超过租约时间导致落盘后 `capture` 失败。
  - [x] **补充单测（`tests/structure.test.mjs`）**：
    - 新增 `52×52` 满板/边界点（校验 `w > 36` 两参历史契约与 `maxDim = 128` 时不裁行）、`128×128` 蛇形顺序填满全板的 16,384 格单连通块（`weak.length === 0`，验证不爆栈）、`81×40` 单格门精确割点（`weak` 恰为 3 格）及非法 `maxDim` 回退空结果的测试。
- **验收标准（DoD）**：`npm test` 全部通过。

---

### WP-1：实拍拼豆板逆向还原核心算法（`src/algorithm/board-scan.ts`）

- **优先级**：P1（纯算法包，无 UI 耦合，可与 WP-2 并行开发）
- **依赖**：WP-0
- **参考规范**：[`docs/board-scan-spec.md`](board-scan-spec.md) 第二、四节
- **任务清单**：
  - [x] **新建 `src/algorithm/board-scan.ts`**（零 DOM 依赖，纯 TypeScript 数组运算）：
    - `isConvexClockwiseQuad(corners)`：校验四角顺时针严格凸四边形且面积 `> 64`，拦截自交/共线退化输入；
    - `computeHomography(w, h, corners)`：列主元高斯消元求解 8 自由度 `3×3` 单应性矩阵；
    - `warpBoardImage(srcRgba, srcW, srcH, w, h, H, cellPx = 24)`：双线性插值逆映射输出 `(w * 24) × (h * 24)` 正交 RGBA；
    - `extractBoardFeatures(warpedRgba, w, h, cellPx = 24)`：
      - Step 2：`±3px` 亚格圆心对称微调 + `5×5` 网格平滑；
      - Step 3：按 `0~0.28R`（中心孔 `holeL`）、`0.30R~0.72R`（有效豆壁圆环）、`0.73R~0.95R`（外缘梯度 `rimGrad`）分区，圆环像素转 Oklab 后剔除最亮 22% 高光与最暗 15% 暗影求截尾均值 `wallLab`；
    - `resolveBoardGrid(features, w, h, options)`：
      - 支持 `scanKind: "pegboard_wip" | "ironed_piece"`；
      - 支持自动空钉基准提取 + `emptySeedCells` 手动吸管标定 + `emptySensitivity` 阈值；
      - 实现二维低频光照增益场归一化（消除手影明暗跳色）+ `anchors` 已知色号锚点线性白平衡/色偏校准；
      - 支持 `allowedPaletteIds`（仅匹配豆仓有货色号）与 `maxColors` 归并，输出 `{ grid, occupied, lowConfidenceCells, estimatedBoardLab }`。
  - [x] **新建 `tests/board-scan.test.mjs` 并加入 `package.json` `"test"`**：
    - 构造合成 `29×29` 半成品板（含 18° 透视梯形畸变、30% 中心黑孔、局部纯白镜面高光斑、从上到下 0.72x 明暗渐变阴影、暖黄灯光偏色、40% 空钉位、以及易混淆的白豆 `H1` 与黑豆 `H7`）：
    - 断言：凹四边形被 `isConvexClockwiseQuad` 拦截；平面板空钉 vs 有豆占用分类准确率 `>= 99%` 且 `H1` 白豆零漏检；白豆锚点校色后色号准确率不退化且保留 `>= 4` 色分离、色号准确率 `>= 40%`；`52×52` 透视拉直与特征提取 `< 3000 ms`、单次 `resolveBoardGrid` `< 500 ms`。
- **验收标准（DoD）**：`npm test` 全绿。

---

### WP-2：本地可拼性自愈引擎与重构协议底座（`craft-harness.ts` + `providers.mjs` 图生图方言）

- **优先级**：P1（可与 WP-1 并行开发）
- **依赖**：WP-0
- **参考规范**：[`docs/ai-harness-and-roadmap.md`](ai-harness-and-roadmap.md) 第三、四节
- **任务清单**：
  - [x] **新建 `src/algorithm/craft-harness.ts`**：（已由 WP-2a 完成，见下方施工记录）
    - `autoTrimSubjectFrame(rgba, width, height, targetW, targetH)`：外框连通背景扫描提取前景包围盒，**严格按 `src/render/frame.mjs` 公式反解 `Frame { x, y, zoom, angle: 0 }`**（注意 `frame.x = a > cw ? clamp01((cx * scale - cw / 2) / (a - cw)) : 0.5`，`zoom` 限制在 `[1, 10]`），四周保留 1 格呼吸边；同时调用 `detectPixelGrid` 返回疑似像素网格提示；
    - `evaluateCraftScore(grid, w, h, options)`：调用 `structure(grid, w, 128)` 计算 5 维可拼性总分（外框净空 25 + 主体饱满 20 + 结构一体/无碎浮豆 25 + 五官锚点存活 15 + 色块纯净 15）；
    - `pickBestCraftCandidate(candidates)`：在多组本地转豆候选中返回最高分方案。
  - [x] **新建 `src/studio/prompt-registry.ts`**：（已由 WP-3c 完成「实拍还原修图提词」+ WP-2a 完成 3 张风格卡）
    - 实现 3 张受控 Img2Img 重构卡（`pet-chibi` 萌宠大头章、`portrait-q` Q版半身头像、`line-clean` 糊图修线去杂），支持 `affirmative` 与 `split_negative` 两种方言输出；
    - 实现 `EXTERNAL_SPELLS`（豆包 / 即梦免费生图高成稿率咒语锦囊模板，按格数动态生成一键复制文本）。
  - [x] **升级 `server/providers.mjs` 与 `server/ai.mjs` 的真实图生图协议**：（已由 WP-3c 完成）
    - 在 `/api/studio/generate` 支持可选 `negativePrompt`（`<= 600` 字符）与 `strength`（`0.2..0.9`）；
    - **修正各厂商图生图传输协议（`editTransport`）**：
      - `OpenAI`：保持 `multipart/form-data` `POST /v1/images/edits`；
      - `Gemini`：保持 `POST :generateContent` `inlineData`；
      - `Volcengine`（新增预设模型 `doubao-seededit-3-0-i2i-250628`）与 `SiliconFlow`（`Kwai-Kolors/Kolors`）：当传入 `reference` 时，改为 **`POST /images/generations` JSON 请求体携带 `image: "data:${mime};base64,..."` 及 `negative_prompt`**（切勿发往不存在的 `/images/edits`！）。
  - [x] **新建 `tests/craft-harness.test.mjs` 并更新 `tests/ai-providers-security.test.mjs`**：（craft-harness 部分已由 WP-2a 完成；provider 传输部分早在 WP-3c 完成）
    - 用真实 `drawFrame`（`src/render/frame.mjs`）端到端验证偏在右下角的小主体经 `autoTrimSubjectFrame` 后精确居中放大且不裁切主体边缘；
    - 验证 `Volcengine` 与 `SiliconFlow` 在带 `image` + `negativePrompt` 时发出正确的 JSON 请求体。
- **验收标准（DoD）**：`npm test` 全绿。

#### WP-2a 施工记录：Auto-Trim + 五维 CraftScore + 3 张重构卡

**已落地**

- `src/algorithm/craft-harness.ts`（约 490 行，纯函数、零 DOM）：
  - `autoTrimSubjectFrame` 按 `frame.mjs` 的 `drawFrame` **反解**取景。推导写在函数注释里，因为有两个坑只能靠推导避开：
    1. 当 `a <= cw` 时 `drawFrame` **完全忽略 `frame.x`**（居中由渲染器做），此时必须返回 `0.5` 而不是一个算出来会被丢弃的值；
    2. 反解只依赖 `cw/ch` 的**比值**，所以直接把目标格数当画布尺寸传是合法的——`runner.reference()` 用同一个 `w/h` 比例建画布，`zoom` 是尺度无关量，可以精确搬过去。
  - 背景判定用**从边框出发的连通洪泛**，不是全图直方图：紧凑裁切时主体像素可能多于背景，直方图的"主色"会变成主体。只看边框连通还顺带解决了另一个相反的错误——主体**内部**的高光白点同色但不是背景，按颜色全删会把主体切两半。
  - `zoom` 夹在 `[1, 10]`：低于 1 无收益（主体本来就装得下，缩小只增加留白），10 是 `model.ts` 校验存档的上界。
  - `evaluateCraftScore` 五维：外框净空 25 / 主体饱满 20 / 结构一体 25 / 五官锚点 15 / 色块纯净 15。`isPendant` 分档是因为两类图纸的正常形态相反——挂件必须单块（整个产品就是"一个能熨能挂的物件"），96×96 大板由多个相邻区域组成是常态，只有 1~2 颗的碎岛才算坏。
  - **五官锚点**用的是参考图的**稀有色**（占比 ≤2%）。这不是取巧：眼珠高光、唇色、轮廓线按设计就稀少，按用色人口排序的量化恰好会删掉"让主体认得出"的那几格。
- `src/studio/prompt-registry.ts` 追加 `RESTYLE_CARDS` / `restyleCard` / `PromptDialect`：三张卡（`pet-chibi` 0.68、`portrait-q` 0.6、`line-clean` 0.35），共用一段负向词表，按方言二选一输出（`split_negative` 走 `negativePrompt` 字段、`affirmative` 折进正向文本且整体仍受 2200 字预算约束）。
- `tests/craft-harness.test.mjs` **12 项**、`tests/prompt-registry.test.mjs` 从 7 项扩到 **13 项**，均已并入 `npm test`。

**测试踩到的三个坑（都是测试自己写错，实现是对的，记录以防后人重犯）**

1. 验证取景落点时不能用"只认红色"的像素判定——换个蓝色夹具就永远找不到主体，报错是 `width -24`。改成"与纸白的距离"。
2. **满格正方形在任何尺寸下都进不了"主体饱满"区间**：带一格边距的正方形必然是 ~85% 填充，而挂件的上界是 72%。所以满分夹具必须是**圆形**主体，不是内缩正方形。这一点本身也说明评分是有效的——它在拒绝"整块糊满"这种真实存在的坏图纸。
3. 挖空造孤岛时坐标算错，`parts` 一直是 1。改成"上 12 行整块主体 + 隔 2 行空行 + 4×4 岛"这种一眼能核对的几何。

**当前基线**：`npm test` **160 项全绿**，`npm run test:acceptance` **39 项全绿**，实拍基线未变（哪吒 1997/4134）。

---

### WP-3：实拍还原向导 UI 接入（`BoardScan.tsx` + `Studio.tsx`）

- **优先级**：P1
- **依赖**：WP-1
- **任务清单**：
  - [x] **新建 `src/studio/BoardScan.tsx` 与 `src/studio/board-scan.css`**：
    - 第 1 步：上传图片（离屏 Canvas 自动解码旋转并限制最长边 `<= 2400px`）+ 板规快选（`52×52`、`29×29`、`50×50`、`28×28`、自定义宽高）+ 实拍类型切换（`钉板半成品` / `已熨烫成品`）；
    - 第 2 步：四角拖拽控制柄（触控热区 `>= 44×44px`）+ 拖拽时跟随浮现 **4× 十字准星放大镜（Loupe）** + SVG 实时透视网格与采样圆环预览；
    - 第 3 步：正交拉直原图与识别豆稿并排/切换对照 + 「吸取空钉位」+ 空位灵敏度滑块 + 「指认已知豆校色」+ 「仅用豆仓有货色号 / 限色归并」开关 + 低置信度格子虚线提示；
    - 点击「进入像素编辑」时**严格按以下契约初始化 `Work`**：
      ```ts
      const work = createWork(name, config(w, h), result.grid, "实拍还原");
      work.ref = warpedPngDataUrl;
      work.layer = {
        ...layer(),
        alpha: 65,
        beads: 75,
        visible: true,
        locked: true,
      };
      work.spec = preset.spec;
      work.bw = w;
      work.bh = h;
      ```
  - [x] **接入 `src/studio/Studio.tsx`（注意避开既有 E2E 陷阱！）**：
    - **入口位置红线**：`tests/studio.spec.js:490` 硬断言首页 `role="group" aria-label="创作方式"` 恰好有 **5 个按钮**，且在 `390×844` 首屏 100% 完整展示 `最近作品` 标题。因此将「实拍还原」放在首页/创作页顶栏操作区（与「导入作品」并列：`<button className="line5"><ScanLine /> 实拍还原</button>`），**不破坏 `创作方式` 5 按钮组与 390px 首屏高度**！
    - 在作品库筛选标签列表中添加 `"实拍还原"`；
    - 在 `<Canvas retake={...}>` 中：当 `p.origin === "实拍还原"` 时打开 `<BoardScan>`（而非 `<NewWork>`）。
  - [x] **补充 E2E 用例（`tests/board-scan.spec.js`）**：
    - 验证从首页点击「实拍还原」上传合成板图 → 完成识别 → 进入画布后 `work.ref` 存在、`work.layer.scale === 1`、`work.bw === w`，且桌面/390px 布局零横向滚动。
- **验收标准（DoD）**：`npm test && npm run test:acceptance` 全部通过。

#### WP-3 施工记录（已完成，供后续 Agent 参考）

**已完成**：

- `src/algorithm/board-scan.ts`（1196 行）、`src/studio/BoardScan.tsx`、`src/studio/board-scan.css` 全部落地。
- `Studio.tsx` 接入完成：入口与「导入作品」并列（`创作方式` 组保持 5 按钮）、作品库筛选加 `"实拍还原"`、`Canvas.retake` 按 `origin` 分流、重扫已有作品时复用 `id`/`history`/`done` 而非复制新作品。
- 新增 `tests/board-scan.spec.js` **3 项 E2E**（8×8 合成板图端到端 / 390px 零溢出 + 5 按钮组不变 / 豆仓限色确实收窄到有货色号）。
- 「仅用豆仓有货色号」原本是 `stockedIds()` 恒 `undefined` 的占位，现已接上 `db.stock` + `spec`，实测 19 色 → 2 色。
- 当前基线：`npm test` **125 项全绿**，`npm run test:acceptance` **35 项全绿**。

#### WP-3b 施工记录：AI 修图（用户明确要求「把 AI 接入这个流程」）

本地分类器的瓶颈已经量化确认过（见上文第 158 行），继续调阈值无收益。因此新增一条「算法出初稿 → AI 修轮廓/断口 → 重新落格」的链路，界面上只加**一个按钮**，不引入多风格卡片，保持与既有三步向导一致：

- `src/algorithm/draft-repair.ts`（新增，纯算法、可单测）：色号合并（颜色距离 + 相对噪声地板，保护强调色）+ 迭代填充 + 孤立滴落 + **变更预算**护栏 + `craftScore` 五维可拼性打分。
- `src/studio/scan-repair-ai.ts`（新增，依赖 DOM）：`repairPrompt()` 构造 Img2Img 提示词；`gridFromRepairedImage()` 解码模型返回图 → 12px 逐格撒点采样 → 最近色匹配 → 复用 `repairScannedGrid` 清理 → 返回前后 `craftScore`。
- `BoardScan.tsx` 第 3 步新增 `.scan-repair` 按钮行（「AI 修图」/「再修一次」/「撤销修图」+ 状态提示），`previewGrid` 优先取 AI 结果，`create` 提交同一份网格。
- 测试：`tests/draft-repair.test.mjs` 6 项（已并入 `npm test`）+ `tests/board-scan.spec.js` 新增 3 项 E2E。

**测试套件本身修掉的两个隐患**（都不是产品 bug，但会让防护失效）：

- `tests/draft-repair.test.mjs` 从未被写进 `npm test` 的 `node --test` 文件列表，6 项测试一直是「存在但没跑」。已并入。
- 该文件里 `maxColors: 1` 的用例暴露出色号合并的外层守卫写的是 `maxColors >= 2`，等于静默忽略「只要一种颜色」的请求。已放宽为 `>= 1`，同时移除「小预算就硬折叠到最近保留色」的写法——那会把不相近的强调色一起折成单色，反而更糟。

**刻意未做 / 已知局限（不要误以为是 bug）**：

1. **`work.ref` 不落盘**：`model.ts` 的 `access()` 会对 `keep: false` 的作品剥离 `source`/`ref`，这是既有隐私不变量。E2E 因此从 UI（「更换垫图」按钮）断言参考层在场，而不是断言 DB 里有 `ref`。
2. **近似白色豆会被判成空钉**：`A1`(#faf5cd) 这类极浅色与裸钉在亮度上不可分，属真实物理局限。E2E 夹具因此只用中深色，色号回归由 `board-scan.test.mjs` 的合成用例负责。
3. **节距 1×/2× 谐波歧义未解**：`detectBoardLattice` 不传 `expectedCols/expectedRows` 时会把 53×78 估成 80×93。当前产品解法是**让用户在 UI 里确认格数**，而不是盲估。真正做 `alignLatticePhase` 前不要指望自动推断。
4. **手持遮挡下的板角检测不可靠**：`tests/board-scan-real.test.mjs` 明确把熨烫成品那张从断言中排除，注释里记录了实测 aspect 0.36 vs 真实 0.84。这正是交互式拖角存在的理由。

---

#### WP-3c 施工记录：把提词 / 协议 / 流程做扎实（真实模型接入前置）

目标不是接某个厂商，而是让「换任何模型都能发挥最大作用」这件事有结构支撑。核心判断：**提词是这条链路里最容易悄悄坏掉的部分**——删掉格数或「正视角」约束，所有算法单测仍然全绿，唯一症状是模型返回一张落不了格的图。所以先把提词变成可测的数据。

**1. 新建 `src/studio/prompt-registry.ts`（提词注册表，纯数据、无 DOM）**

- `repairPromptFor(facts): { affirmative, negative, strength }`——输入板况（格数、填充率、色数、板类型），输出三段可测内容。不再是硬编码字符串。
- **四条不可删的约束**（每条都对应一次真实失败）：① 格数（否则返回分辨率不对的「合理图纸」，落不了格）；② 扁平正视角（否则把照片透视带回来，采样器走出格阵）；③ 不要美化 / 不要换风格（否则重画它自己的角色）；④ 纯白背景（采样器把近白读成空格，带色背景会变成幻影轮廓）。
- **按板况自适应**：填充率 < 25% → strength 0.62（允许它补结构）；> 80% → 0.34（大幅漂移会毁掉已经对的部分）。熨烫件（`ironed_piece`）拿到的提词里没有任何「钉」的正向指令——给它讲钉柱会让它凭空画出不存在的钉板。
- **字数预算前置**：服务端 `prompt <= 2200`、`negative <= 600` 是硬限制。`fit()` 按句号整句裁剪（不是截半句），所以永远不会构造出网关会拒的提词。测试用 4×4×5×4×2 共 640 种组合穷举验证。
- `flattenPrompt()` / `repairRequest(..., { flatten })`：Gemini 这类**不支持 `negative_prompt` 字段**的厂商，反向词必须折进正向文本，否则模型根本看不到——它不会报错，只会继续画水印。
- `externalSpell(target, cols, rows)` + `EXTERNAL_SPELLS`：给没有 API Key 的用户，按格数生成可一键粘贴到豆包/即梦的咒语。**这是产品的一部分**，不是便利贴——不然没有 key 的人根本用不了这个功能。

**2. 服务端图生图方言（`server/providers.mjs` + `server/ai.mjs`）**

- `/api/studio/generate` 新增可选 `negativePrompt`（≤600）与 `strength`（0.2..0.9）。**越界直接 400 而不是静默夹到边界**——调用方传 1.5 是 bug，悄悄按 0.9 跑会把 bug 藏在「看起来正常」的结果后面。
- 新增适配器参数 `editTransport`：
  - `"edits_multipart"` → 仅 OpenAI 用，`POST /v1/images/edits` multipart。
  - `"generations_json"` → **Volcengine（Ark）/ SiliconFlow** 用，`POST /images/generations` JSON，参考图走 `image: "data:image/png;base64,..."`，反向词走 `negative_prompt`。
  - 这两家**根本没有 `/images/edits` 端点**，发过去会返回 404，而 404 被包装成「未找到该模型」——极难排查。所以按厂商显式声明，不靠模型名猜。
- 新增 Volcengine 预设 `doubao-seededit-3-0-i2i-250628`（图生图修图）。
- DashScope 万相透传 `negative_prompt`；Gemini 在服务端也做一次折叠兜底（覆盖不认识 `negativePrompt` 能力位的老客户端）。
- 能力位新增 `negativePrompt: boolean`，前端据此决定发独立字段还是折叠。

**3. 前端全流程（`scan-repair-ai.ts` + `BoardScan.tsx`）**

三条保证，都是「宁可不改善，也不能变差」：

- **择优**：每次修图**采样 2 张**，都过同一套 `repairScannedGrid` + `craftScore`，取分高的。单张失败是不可预测的（同提词不同结果），让用户手动重试比采样两次更差。
- **几何合理性闸门** `candidateIsPlausible()`：`craftScore` 抓不到「整体平移/缩放」——一张挪了位的图可以分数很好但描述的是另一块板。所以单独比对填充量：低于本地 34% 视为丢了主体，高于 220% 视为在空板上造了轮廓，直接拒绝。
- **失败降级**：模型调用失败 / 返回不可用 → 跑 `localRepair()` 返回本地自愈结果，并带 `fellBack` + `reason`。界面如实说明「已保留本地识别结果」，而不是假装成功。E2E 断言此时提交的作品网格仍等于真值。

**4. 测试**

- 新增 `tests/prompt-registry.test.mjs` 7 项（已并入 `npm test`）：格数/视角/反美化约束在场、640 组组合不超预算、strength 随填充率单调、熨烫件无钉指令、反向词覆盖真实故障、折叠保真、咒语按格数生成。
- `tests/ai-providers-security.test.mjs` 新增 1 项：三家厂商各自走对传输路径（断言 Volcengine/SiliconFlow **没有**发生 `/images/edits` 请求）、反向词与 strength 确实发出、越界被 400。
- `tests/board-scan.spec.js` AI 修图 E2E 从 3 项扩到 **7 项**：替换+撤销、两次采样择优（首次返回空白必须被第二张盖过）、不可用结果降级、重扫退回本地、429 失败不损坏豆稿、无 `negative_prompt` 厂商走折叠、390px 下咒语块零溢出。

**当前基线**：`npm test` **133 项全绿**，`npm run test:acceptance` **39 项全绿**，实拍基线未变（哪吒 1997/4134）。

**接入真实模型前必须知道的两件事**：

1. **所有这些验证的都是契约，不是画质**。E2E 全部用 mock 图片，`strength` 取值区间（0.34~0.62）是从厂商文档与常见 Img2Img 经验推出来的**初始值**，还没有用真实模型校准过。第一次真接必须拿哪吒那张实拍图跑一遍，看两件事：模型是否真的按 `${cols}×${rows}` 出格、`strength` 哪个值能保住细节又不复制透视。前者不对就要改提词，后者不对就调 `repairPromptFor` 里的分档。
2. **`candidateIsPlausible` 的 34% / 220% 是拍的**，样本只有合成图。真实模型若系统性地画得比本地密（很可能，因为本地分类器偏保守），220% 这个上界可能误杀好结果。真接时优先观察这一条。

#### 占用判定模型的两条硬结论（实拍实测，改代码前务必先读）

这两条都是拿 6 张真实素材反复回归出来的，违反其中任何一条都会让实拍图直接崩掉，而合成用例**可能仍是全绿**——这正是它们值得单独记录的原因。

1. **半透明钉板上「豆孔更亮」不等于「空钉」**。黄色半透钉板会把白色钉桩透到豆子的中心孔里，所以真豆子的 `wallLab[0] - holeL` **也是负值**，方向与裸钉一致。实测哪吒 53×78：1150 个确定成型格里，**559 格**的符号指向「裸钉」方向。早期代码用符号做硬否决，直接丢掉了这 559 颗豆，占用从 2298 塌到 1178。
   - 正确做法：符号只作**辅助**证据，且必须叠加 `!hasRim`（无边框）才生效；颜色距离仍是主判据。
2. **符号方向必须由数据投票，不能硬编码**。白/半透钉板裸钉中心更亮，深色钉板相反。当前实现按「无边框格子」投票（`RIM_FREE_MAX`），而不是按「全板多数」投票——近完成的板子豆子比空钉多，按全板投票会把豆子的暗孔选成钉桩符号，整板判反。

另外两条关于光照的实测数据：

3. **占用判定必须在消除光照梯度之后做**。`estimateBoardRef` 取的是最亮十分位，于是灯下/暗角的裸钉会仅因偏暗就被判成「颜色不同」。透视合成用例里 244 个误检**全部**落在画面下方，284 颗真豆一颗没漏。
4. **光照模型要用低阶倾斜平面拟合，不要用分块均值增益场**。分块场会跟着图案走：在图案占满画面时，参考亮度会在豆子处下陷到豆子亮度，豆子于是被判成「和板同色」而消失（实测损失约 1500/3377）。平面只能表达渐变、无法拟合画面内容，反而正确。

当前实拍基线（`node scripts/board-scan-preview.mjs` 可复现）：哪吒 53×78 恢复 **约 2000/4134** 格（真值 3377 颗），人物轮廓、五官、红绸、腰带、火焰裤腿均可辨认，内部空洞仅 18 个。剩余差距来自对称性测试确认过的物理因素（图案不规则外缘被采样环切到、黄色板缝十字线被误检），**不要再靠调阈值去追**——灵敏度从 30 扫到 90 的整体占用只在 1874～1933 之间变化，说明瓶颈不在分类器。

#### AI 修图链路的三条硬结论（已接入 `scan-repair-ai.ts`）

5. **`rgbToOklab` 只接受 0–255 整数，不接受归一化或小数**。它内部是 `srgbLinear[r]` 的 256 项查表，传小数会取到 `undefined` → 整个结果变 `NaN`。`NaN` 距离会让**每一次**最近色比较都失败，所以症状是「豆稿空白」而不是报错，极易误判成「模型没返回图」。AI 修图对模型返回图做 12px 小块均值采样时踩过这个坑（`可拼性 90 → 0`、0 颗 0 色），修法是 `Math.round` 后再调用。回归测试见 `tests/board-scan.test.mjs`「rgbToOklab takes byte values」。
6. **AI 结果必须随重新识别一起失效**。`runRepair` 采样的 `grid` 来自**上一次**本地结果，而灵敏度/光照/`stockOnly` 改变都会触发 120ms 防抖重扫。早期实现没有在重扫里清 `repaired`，导致界面继续显示旧 AI 网格、同时把 `lowConfidenceCells` 虚线藏掉——按钮提示写的「调灵敏度会退回本地结果」与实际行为不符。现在重扫会 `setRepaired(null)`。
7. **给模型的提示词必须显式钉住「格数 + 正视角 + 不美化」**。省略格数会让它返回分辨率的「合理图纸」，无法回采到格阵；说「美化/增强」它会重画自己的角色；不说「正视角」它会把原照片的透视带回来，采样器于是走出格阵。见 `repairPrompt()` 上方注释。

`tests/board-scan.spec.js` 的 3 条 AI 修图 E2E 覆盖了这条链路的契约：返回值确实**替换**了豆稿（74→64 颗、8 色→1 色）、提示词与拉直图确实随请求发出、撤销能拿回本地结果、重扫会退回本地、429 失败会提示且不损坏已恢复的豆稿。

---

### WP-4：「AI 洗图与来图萌化台」UI 转型与 E2E 同步迁移

> **已下线（历史存档）**：原「AI 创作」页面及 `AIStudio.tsx`、`RestylePanel.tsx`、`WashPanel.tsx`、`AIMotion.tsx`、`PlatformAI.tsx`、`ai-*.spec.js`、`playwright.platform*.config.mjs` 均已删除，产品入口收敛为「实拍还原」。以下记录仅保留设计背景，其中文件路径与测试命令不再有效；当前验收入口为 `npm test && npm run test:acceptance`。

- **优先级**：P2
- **依赖**：WP-2
- **任务清单**：
  - [x] **重构 `src/studio/AIStudio.tsx`**：（模式 A 由 WP-4a 完成，模式 B/C 由 WP-4b/c 完成）
    - 保留现有的响应式双栏容器（桌面左右分栏、移动端 `710px` 以下顶部双页签切换、右上角「配置服务」按钮、顶部可选 `<PlatformAI />` 挂载点、以及零落盘隐私机制）；
    - 将左侧从“开放式文生图聊天框”升级为 **「来图洗图与萌化面板」**：
      1. **模式 A（默认免费）：伪像素 / 网图极速洗图** —— 上传图片后纯本地运行 `autoTrimSubjectFrame` + 多候选 `CraftScore` 自动择优，毫秒级输出最干净的可拼豆稿；
      2. **模式 B：照片 AI 萌化重构（Img2Img）** —— 上传宠物/人像/糊图 + 选 3 张重构风格卡之一（`萌宠大头章` / `Q版半身头像` / `糊图修线去杂`）+ 单行特征保留备注 → 调 `callAI("generate", ...)` 重构后再自动接力模式 A 落格；
      3. **无图引导：「豆包 / 即梦拼豆生图咒语锦囊」弹窗** —— 按当前目标格数一键复制高成稿率提示词；
    - 右侧预览区展示 **Before（普通直转）/ After（洗图萌化后）对比切换** + **`CraftScore` 可拼性体检标签**（连通块数、细连接数、耗豆颗数）。
  - [x] **同提交同步更新 Playwright E2E 测试套件**：（模式 A 由 WP-4a、模式 B/C 由 WP-4b/c 完成）
    - 核对并同步更新 `tests/ai-studio.spec.js`、`tests/ai-split.spec.js`、`tests/ai-preview-history.spec.js` 及 `tests/studio.spec.js:287-379` 中涉及旧文本输入框的按钮与流程断言，保留全部安全、取消请求、限流报错、响应式防溢出与密钥/原图零残留断言。
- **验收标准（DoD）**：`npm test && npm run test:acceptance` 全部通过（原 `playwright.platform.config.mjs` 已随平台前端面板下线）。

#### WP-4a 施工记录：模式 A（本机洗图）落地

**设计判断**：原来整个 AI 工作室是一个聊天框——「描述一张图纸，给你候选」。但用户真正在做的事是**带着照片或网图进来，要它别在转豆时毁掉**。聊天框对这个任务是错的形状：没有东西可描述，只有东西要修。所以模式 A 不沿用输入框，而是「传图 → 一键 → 前后对比」。

**已落地**

- `src/algorithm/wash.ts`（纯函数）：`washPlans()` 四组固定参数 + `pickWash()` 择优 + `washSummary()` + `WASH_GOOD_ENOUGH`。
  - 四组参数对应四类输入，**顺序有意义**：`clean` 排第一，因此并列时永远胜出。这不是随便排的——`clean` 与 `degrease` 在白底图上经常只差 1 分，如果让后者胜出，用户会看到同一张图洗两次得到两个不同结果，功能看起来不稳定。
  - `washSummary` 用「少 N 块浮豆、少 N 处细连接」而不是只报分数：`84 分` 单独没意义，用户能验证的是两个图纸看起来的区别。
  - `washNeedsWork` 是**停止条件**。没有它，这个模式会变成老虎机：用户在一张已经 90 分的图上反复按，最后保留了更差的那张，因为那是最后看到的。
- `src/studio/WashPanel.tsx`：四组方案串行跑（一个 `Runner` 只有一个 worker，并行会翻四倍内存只省几百毫秒），每组的 `mode` + `patch` 各自转换，`scoreWashCandidate` 打同一套五维分，`pickWash` 选最高分。提供「洗图前/洗图后」切换与四个方案缩略图（标各自分数）。
- `AIStudio.tsx`：新增 `洗图（免费）` / `从想法生成` 双模式切换，`WashPanel` 挂进左栏；`washImage` 与 `referenceImage` **分开存**——后者会发给模型，前者完全不出浏览器。
- `tests/wash.test.mjs` **7 项**（已并入 `npm test`）+ `tests/ai-wash.spec.js` **4 项 E2E**（1440/390 各一 + 方案切换不重跑 + 空图不谎报成功）。

**测试踩到的两个坑**

1. `getByRole("button", { name: "进入像素编辑" })` 现在有两个（洗图面板 + 右侧画布栏，后者未选候选时 legitimately disabled）。必须限制到 `region[name=本机洗图]`。
2. `getByText(/可拼性/)` 撞上洗图面板的**说明文案**（「按可拼性自动挑…」）。断言应限定到 `.aiMessage5` 那条告警。

**当前基线**：`npm test` **167 项全绿**，`npm run test:acceptance` **43 项全绿**（原 39 + 新增 4），实拍基线未变（哪吒 1997/4134）。

#### WP-4b/c 施工记录：🎨照片萌化重构 + 豆包/即梦咒语锦囊 + 本机落格择优

**已落地**

- `src/studio/wash-runner.ts`（新增）：把 WP-4a 洗图对比管线抽成 `runWashPipeline`（`autoTrimSubjectFrame` 自动满框 + `plain` 普通直转基线 + 4 组 `washPlans` 串行转换与 `CraftScore` 择优），供 `WashPanel`（同源洗图）与 `RestylePanel`（原始照片直转 Before vs AI 重构图洗图落格 After）共用；另含 `limitEdge`、`chooseRestyleDialect`（`negativePrompt === true` → `split_negative`，否则回退 `affirmative`）、`restylePipelineKey`。
- **图像安全预处理**：`prepareRestyleImage(file)` 校验 `png/jpeg/webp <= 32MB`，经 `createImageBitmap({ imageOrientation: "from-image" })`（降级 `<img>`）+ 离屏 Canvas 将最长边限制在 `<= 1024px` 重编码为 PNG，剥离 EXIF/GPS 并避免触发网关 `4096px` 像素炸弹拦截；`normalizeModelImage(url)` 接受 `png/jpeg/webp` 返回图并限边 `<= 768px` 重编码为本地安全 PNG。
- `src/studio/RestylePanel.tsx`（新增）：`region[name="照片萌化重构"]` 上传/更换/移除照片、作品用途、`本机演示`、`RESTYLE_CARDS` 三张风格卡（`萌宠大头章` 0.68 / `Q 版半身头像` 0.6 / `糊图修线去杂` 0.35，选卡同步推荐颜色上限）、单行 `保留特征备注`（`<= 80` 字）、`referenceImage` 能力前置校验、按 `service.capabilities.negativePrompt` 自动选方言调用 `callAI("generate", { prompt, negativePrompt?, strength, image, confirm: true })`、中途 `取消请求`；咒语入口统一调用父组件单一 `SpellPopup`（`EXTERNAL_SPELLS` 三类场景 + `externalSpell(target, size, size)` 一键复制，无剪贴板权限自动全选兜底）。
- `src/studio/AIStudio.tsx`：`.aiJobTabs5` 三模式为 `洗图（免费）` / `照片萌化重构` / `从想法生成`；空白新会话默认 `洗图（免费）`，恢复有生成记录或草稿的旧会话自动选中 `从想法生成`；左栏模式切换栏（`.aiJobBar5`）及萌化面板内新增「咒语锦囊」入口（保持顶部 `.aiHeadTools5` 双按钮高度不变）；`WashPanel` 低分提示区提供「换照片萌化重构」一键内存传图（经 `prepareRestyleDataUrl` 去 EXIF 重编码后才进入重构面板）；萌化模式维护独立的 `restyleSize` / `restyleColors` 内存状态，与文字会话参数隔离且不写入 `AISnapshot`；真实请求发出前弹出与文字生成一致的计费 `confirm` 确认；右栏 `.aiCanvasPanel5` 在 `restyle` 模式下展示 `重构后豆稿` / `普通直转` / `AI 重构原图` 三态、`CraftScore` 可拼性体检（Before → After、有效豆数、色号种数、连通块、细连接、杂豆、自动满框）、4 组 `萌化落格方案` 缩略切换、改 `图纸格数`/`颜色上限` 仅本机重算（0 次额外 AI 请求）、放大预览与「进入像素编辑」（`work.ref = alignedRef（经 reference(aiImage, cfg) 按自动满框取景预对齐）`、`keep: false` 不落盘）。
- `src/studio/ai-demo.ts`：新增 `demoRestyleCandidate(cardId)`，本地 Canvas 绘制带宽白边的确定性平涂示意图，离线演示零网络调用。
- `src/studio/ai-studio.css`：补齐 `.restyle5` / `.restyleCards5` / `.restyleNote5` / `.restyleScore5` / `.restyleTotals5` / `.restyleFacts5` / `.restylePlans5` / `.washNeeds5` / `.spell5` / `.spellTargets5` / `.spellSizes5` 等样式，窄屏折行零横向溢出。
- 测试：`tests/wash.test.mjs` 补充 `wash-runner.ts` 纯函数单测；新增 `tests/ai-restyle.spec.js` 并接入 `tests/playwright.acceptance.config.mjs`；按默认页签选项 A 同步 4 个既有文字会话 E2E 首屏点击。

**第二轮审查加固（已闭环）**

- **单一 `SpellPopup` 入口**：`RestylePanel` 移除内部重复弹窗，统一由父组件 `AIStudio` 的单一 `SpellPopup` 承载；左栏模式切换条、`WashPanel` 内「还没有图？打开豆包 / 即梦拼豆生图咒语锦囊」与 `RestylePanel` 内入口共用同一份格数与场景状态。
- **`sessionEpoch` 防跨厂商误发**：`AI.tsx` 新增模块级单调递增 `sessionEpoch`，连接测试成功与清除连接均递增；`currentAIService()` 暴露 `epoch`（不暴露 token）；`RestylePanel` 在确认弹窗前读取实时连接、锁定 `pinnedEpoch`，重编码后与 `callAI` 发起前双重校验，`callAI` 校验 `expectedEpoch` 不符即抛出「服务连接已变更，请重新确认后再生成」；`generate()` 同样携带实时 `epoch`。`AIStudio` 顶栏配置、新建/切换会话、重命名与删除按钮在 `running || restyleBusy` 期间统一锁定。
- **失败不清空既有成果与本地免重复付费重试**：`RestylePanel` 的 `onStart` 不再清空上一轮成功的 `restyleOutcome`，仅在新的 `onResult` 到达时原子替换；模型已成功返回但本机落格失败时缓存 `aiImage` 并提供「仅重试本机落格（不重调模型）」，不重复调用模型。
- **空/全透明返回图拦截**：`wash-runner.ts` 过滤无任何有效豆（无 `>= 0` 格）的候选，全部方案为空时抛出「未识别出有效豆块，请换一张主体更清晰的照片重试」，不再返回 0 颗豆的假成功。
- **跨页签状态保留**：`WashPanel` 文件名（`washName`）提升到父子受控并随图片始终渲染移除条；`RestylePanel` 的风格卡与特征备注提升到 `AIStudio` 受控状态，切换页签不丢失，切换/新建会话时清空。
- **垫图对齐**：`enterRestyleEditor` 先调用 `reference(restyleOutcome.aiImage, restyleCandidate.cfg)` 生成与自动满框取景 1:1 对齐的垫图，再作为内存 `work.ref` 进入像素编辑；仍不落盘。
- **测试反证补强**：`tests/wash.test.mjs` 增加全透明 PNG 负例；`tests/ai-restyle.spec.js` 将取消测试改为客户端主动中止（Mock 挂起而非主动 abort），并补充失败保留旧成果、本机重试不重调模型、忙碌锁定与 `epoch` 防篡改、跨页签状态保留与跨会话清理、最高分默认选中/自动满框/垫图对齐、第 3 类咒语与剪贴板实值、三视口三视图切换防溢出。

**第三轮并发与生命周期隔离加固（S5）**

- **会话级组件重挂与读图归属**：`AIStudio` 为 `<WashPanel key={project.id} />` 与 `<RestylePanel key={project.id} />` 绑定会话 `key`，并在 `WashPanel.onImage` 回调二次校验 `current.current.id === project.id`，慢速读图跨越「新建会话/切换会话」完成后结果被丢弃，不会串入新会话。
- **付费重绘缓存提升与最新参数免费重试**：模型已返回但本机落格失败的待落格缓存 `restyleCachedAi`（`{ source, aiImage, cardId }`，仅存 React 内存，随换图或切会话清空）提升到 `AIStudio` 受控传入 `RestylePanel`，切页签往返不丢失「仅重试本机落格（不重调模型）」；`retryLocal()` 始终读取当前最新的格数、颜色上限与挂件/图纸参数重新执行落格；`anyBusy = running || restyleBusy || restyleLoading || washBusy || handoffBusy || enteringEditor` 期间禁用 `.aiJobTabs5` 三个模式切换按钮及会话操作。
- **进入像素编辑防重入与晚到校验**：`enterRestyleEditor()` 增加 `enteringRef` 同步互斥锁与 `enteringEditor` 忙碌态（`await reference(...)` 期间禁用「进入像素编辑」并计入 `anyBusy`），`await` 完成后校验 `mounted.current`、会话 ID 未变及 `restyleOutcomeRef.current` 仍为发起时同一 outcome，杜绝快速连点重复建作品或跨会话晚到建作品。
- **细节校准**：文字生成 `generate()` 在计费 `confirm(...)` 前读取 `currentAIService()` 快照，同一快照的名称用于确认并绑定 `epoch`；`SpellPopup.copy()` 增加 `copySeqRef` 序号校验，慢速剪贴板 Promise 在场景/格数切换后不会把新咒语误标为「已复制」。

**ARIA 与隐私硬约束**：`WashPanel` 保留 `region[name="本机洗图"]` / `group[name="洗图方案"]` / `img[name="洗图后图纸"]`；`RestylePanel` 与重构画布使用独立命名空间 `region[name="照片萌化重构"]` / `group[name="萌化风格卡"]` / `group[name="萌化前后对比"]` / `group[name="萌化落格方案"]`。参考照片与重构中间态仅存 React 内存，不写入 `douge-ai-projects`、`localStorage`、`sessionStorage`；进入像素编辑的 `Work` 保持 `keep: false`。

**WP-5 仍为后续独立切片**：`scripts/ai-harness-eval.mjs`、平台兑换码/卡密账本、多品牌耗材色号映射维持 `[ ]`，需授权样本集与计费密钥，不在本阶段范围。

---

### WP-5：离线基准跑批工具与商业化前置扩展（后续迭代）

- **优先级**：P3
- **依赖**：WP-2、WP-4
- **任务清单**：
  - [ ] 新建 `scripts/ai-harness-eval.mjs`：支持批量喂入本地测试图集，对比不同厂商模型的 Img2Img 重构耗时、API 成本与 `CraftScore` 五维得分，输出静态 `ai-benchmark-report.html`；
  - [ ] 在 `server/platform/` 增加卡密/兑换码核销表与分档扣点配置，打通早期免企业支付资质的商业闭环；
  - [ ] 在备料与打印导出层增加多品牌参考色号只读对照表（COCO / 漫漫 / 盼盼 / 咪小窝 / Artkal / Perler）。
