# 实拍拼豆板（半成品 / 成品）逆向还原图纸设计规范

> 模块定位：用户用手机拍摄**钉板上拼了一半的半成品**或**已熨烫的成品/样品照片**，在浏览器本地逆向识别每格是否有豆及对应 MARD 色号，一键还原为可继续编辑、跟拼或导出分享的标准豆格图纸。  
> 隐私与成本边界：**本机自动锁相识别与几何还原完全在浏览器本地计算（Canvas + TypeScript 纯数组运算），图片不上传**；仅当用户主动点击「AI 智能识别」或「AI 修图」并确认后，照片才通过本机回环网关（`127.0.0.1` / `localhost`）发往用户自配的厂商 API，原图与 API Key 均不落盘（`keep: false`）。

> 当前实现已升级为「多模态 VLM 结构与色盘分析（`POST /api/studio/analyze`）+ 亚像素周期网格自动锁相（`alignLatticePhase`）+ 原图直入受控正交重构 + 1:1 同屏半透明叠图微调」管线。产品入口收敛为实拍还原单主线，原「AI 创作」文生图页面已下线，旧路由 `#AI 创作` 自动重定向至首页。

---

## 一、 核心痛点与两类输入场景

普通「图片转图」算法无法还原实拍拼豆照片，原因在于实拍图包含 **透视梯形畸变、豆体中心圆孔阴影、圆柱塑料反光、环境色温偏黄、手影明暗不均** 五重物理干扰。系统需显式支持两类实拍形态：

| 场景类型                          | 物理视觉特征                                                                                                                            | 核心识别难点                                                             |
| :-------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| **1. 钉板半成品（Pegboard WIP）** | 豆子摆在透明或白色带钉方板上（常见 `29×29` 5mm 大板、`52×52` 2.6mm 小板）；豆体独立未融化，中心圆孔清晰；板面存在大片**未摆豆的空钉柱** | **区分「空钉柱」与「白色/浅米色/透明豆子」**；克服倾斜俯拍导致的跨行错位 |
| **2. 已熨烫成品（Ironed Piece）** | 无底板（放在桌面/白纸上），受热后豆体呈圆角方格相互粘连，中心孔缩小或半闭合；外轮廓不规则（非满板矩形）                                 | **无规则外框参考点时的行列定界**；熨烫局部轻微热缩导致的网格中段弧形偏移 |

---

## 二、 两阶段 AI 协同 + 五步逆向识豆算法管线（`src/algorithm/board-scan.ts`）

### 阶段 A：多模态 VLM 结构与色盘诊断（可选，需用户确认外发）

- 接口 `POST /api/studio/analyze`（`server/ai.mjs` + `server/providers.mjs`），适配 OpenAI、Google Gemini、DeepSeek 官方（纯视觉）、火山方舟（首推视觉预设 `deepseek-v4-1-flash-261214`）、阿里百炼（视觉预设 `qwen3.7-plus` / `qwen4-max` / `qwen3.8-flash` / `qwen3-vl-plus`，参考图重绘 `qwen-image-3.0` / `wan2.7-image`）、SiliconFlow 六大厂商及自定义兼容服务；
- 纯视觉厂商（DeepSeek 官方）或双能力厂商选择「仅视觉分析（不启用重绘）」时，会话下发 `capabilities.imageGenerate = false`，Stage A 与视觉精校完整可用，Stage B「AI 修图」自动禁用并提示切换支持重绘的模型；
- 返回经 `sanitizeVisionAnalysis` 严格白名单清洗的 `VisionAnalysis`：主体外包框、逻辑宽高 `[cols, rows]`、背景类型（`pegboard` / `grid_mat` / `plain` / `unknown`）、偏色诊断、本征主色语义与推荐 MARD 色号、水印区域；
- 不要求大模型直接输出逐格色号数组；精确落格由本地亚像素锁相完成。

### 阶段 B：本机亚像素周期锁相与前景感知判空

- `alignLatticePhase`：Oklab 正交梯度投影 + 1×/2× 豆孔谐波消歧 + 半格反相 `wallVar` 校验，输出真实 `pitchX/pitchY` 与亚像素相位；
- 几何锁相与判空支持 `pegboard_wip`（空钉柱）与 `ironed_piece`（不规则熨烫成品）双模式：`ironed_piece` 启用二维光照平面补偿、切割垫方格细线抑制、边界连通漫水背景剥离、水印掩码剔除与自动色温白平衡（含 VLM `dominantColors` 先验）；
- 支持 `±1` 列/行步进实时重采样，无需重新调用付费模型；另可选 Stage B 原图正交重绘（纯白底平涂图 + `autoTrimWhiteMargin` + 锁相回采），并以基于前景空间一致性的合理性闸门防止坏结果覆盖本地豆稿。

```text
[实拍照片 RGBA] ──(可选)──> POST /api/studio/analyze ──> VisionAnalysis 先验
      │
      ▼  Step 0: alignLatticePhase（亚像素周期/相位锁相，消歧 1×/2× 谐波）
      │
      ▼  Step 1: 8-DoF Projective Homography（四角透视单应性拉直）
[正交规整缓冲区: (W × 24) × (H × 24) px，每格固定 24×24 px]
      │
      ▼  Step 2: Sub-Cell Center Refinement（亚格圆心局部对称微调）
[修正镜头桶形畸变与熨烫热缩后的精确格心坐标 (cx, cy)]
      │
      ▼  Step 3: Annulus Sampling & Highlight Trimming（圆环避孔 + 去高光/阴影截尾采样）
[每格提取：豆壁色 wallLab、中心孔明度 holeL、圆环色散度 ringVar、边缘环梯度 edgeGrad]
      │
      ▼  Step 4: Peg Occupancy Classifier（空钉 / 背景 vs 有豆判别器）
[二值掩码 occupied[W×H]：空位标 -1，有豆位进入色号还原]
      │
      ▼  Step 5: 2D Shading Compensation + Anchor White-Balance（光照拉平 + 锚点校色匹配）
[输出标准拼豆矩阵 grid: number[] + 低置信度待复核格提示]
```

### Step 1：四角透视矫正（Projective Homography Rectification）

- **交互输入**：用户在原图上拖拽 **4 个角点控制柄** $P_0(x_0,y_0), P_1(x_1,y_1), P_2(x_2,y_2), P_3(x_3,y_3)$，分别对应目标网格区域（宽 $W$ 格、高 $H$ 格）的**左上、右上、右下、左下外包角**（约定第 $(0,0)$ 颗豆中心位于目标归一化坐标 $(0.5, 0.5)$，外包四角为 $(0,0) \dots (W, H)$）。
- **数学求解**：构造目标平面 $(u, v) \in [0, W] \times [0, H]$（即 `W × H` 网格）到原图像素坐标 $(x, y)$ 的 3×3 单应性矩阵 $H$（$h_{33} = 1$，共 8 个未知数）：
  $$x = \frac{h_{11}u + h_{12}v + h_{13}}{h_{31}u + h_{32}v + 1}, \quad y = \frac{h_{21}u + h_{22}v + h_{23}}{h_{31}u + h_{32}v + 1}$$
  采用列主元高斯消元法直接求解 8×8 线性方程组（耗时 `< 0.02 ms`）。
- **双线性逆向重采样**：以每格 `S = 24 px` 的固定分辨率，将四边形区域逆映射重采样为 `(W * 24) × (H * 24)` 的标准正交 RGBA 缓冲区。

### Step 2：局部格心微偏自校准（Sub-Cell Center Refinement）

手机广角镜头的轻微桶形畸变或熨烫成品的热变形，会让板子中间区域的豆子偏离理想直线 2～4 个子像素：

- 对每个标称格心 $(c_x^0, c_y^0) = ((i + 0.5) \cdot 24, (j + 0.5) \cdot 24)$，在 $(\delta x, \delta y) \in [-3, +3]^2$ 窗口内搜索局部中心孔极小值与外壁对称度响应；
- 对全板偏移量做 5×5 网格平滑滤波（过滤空钉位噪声），得到平滑的局部修正格心 $(c_x, c_y)$，确保采样圆环不会骑跨到中心黑孔或隔壁豆子上。

### Step 3：圆环避孔采样与塑料反光剔除（Annulus Trimmed Sampling）

每颗拼豆是带中心通孔的短圆柱体，设单格半径 `R = 12 px`，以修正后的 $(c_x, c_y)$ 为圆心分区采样：

1. **几何三分区**：
   - **中心孔区（$r \le 0.28 R$，即 `r <= 3.4 px`）**：采到的是中心黑洞阴影或透明钉柱，**严禁混入豆色计算**；单独记录该区 Oklab 明度均值 `holeL` 供 Step 4 判空使用。
   - **有效豆壁圆环区（$0.30 R \le r \le 0.72 R$，即 `3.6 px <= r <= 8.6 px`）**：约含 180 个纯净豆体材质子像素，既避开了中心孔，又避开了外圈豆缝与邻豆串色。
   - **外缘过渡环（$0.73 R < r \le 0.95 R$）**：统计径向明度/色度梯度 `rimGrad`，辅助判断是否存在豆体外轮廓。
2. **分位数截尾去高光/去暗影（Quantile Trimming in Oklab）**：
   - 将有效圆环区的所有子像素转为 Oklab $(L_k, a_k, b_k)$ 并按明度 $L_k$ 升序排列：
   - **剔除最高 22% 明度像素**：消除顶灯、窗户或闪光灯在塑料豆边缘形成的纯白镜面高光斑（否则深蓝/纯黑豆会被拉亮成中灰蓝）；
   - **剔除最低 15% 明度像素**：消除豆体侧壁自阴影与邻豆遮挡暗边；
   - 对剩余中间 **63%** 的像素计算均值，得到该格稳健的实测材质色 `wallLab = [L, a, b]` 及环内色度一致性方差 `wallVar`。

### Step 4：空钉柱 / 桌面背景 vs 有豆判别器（Peg Occupancy Classifier）

这是「钉板半成品」还原成败的核心——必须同时做到**不把空钉当成白豆**、**不把真白豆（`H1`）漏判为空格**。

1. **底板/背景基准色提取（`boardRefLab`）**：
   - **自动模式**：收集外圈边缘格及全板 `rimGrad` 最低、`wallVar` 极小的平坦格聚类作为底板/桌面背景基准 `boardRefLab`；
   - **一键标定模式（最准）**：用户点击「吸取空位/底板」在照片没摆豆的空钉处点一下（1～3 个格），直接锁定精确的空钉特征 `(emptyWallLab, emptyHoleL, emptyRimGrad)`。
2. **三维联合判据**：
   满足以下任一强证据即判定为 **有豆（Occupied）**，否则标为 **空位（`-1`）**：
   - **色差显著**：Oklab 距离 `dist(wallLab, boardRefLab) > T_color`（所有彩色豆与深色豆直接命中）；
   - **白豆环-孔立体阴影特征**：当 `wallLab` 与浅色/透明底板颜色接近时，真白豆因实体遮光，中心孔显著暗于豆壁圆环（`wallL - holeL > T_hole`，通常 `> 0.08`），且外壁具有明显闭合环状边界 `rimGrad > T_rim`；而空钉柱透光均匀，环与中心明度差接近 0（或中心钉尖反而更亮）。
   - 前端提供直观的 **「空位识别灵敏度」滑块**，拖动时毫秒级重判空位（无需重新做透视变换与圆环积分）。

### Step 5：二维光照阴影均衡与锚点豆一键校色（Shading & Color Calibration）

室内手机拍照最常见的问题是：**暖黄灯光导致整板偏黄**，以及**手/手机阴影导致下半截豆子变暗差了 2 个色号**。

1. **二维低频光照场拉平（2D Shading Compensation）**：
   - 利用全板所有已识别为「空钉底板」的格子（若为满板成品，则利用全板 7×7 大尺度平滑包络），拟合二维平滑明度增益场 $G(i, j)$；
   - 将每个有豆格的实测明度按局部底板照度归一化：$L'(i, j) = L(i, j) \cdot \frac{\bar{G}}{G(i, j)}$，消除“同一颜色豆子在阴影区跳变成深色号”的问题。
2. **白平衡与已知锚点豆一键校色（Anchor Bead Calibration）**：
   - **自动底板白平衡**：在敏锐度可控的线性 LMS / Oklab 色度平面上，根据透明/白色钉板偏色向量 $(\Delta a_{\mathrm{wb}}, \Delta b_{\mathrm{wb}})$ 自动扣除环境灯色温偏移；
   - **交互式「指认校色」**（高阶精准武器）：用户点击画面上任意 1～3 颗自己确定色号的豆子（例如点一下黑眼珠选 `H7 纯黑`、点一下白脸颊选 `H1 纯白`、点一下红围巾选 `F5`），系统即时求解线性白点/黑点拉伸与色度偏移矩阵，整张板子同色系的色号准确率可从 ~75% 跃升至 **95%+**！
3. **色卡约束与同色聚类去噪**：
   - 支持勾选 **「仅匹配豆仓有货色号」** 或指定 **「预估总色数上限（如 10 色）」**：将同一片纯色区域因单颗豆轻微反光产生的相近杂色号自动收敛为统一色号。

---

## 三、 用户界面与交互流程设计（`src/studio/BoardScan.tsx`）

在首页创作方式区与新建入口增加 **「实拍还原图纸」**（图标：`ScanLine`），采用极简 3 步向导：

### 第 1 步：选照片与定板规

- 上传手机拍的钉板或成品照片（支持旋转 90° 摆正方向）；
- **常见板规一键快选**：
  - `29 × 29`（5mm 标准大方板）
  - `52 × 52`（2.6mm 标准小豆方板）
  - `50 × 50` / `28 × 28` / `14 × 14`（迷你小板）
  - `自定义宽 × 高`（适合已熨烫取下的任意尺寸成品：玩家数一下最宽几颗、最高几颗填进去即可）。

### 第 2 步：拖四角对齐网格（核心爽点交互）

- 原图上方叠加半透明透视网格与 **每格中心的采样小圆环预览**；
- 拖动四角圆点手柄时，手指/鼠标旁自动浮现 **4× 局部放大镜（十字准星 Loupe）**，确保手机触屏手指不挡视线，轻松把四个角点扣准在四角第一颗豆/钉柱上；
- 当肉眼看到网格小圆环稳稳套中每一颗豆子的豆壁时，即代表透视对齐完成。

### 第 3 步：一键校色与进画布补全

- 左右或上下实时对照 **「拉直后的实拍图」 vs 「还原出的色号图纸」**；
- 提供 3 个轻量微调工具：
  1. **「吸取空钉位」按钮 + 空位灵敏度滑块**：一键清理误检底板或找回漏检白豆；
  2. **「指认已知豆校色」按钮**：点一颗白豆/黑豆修正室内黄光偏色；
  3. **「预估色数归并 / 仅用豆仓色号」开关**：一键合并同色豆因反光产生的零星近色号；
- **低置信度高亮提示**：对反光过强或骑在色卡两色正中间的格子标出虚线提示框，点击 **「进入像素编辑」** 后：
  - **拉直后的高清正交实拍图自动作为编辑器 `垫图（work.ref）` 1:1 严丝合缝对齐在豆稿下方！**
  - 哪怕有个别豆子在重度阴影下偏了一档色号，用户在画布里切半透明垫图 10 秒钟就能核对修完，随后即可继续未拼完的半成品跟拼，或导出干净的豆格图纸分享给豆友！

---

## 四、 代码级接口契约与逐文件改造清单

### 1. 核心纯函数接口（`src/algorithm/board-scan.ts`）

该模块禁止引用任何 DOM API，全部输入输出均为纯数组与数值结构，支持在主线程或独立 Web Worker 中直接调用：

```ts
export type Point2D = { x: number; y: number };

// 四角顺序固定：[左上 TL, 右上 TR, 右下 BR, 左下 BL]，采用原图像素坐标
export type QuadCorners = readonly [Point2D, Point2D, Point2D, Point2D];

// 行优先存储的 3×3 单应性矩阵 [h11, h12, h13, h21, h22, h23, h31, h32, 1]
export type HomographyMatrix = Float64Array;

export type CellFeature = {
  wallLab: [number, number, number]; // 0.30R~0.72R 截尾去高光/暗影后的豆壁 Oklab 均值
  holeL: number; // 0~0.28R 中心孔明度均值
  rimGrad: number; // 0.73R~0.95R 外壁闭合环向梯度强度
  wallVar: number; // 豆壁环内颜色方差（越低越均匀）
  centerOffset: [number, number]; // Step 2 亚像素圆心微调量 [dx, dy]（单位：warped px）
};

export type AnchorCalibration = {
  cellIndex: number; // 用户在网格中点选的格索引 (y * w + x)
  paletteId: number; // 用户指定的真实 MARD 色号索引 (0..220，如 H1/H7/F5)
};

export type BoardScanKind = "pegboard_wip" | "ironed_piece";

export type BoardScanOptions = {
  scanKind?: BoardScanKind; // "pegboard_wip"（带钉半成品，默认）| "ironed_piece"（已熨烫成品，平烫孔可能闭合，优先靠深色/异色桌面背景色差判空）
  emptySensitivity: number; // 空位判别灵敏度 0..100（默认 50）
  emptySeedCells?: number[]; // 用户点击「吸取空钉位」标定的已知空钉格索引列表
  anchors?: AnchorCalibration[]; // 用户点击「指认校色」标定的已知色号锚点（0~4 个）
  shadingCompensation?: boolean; // 是否启用二维低频光照场拉平（默认 true）
  maxColors?: number; // 可选色数归并上限（2..64，未传则不强制限色）
  allowedPaletteIds?: number[]; // 可选：仅匹配豆仓有货色号（复用 stockedPaletteIds）
};

export type BoardScanResult = {
  grid: number[]; // 长度 w * h，空格为 -1，有豆为 0..220 色卡索引
  occupied: Uint8Array; // 长度 w * h，0 = 空钉/背景，1 = 有豆
  lowConfidenceCells: number[]; // 处于两色边界或强反光需人工重点核对的格索引列表
  estimatedBoardLab: [number, number, number];
};

// 前置几何校验：验证四角按顺时针构成严格凸四边形（4 个顶点叉积同号且面积 > 64px²），防止拖拽交叉产生奇异/翻转矩阵
export function isConvexClockwiseQuad(corners: QuadCorners): boolean;

// Step 1a: 求解目标平面 [0, w] × [0, h] -> 原图像素坐标的 8 自由度单应性矩阵（非凸或退化时抛错）
export function computeHomography(
  w: number,
  h: number,
  corners: QuadCorners,
): HomographyMatrix;

// Step 1b: 双线性逆映射重采样为 (w * cellPx) × (h * cellPx) 正交 RGBA 缓冲区（默认 cellPx = 24）
export function warpBoardImage(
  srcRgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  w: number,
  h: number,
  H: HomographyMatrix,
  cellPx?: number,
): { rgba: Uint8ClampedArray; width: number; height: number };

// Step 2 & 3: 提取全板每个格子的圆心微调与圆环避孔截尾特征（仅在四角变动时重算一次）
export function extractBoardFeatures(
  warpedRgba: Uint8ClampedArray,
  w: number,
  h: number,
  cellPx?: number,
): CellFeature[];

// Step 4 & 5: 基于已提取的 CellFeature[] 毫秒级执行判空、光照拉平、白平衡/锚点校色与色号映射
// （拖动灵敏度滑块、吸取空位、指认校色或切换限色时仅调用此函数，耗时 < 5ms）
export function resolveBoardGrid(
  features: readonly CellFeature[],
  w: number,
  h: number,
  options: BoardScanOptions,
): BoardScanResult;
```

### 2. 前端组件状态与交互契约（`src/studio/BoardScan.tsx`）

```ts
export type BoardPreset = {
  label: string;
  w: number;
  h: number;
  spec: "MARD · 2.6 mm" | "MARD · 5 mm";
};

export const BOARD_PRESETS: readonly BoardPreset[] = [
  { label: "52 × 52 小豆标准方板", w: 52, h: 52, spec: "MARD · 2.6 mm" },
  { label: "29 × 29 大豆标准方板", w: 29, h: 29, spec: "MARD · 5 mm" },
  { label: "50 × 50 方板", w: 50, h: 50, spec: "MARD · 2.6 mm" },
  { label: "28 × 28 方板", w: 28, h: 28, spec: "MARD · 5 mm" },
];

type ScanStep = "align" | "calibrate";
type PickMode = "none" | "pick-empty" | "pick-anchor";
```

- **移动端大图解码与 EXIF 方向保护**：
  - 手机直出照片常达 12MP～48MP（`4032×3024` 解码 RGBA 占 48MB，易触发 iOS WebKit Canvas 内存上限）。加载照片时须通过浏览器原生 `HTMLImageElement` / `createImageBitmap` 绘制到离屏 Canvas（现代浏览器自动应用 EXIF 旋转方向），并将最长边等比限制在 **`<= 2400 px`**（对 `52×52` 板仍提供 `~46 px/豆` 充裕采样率，内存占用 `< 23 MB`）。
- **两阶段计算解耦（保证丝滑帧率）**：
  - `align` 阶段拖动四角时，先调 `isConvexClockwiseQuad` 校验凸性，再通过 SVG `<polygon>` + 透视投影公式实时绘制网格线与采样小圆环（`computeHomography` 每次 `< 0.02 ms`，60fps 零卡顿），松手或点「下一步：识别色号」时才执行一次 `warpBoardImage + extractBoardFeatures`；
  - `calibrate` 阶段调整 `emptySensitivity`、点选 `emptySeedCells`、添加 `anchors` 或切换 `maxColors / allowedPaletteIds` 时，全部复用内存中的 `CellFeature[]` 直接调 `resolveBoardGrid`，响应时间 `< 5 ms`。
- **转入画布作品契约（严格对齐 `src/studio/model.ts`）**：
  - 点击「进入像素编辑」时，调用 `createWork(name, config(w, h), result.grid, "实拍还原")` 后必须精确赋值：
    ```ts
    work.ref = warpedDataUrl; // warpBoardImage 输出的 (w*24) × (h*24) 正交图，宽高比严格等于 w/h
    // 注意：model.ts 中 layer() 的 scale 基准为 1（而非 100），透明度字段为 alpha（而非 paper）！
    work.layer = {
      ...layer(),
      alpha: 65,
      beads: 75,
      visible: true,
      locked: true,
    };
    work.spec = preset.spec; // "MARD · 2.6 mm" 或 "MARD · 5 mm"
    work.bw = w; // 同步物理单板宽高，避免 52×52 小豆板在「跟拼」中被误切成 4 块 29×29 板
    work.bh = h;
    ```
    因 `.paint5` 容器 `aspectRatio: w / h` 且 `.paint5 > img` 为 `inset: 0; object-fit: contain`，在 `scale: 1, x: 0, y: 0, angle: 0` 下垫图与每一颗豆子 **1:1 像素级严丝合缝**！

### 3. 对现有文件的逐项改造清单（含既有 E2E 避坑）

| 文件路径                      | 改动类型 | 具体修改内容与避坑红线                                                                                                                                                                                                                                                                                                                      |
| :---------------------------- | :------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/algorithm/structure.ts`  | **修改** | 将内部递归 `visit()` 重写为基于 `Int32Array` 显式栈的**非递归迭代式 Tarjan 算法**（防 128×128 爆调用栈），签名扩展为 `structure(grid: number[], w: number, maxDim = 36)`，保持默认 36 格向后兼容 `tests/structure.test.mjs`                                                                                                                 |
| `src/algorithm/board-scan.ts` | **新增** | 实现 `isConvexClockwiseQuad`、`computeHomography`、`warpBoardImage`、`extractBoardFeatures`、`resolveBoardGrid`                                                                                                                                                                                                                             |
| `src/studio/BoardScan.tsx`    | **新增** | 实现选板规、带 4× 放大镜（Loupe）的四角拖拽对齐器、`pegboard_wip / ironed_piece` 模式切换、空钉吸管与锚点校色向导弹窗                                                                                                                                                                                                                       |
| `src/studio/board-scan.css`   | **新增** | 四角控制柄触控热区（`>= 44×44px`）、放大镜浮窗、低置信度虚线提示框样式                                                                                                                                                                                                                                                                      |
| `src/studio/Studio.tsx`       | **修改** | 1) 顶栏「导入作品」旁新增「实拍还原」按钮（**注意：`tests/studio.spec.js:490` 硬断言首页 `创作方式` 按钮组为 5 项且在 390×844 首屏完整露出「最近作品」，勿直接往 `actions` 塞第 6 张大卡片**）；<br>2) 作品库筛选标签加入 `"实拍还原"`；<br>3) `Canvas` 的 `retake` 回调对 `p.origin === "实拍还原"` 路由回 `<BoardScan>`（而非 `NewWork`） |
| `tests/board-scan.test.mjs`   | **新增** | 合成透视倾斜 + 凹四边形拦截 + 中心黑孔 + 镜面高光 + 渐变暗影 + 暖黄偏色回归测试，并挂载到 `package.json` 的 `npm test`                                                                                                                                                                                                                      |

---

## 五、 量化测试与真机验收标准

- **合成基准回归（`board-scan.test.mjs`）**：
  - 构造带 $18^\circ$ 梯形透视倾斜、中心 30% 黑孔、局部纯白高光斑、线性明暗阴影场及暖黄偏色的 `29×29` 半成品测试图（含白豆 `H1`、黑豆 `H7`、相近肤色与 40% 空钉位）：
  - 空钉位 vs 有豆位分类准确率（含白豆 `H1`）须 **= 100%**；
  - 经 1 颗白豆锚点校色后，色号精确还原率须 **≥ 98%**；
  - 单次 `52×52` 重采样与识别总耗时在桌面/主流手机浏览器中须 **< 60 ms**（拖动滑块校色 `< 5 ms`）。
- **真机实拍验收**：
  - 分别用手机在室内暖光灯、自然光斜拍（约 $15^\circ\sim25^\circ$ 倾角）实测透明 `52×52` 小豆半成品板与已熨烫小挂件成品，验证四角放大镜拖拽手感及进入画布后垫图 1:1 叠合精度。
