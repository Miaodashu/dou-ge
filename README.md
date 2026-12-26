# 豆格 · 拼豆创作台 0.5

Node 20.20 或更新版本（纯 Node.js + 浏览器本地架构，无 Python 运行时依赖）。首次执行 `npm ci`，再执行 `npm run dev`。用同一浏览器、同一个地址打开，默认 `http://127.0.0.1:5173/`。浏览器本地数据（作品库、豆仓库存、AI 会话与实验样本）按域名和端口隔离存储在 IndexedDB 中。

## 日常使用

在首页选「图片转图」「小挂件」「自由绘制」「垫图描绘」或「实拍还原」。普通转图默认 64 格、24 色，小挂件从 24 格开始（16–36 格范围）。可调整宽高、构图和色数，在「比较其他方案」切换结果，直接进入创作台编辑。「实拍还原」支持上传已熨烫成品图或钉板垫板图，自动锁相识别行列与色号并 1:1 挂垫图进画布。

### 1. 转图与细节精控

- **比较推荐尺寸**：上传图片后点「比较推荐尺寸」，按当前取景与色数在本机对比实际图纸。小挂件可勾选「只推荐一体挂件尺寸」（仅横竖相连成一整块的候选参与推荐；此选项不自动补豆，也不代表熨烫后的实物强度）。
- **豆仓库存约束选色**：当「豆仓」当前规格已盘点至少 2 种有货色号时，新建转图可勾选 **「仅用豆仓有货色号」**，转换引擎将在全部模式下仅使用现有库存豆色寻找最优感知匹配。
- **像素对齐与细节精控**（展开折叠项）：
  - **像素网格对齐 & 识别像素画格数**：针对 AI 生成的像素风插画（AI Mixels）或现成像素图，自动识别真实逻辑格数并吸附不等宽/偏移的像素切线，消除双线与摩尔纹；
  - **背景容差**：勾选「去白底」后可调容差（`0` 仅剔除外框连通纯白底；`> 0` 自动采样四角主背景色剔除米白/灰底/彩底，并对边缘半透明像素做前景颜色反解去杂边）；
  - **最少单色豆数**：自动归并低于指定颗数的零散杂色豆（同时保护高对比度眼高光、瞳孔等关键语义锚点）；
  - **渐变抖动**：在目标限色色板内执行 Oklab 蛇形 Atkinson 误差扩散抖动，改善大幅人像与天空渐变的硬色阶。

### 2. 画布编辑与智能精修

- 创作台左侧为绘图工具（画笔 `B`、橡皮 `E`、吸管 `I`、填充 `G`、换色、直线 `L`、矩形、椭圆、框选 `M`、平移 `H`、`0` 适应屏幕、`Ctrl/Cmd + Z` 撤销、附加 `Shift` 重做）。单指绘制，双指缩放平移。
- 右侧面板支持切换 **色板、垫图、精修、历史、显示**：
  - **垫图**：分别调节参考底图与豆稿的不透明度，解锁后拖动/缩放/旋转定位，导出作品文件时自动剥离垫图保护隐私；
  - **精修**：提供本地算法驱动的 **「人像 / 宠物 / 动漫」一键题材优化** 以及选区/全图 **「净化杂色」**（保护轮廓与高光，支持随时从历史回退）；框选区域时也可在底部快捷栏一键「净化杂色」；
  - **历史**：保留最近 12 次格子修改及只读初始稿。

### 3. 豆仓、备料平替与分板跟拼

- 在「豆仓」按规格盘点，CSV 批量入库按增量累加。
- **备料与缺货平替建议**：备料按选定规格估算缺口；若某色号库存不足且豆仓中存在色差接近（$\Delta E_{00} \le 18$）且余量充足的有货豆色，面板会自动展示 **「豆仓有货平替建议」**，支持一键全图替换并记入撤销历史。
- **跟拼与核销**：按板和色号标记进度，完成后核对实际消耗确认扣减，退回时通过出入库流水冲销。图纸按左到右、上到下分页打印，实物大小与颜色请以真豆核对。

### 4. 本机存储与作品备份

- 作品、库存和主动纳入的样本存放在当前浏览器的 IndexedDB 中。原图与垫图默认仅用于当前会话，勾选「本机保留原图与垫图」才随作品持久化。
- 导出的 `douge/1` 作品文件与 `douge-library/1` 作品库备份仅包含图案矩阵、配置、历史与进度，不含参考原图、库存或密钥；导入时另存为新作品，不覆盖原作品。

---

## AI 实拍还原与多厂商配置

原「AI 创作」文生图页面已下线，访问旧路由 `#AI 创作` 会自动重定向回首页；历史 `origin: "AI 创作"` 作品仍可在作品库正常查看与编辑。AI 能力全面聚焦「实拍还原」：

- **实拍还原工作台**：在「实拍还原」弹窗内直接配置 AI 服务（无需跳转）；支持「钉板垫板图（半成品）」与「已熨烫成品图」双模式，四角透视拉正、4× 放大镜、锁相采样圆点预览、`列/行 ±1` 实时微调、同屏半透明重叠 + 按住看原图核对，并可 1:1 挂载拉直原图进入像素编辑。
- **本地优先与隐私分层**：本机自动锁相识别（`alignLatticePhase`）完全离线不上传；仅点击「AI 智能识别」（`POST /api/studio/analyze`）或「AI 修图」（原图正交重构）时，经用户二次确认才通过本机回环网关发往用户自配厂商，原图与密钥不落盘。无 API Key 时可复制动态格数咒语到豆包/即梦处理，再导入白底平涂图自动裁边落格。
- **多厂商预设连接（BYOK）**：本地开发服务（`npm run dev`）挂载 `server/ai.mjs`，仅接受本机回环地址（`127.0.0.1` / `localhost`）同源调用。配置弹窗以「视觉分析模型（主）」置顶、「图像重绘模型（可选增强）」为次级项；DeepSeek 官方等纯视觉预设自动隐藏生图框，火山方舟 / 百炼等双能力厂商在生图预设首位提供「仅视觉分析（不启用重绘）」。支持六大内置预设：
  - **OpenAI**（`gpt-image-1` 支持参考图改绘、视觉 `gpt-4o-mini`）
  - **Google Gemini**（`gemini-2.5-flash-image`、视觉 `gemini-2.5-flash`）
  - **DeepSeek 官方**（纯视觉 `deepseek-flash` / `deepseek-v4-flash`，不提供图像生成接口）
  - **火山方舟 · 豆包**（首推视觉 `deepseek-v4-1-flash-261214`，保留 `doubao-seed-1-6-vision-250815` / `doubao-1-5-vision-pro-32k-250115` 与 `ep-...` 接入点；重绘默认 `doubao-seededit-3-0-i2i-250628`，也可选择仅视觉分析）
  - **阿里百炼 · 千问图像 / 万相 / Qwen**（重绘默认 `qwen-image-3.0`，含 `qwen-image-3.0-pro` / `qwen-image-2.1-turbo` / `wan2.7-image` / `wan2.7-image-pro` 参考图改绘与 `z-image-turbo` 文生图；视觉默认 `qwen3.7-plus`，含 `qwen4-max` / `qwen3.8-flash` / `qwen3-vl-plus`，支持仅视觉分析模式）
  - **SiliconFlow · 硅基流动**（`Kwai-Kolors/Kolors`、视觉 `Qwen/Qwen2.5-VL-72B-Instruct`）
  - 也可在启动前通过环境变量 `DOUGE_IMAGE_BASE` 注入受信任的 HTTPS 兼容接口根地址。
  - 纯视觉会话下 Stage A「AI 智能识别 / 视觉精校」与本机结构修补、外部白底图导入照常可用，Stage B「AI 修图」按钮自动禁用并提示切换支持重绘的模型；模型名含 `deepseek` 的视觉调用默认关闭深度思考（`thinking: { type: "disabled" }`），百炼 `qwen` 视觉模型默认附加 `enable_thinking: false`，并在上游 400 时自动降级重试。
- **密钥与安全边界**：
  - API Key **零落盘**：提交测试连接后输入框立即清空，密钥仅存于本机 Node 进程内存中（有效期 30 分钟，重启服务或点「清除配置」立即销毁，绝不写入浏览器存储、数据库或日志）；
  - 服务端内置 `server/security.mjs`：拦截私网/云元数据 IP 与 DNS 重绑定（防 SSRF）、强制厂商图片下载域名白名单、校验 PNG/JPEG/WebP 二进制帧头并拦截 `> 4096×4096` 像素解压炸弹与 SVG 脚本注入、全量报错密钥脱敏及单会话并发限流；`/api/studio/analyze` 返回的模型 JSON 经 `sanitizeVisionAnalysis` 逐字段白名单清洗与范围夹紧。

构建纯静态托管包（自动关闭本机配置入口，仅提供离线演示）：

```sh
VITE_DOUGE_STATIC_PREVIEW=1 VITE_DOUGE_PLATFORM=0 npm run build
```

只交付 `dist/`，不要上传服务端目录、数据库、原图或真实凭证。

### 公网 HTTPS 部署（启用 AI 代理）

面向 Aliyun ECS（Ubuntu 24.04）+ Nginx + systemd + certbot 的完整步骤见 [docs/deploy.md](docs/deploy.md)。要点：

- 本地执行 `npm run build`（**不要**设置 `VITE_DOUGE_STATIC_PREVIEW=1`，否则会隐藏 AI 配置入口），2C/2G 服务器上不要跑构建；上传 `dist/`、`server/`、`src/assets/palette.json` 等运行时文件。
- 生产入口 `npm start` → `node server/serve.mjs`：托管 `dist/`（SPA 回退 + 哈希资源长缓存）并挂载 `/api/studio/*`，仅监听 `127.0.0.1:${PORT}`（默认 `8788`）。
- 设置 `DOUGE_PUBLIC_ORIGIN=https://douge.pengonline.com` 允许同域名 Nginx 反代后的同源调用；未设置时公网 HTTPS Origin 仍返回 403，本机回环开发行为不变。可选 `DOUGE_IMAGE_BASE` 指定受信任的厂商兼容 HTTPS 根地址。
- 示例配置：`deploy/douge.service`、`deploy/nginx-douge.conf`。

---

## 数据实验室与离线评测

- 在导航栏进入「数据实验室」，可从当前作品纳入经许可的样本，对人像、宠物、动漫及小挂件样本执行同条件 A/B 盲选、微调记录与封存覆盖统计，并导出不含图像与自由文本的匿名统计明细。
- 命令行合成基准与离线评测（无需浏览器）：

```sh
npm run build
node scripts/quality-fixtures.mjs ./data/quality-demo
node scripts/quality.mjs ./data/quality-demo/samples.json ./data/report.html
node scripts/quality.mjs ./data/quality-demo/samples.json ./data/mini-report.html --mini
```

---

## 开发测试与浏览器验收

### 1. 构建与全量单元测试

运行 TypeScript 类型检查、Vite 生产构建及全部 Node 单元测试（算法引擎、感知色差/CIEDE2000、像素网格对齐、尺寸推荐、结构分析、精修、分板库存、工作室模型、多厂商适配器与安全守卫）：

```sh
npm test
```

### 2. 无真实素材的端到端浏览器验收

首次安装 Playwright Chromium（或通过 `DOUGE_CHROMIUM_EXECUTABLE` 指定本机 Chrome 可执行文件）后执行：

```sh
npx playwright install chromium
npm run test:acceptance
```

该命令自动生成合成测试图，在隔离的 `127.0.0.1:5182` 启动测试服务并运行全部创作台、移动端 390px/710px 响应式布局、小挂件、实拍还原（含 VLM 分析、±1 锁相、叠图核对与密钥零落盘）与 Worker 故障恢复测试，无需真实图片或真实 API Key。

---

## 平台 AI 点数服务：本地联调

平台 API、后台 Worker 与前端工作台位于同一仓库，默认 `npm run dev` 不挂载平台服务。平台账本采用 PostgreSQL 事务实现「先预扣冻结、落盘校验后实扣、失败释放」。未配置厂商密钥时默认使用 `mock-v1` 离线测试图；配置 `DOUGE_PLATFORM_PROVIDER` 与 `DOUGE_PLATFORM_API_KEY` 后，Worker 自动通过 `server/providers.mjs` 执行真实多厂商生图。

1. 准备一个**独立本机 PostgreSQL 数据库**（绑定 `127.0.0.1`，切勿使用生产库）。
2. 指定 `DOUGE_PLATFORM_DB_URL` 启动联调服务：

```sh
DOUGE_PLATFORM_DB_URL=postgres://localhost:5432/douge_dev npm run dev:platform
```

3. 如需接入真实生图厂商联调，附加 `DOUGE_PLATFORM_PROVIDER`、`DOUGE_PLATFORM_API_KEY`（及可选 `DOUGE_PLATFORM_MODEL`、`DOUGE_PLATFORM_PRICE`）。
4. 账本与并发事务测试：指定独立测试库 `DOUGE_PLATFORM_TEST_DB_URL` 后执行 `npm run test:platform`。

---

## 目录结构

- `src/main.tsx`：前端挂载入口
- `src/studio/`：统一工作台（首页、新建转图、实拍还原、像素画布与精修、豆仓备料与分板跟拼、数据实验室与盲选评估）
- `src/algorithm/`：拼豆转换核心与 Web Worker（`color.ts` 统一 Oklab/CIEDE2000 度量、`engine.ts` 多模式采样与锚点限色、`grid-snap.ts` 像素网格检测与吸附、`mini.ts` / `pendant.ts` / `structure.ts` 小挂件与连通结构、`size-advice.ts` 尺寸推荐、`quality.ts` / `retouch.ts` / `smart.ts` 智能精修）
- `src/render/`：色板映射、画布渲染与取景变换
- `src/storage/`：分板与库存纯函数（`boards.ts`）、评测汇总（`eval.ts`）、画笔插值（`records.ts`）
- `src/assets/`：MARD 221 色卡（`palette.json`）与内置示例素材
- `server/`：本机/生产多厂商生图代理（`ai.mjs`）、生产静态与 API 入口（`serve.mjs`）、统一厂商适配器（`providers.mjs`）、安全守卫（`security.mjs`）与平台点数服务（`platform/`）
- `deploy/`：公网 HTTPS 部署示例（`douge.service`、`nginx-douge.conf`）
- `scripts/`：自动化验收启动器、合成样本生成与离线质量对比脚本
- `tests/`：Node 单元测试与 Playwright 端到端测试套件
- `docs/`：专项架构与质量文档

## 延伸阅读

- [Agent 施工交接清单（原子化工作包与避坑红线）](docs/agent-handoff-checklist.md)
- [公网 HTTPS 部署指南（ECS + systemd + Nginx + certbot）](docs/deploy.md)
- [阶段总结、「AI 洗图与萌化台」转型方案与产品路线图](docs/ai-harness-and-roadmap.md)
- [实拍拼豆板（半成品 / 成品）逆向还原图纸设计规范](docs/board-scan-spec.md)
- [转图算法复核与演进记录](docs/algorithm-audit.md)
- [尺寸推荐、小尺寸取舍与出图可靠性](docs/size-quality.md)
- [平台 AI 内测架构与放行标准](docs/platform-ai.md)
