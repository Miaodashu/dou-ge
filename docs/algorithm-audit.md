# 转图算法复核与演进记录

本文档记录豆格拼豆转换核心（`src/algorithm/`）的两轮关键复核与改进，涵盖透明度/背景边界修复、感知色差统一、限色锚点保护、AI 伪像素网格对齐、防混色下采样与库存约束选色。

---

## 第一轮改进：透明孔保护与外框连通去白底（基线 `0f151d2`）

本轮修复能在合成图复现的背景与透明边界问题，不改基准色卡（MARD 221 色）、不把软件连接度等同于实物强度：

1. **去白底按外边连通性删除**：原先内部透明孔也作为去白底的起点，会把与内孔相邻、被深色主体围住的白色饰边误删。改为只从图像四条外框出发，沿四邻接连通的透明区/近白区扩散；被围住的透明孔依然为空，但不再误删邻接白色。
2. **禁止在全透明格中自动补豆**：普通模式在限色前排除源图完全透明的格子，防止轮廓或重绘后处理填孔、白白占用一个颜色名额。
3. **挂件试拼检查单辨识白豆**：纯白有豆格加方框标记，与空格区分；分离块与单豆细连接标记保持不变。

### 第一轮核验结果

- 外白底、内白饰边、透明孔 3 组定向用例：三种普通模式合计，内白饰边误删 **12 → 0**，透明格误补 **1 → 0**。
- 221 个色卡值与 259 个确定性 RGB 输入：加速 Oklab 搜索与暴力遍历 **480 / 480 完全一致**。

---

## 第二轮改进：感知色彩统一、锚点限色、网格对齐与实拼闭环

针对社区主流拼豆与像素化工具（Pindo、Perler_Beads_Generator、Retro Diffusion K-Centroid、SpriteFusion Pixel Snapper 等，仅做公开特性与算法原理对标，不移植任何外部 GPL 代码）的横向复核，落地了 7 项核心升级与 1 项墨线缺陷修复：

1. **全模块统一感知色彩底座（`src/algorithm/color.ts`）**
   - 抽出共享的精确 `sRGB ↔ Linear RGB ↔ Oklab` 与 **Sharma 2005 CIEDE2000（$\Delta E\_{00}$）** 度量及 221 × 221 预计算矩阵，统一 `engine.ts`、`size-advice.ts`、`pendant.ts`、`quality.ts`、`retouch.ts`、`smart.ts`，消除原先多套硬编码 sRGB 加权欧氏距离并存造成的跨模块判定分歧。
2. **局部对比度语义锚点保护 + K-Medoids（PAM）全局限色（`engine.ts: detectAnchors, limit`）**
   - 解决旧贪心选色（`errors * sqrt(hist)`）在压低颜色上限（如 6～12 色）时把 1～2 颗眼珠高光、瞳孔或红唇点睛色吞并进背景灰的问题；
   - 自动识别局部强对比极暗/极亮/高彩度稀有色并锁定保底槽位，其余槽位通过加权 PAM 局部交换严格降低全图总感知量化误差。
3. **AI 伪像素网格周期检测与自适应 Walk-Cuts 对齐（`src/algorithm/grid-snap.ts`）**
   - 针对 AI 生成的像素风图像（AI Mixels：像素块宽窄不一、相位偏移、边缘抗锯齿糊边），通过一维高通梯度投影的精确率 × 召回率评分识别真实逻辑格数（`detectPixelGrid`），并用全局相位锁定 + $\pm 5$ 子像素有界局部 Walk-Cuts 吸附切线、剥离 1 子像素接缝糊边（`snapSupersampledDetail`）。
4. **Oklab K-Centroid（$K=2$）防混色下采样与亮红误判黑线修复（`engine.ts`）**
   - 当 16 × 16 采样格跨越双色边界（格内 Oklab 方差 $\ge 0.003$）时，执行确定性 $K=2$ 聚类取主导簇质心匹配豆色，消除红绿/黄蓝交界处因算术平均混出第三种灰褐脏边豆的现象；`原图还原` 模式同步升级为线性光均值；
   - 修复 `preserve()` 中仅凭 `(R + 2G + B) / 4 < 125` 未过滤高彩度而将鲜红纯色块对角处误判为黑墨线（`H7`）的问题。
5. **动态可用豆色掩码与豆仓缺色平替（`allowed` + `nearestSubstitute`）**
   - 引擎支持动态传入 `allowed` 可用色索引集合并自动失效重置 RGB 哈希缓存，保证全部 10 种模式仅输出用户豆仓有货色号；备料页基于 $\Delta E_{00}$ 自动给出库存充足的近色平替方案。
6. **外框共识任意背景容差与边缘前景反解（`bgTolerance`）**
   - 在默认 `bgTolerance = 0` 严格保持纯白底行为不变的前提下，`bgTolerance > 0` 时对图像四边与四角做 Oklab 直方图共识聚类，沿外框连通并结合局部梯度防漏步长剔除米白/浅灰/彩色纯底，同时对紧邻已删背景的半透明/抗锯齿混合像素做背景色反解（Color Unmixing）。
7. **锚点安全的散豆归并（`minBeads`）与受限色板 Oklab Atkinson 抖动（`dither`）**
   - `minBeads` 自动将低于阈值颗数的非锚点稀有杂色合并至相邻或最近现有豆色，减少实拼翻盒找豆成本；
   - `dither` 在已限色的目标子色板内按蛇形扫描执行 Oklab 6/8 Atkinson 误差扩散（跳过透明格、墨线与腮红），在严格不超色数上限的前提下平滑大幅渐变。

---

## 自动化复跑与回归命令

```sh
npm ci
npm test
npm run test:acceptance
```

若需与历史旧版 Worker 构建产物对比合成样本输出：

```sh
node scripts/check-transparency.mjs /path/to/baseline-worker.js
node scripts/quality-fixtures.mjs /tmp/douge-fresh-synthetic
node scripts/compare-workers.mjs /path/to/baseline-worker.js /tmp/douge-fresh-synthetic/samples.json
```

合成用例与单元测试用于验证数学精确性、不变量与边界行为；电子色卡与不同批次实物豆粒的色差、熨烫牢度仍须通过真豆试拼核验。
