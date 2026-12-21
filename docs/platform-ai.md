# 平台 AI：本地联调、多厂商底座与上线放行标准

本仓库将平台 API、后台 Worker 与前端 Vite 工作台放在同一仓库，运行时作为独立进程协同。普通转图、尺寸比较、换色、精修与打印均在浏览器本地完成；平台服务仅负责会话鉴权、点数预扣/实扣账本与服务端生图任务调度。

## 启动与验证

先按 [README 的平台联调说明](../README.md#平台-ai-点数服务本地联调) 准备独立的本机 PostgreSQL 数据库。运行 `npm run dev:platform` 会同时启动 Vite、平台 API 与后台 Worker，均仅监听本机回环地址。打开「AI 创作 → 平台生成 · 测试点数」即可联调。面向静态托管构建时按 `VITE_DOUGE_STATIC_PREVIEW=1 VITE_DOUGE_PLATFORM=0 npm run build` 显式关闭该入口，只部署 `dist/`。

| 入口                                                                     | 用途                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `npm run dev:platform`                                                   | 本机一键启动（需设置 `DOUGE_PLATFORM_DB_URL`），默认页面端口 `5173`、API 端口 `8789`                                |
| `npm run platform:api`、`npm run platform:worker`                        | 配合 `DOUGE_PLATFORM_LOCAL=1` 与 `DOUGE_PLATFORM_DB_URL` 分别启动 API 与后台 Worker                                 |
| `npm run test:platform`                                                  | 指定 `DOUGE_PLATFORM_TEST_DB_URL`，在真实 PostgreSQL 下验证并发抢占、幂等冲突、失败退点、落盘恢复与会话隔离         |
| `npx playwright test --config=tests/playwright.platform.config.mjs`      | 验证前端点数状态展示、幂等重试与转图进编辑器契约                                                                    |
| `npx playwright test --config=tests/playwright.platform-live.config.mjs` | 先以 `DOUGE_PLATFORM_WEB_PORT=5193 npm run dev:platform` 启动真实本机进程，再用浏览器端到端验证刷新恢复与成图入画布 |

## 当前已实现能力

- **共享多厂商生图底座（`server/providers.mjs`）+ 默认离线回退**：
  - 未配置厂商密钥时，默认运行 `mock-v1` 档（发放 50 测试点，每单 10 点，输出固定测试 PNG 供离线联调）；
  - 配置环境变量 `DOUGE_PLATFORM_PROVIDER`（如 `Volcengine`、`DashScope`、`SiliconFlow`、`OpenAI`、`Gemini`）、`DOUGE_PLATFORM_API_KEY` 及可选 `DOUGE_PLATFORM_MODEL`、`DOUGE_PLATFORM_PRICE` 后，后台 Worker 自动切换为调用真实 `ImageProviderAdapter` 出图。
- **先冻结、验图落盘后实扣（`server/platform/core.mjs`）**：
  - 创建任务与冻结点数（`hold`）处于同一数据库事务，并限制单账号并发活跃任务上限（`maxActiveJobs`）；
  - 同一会话复用同一 `Idempotency-Key` 不会重复冻结，更换提示词返回 `409 idempotency_conflict`；
  - Worker 获取生成结果后，必须先通过 `inspectImageBytes` 二进制帧头与分辨率上限校验并原子写入私有目录（权限 `0600`），随后才在同一事务中标记 `succeeded` 并写入 `capture` 实扣流水；确定失败则写入 `release` 退还预扣点数。
- **安全响应头与生产环境防护（`server/platform/http.mjs`）**：
  - 全接口启用 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 与严格 `Content-Security-Policy`；
  - 当 `NODE_ENV=production` 时自动封禁免登录测试会话接口 `/api/platform/dev/session`；图片资产接口按会话所有权校验并根据真实魔数返回对应图像 MIME。
- **编辑器无缝衔接**：平台生成的图片在浏览器本地转成拼豆图纸并进入编辑器时，自动挂载原图为隐藏垫图（`work.ref`），并保持 `douge/1` 导出格式兼容。

## 公网上线前待完成项与放行条件

| 顺序 | 下一步事项                             | 放行完成标准                                                                                                                                                                     |
| ---- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 拼豆专用 Prompt 编排与自愈 Harness     | 按 [AI Harness 与演进路线图](ai-harness-and-roadmap.md) 落地风格卡、主体自动裁边满框（Auto-Trim）与 `CraftScore` 离线基准跑批，按「单次生成成本 ÷ 可直接实拼图纸率」选定主力模型 |
| 2    | 分档定价、双账本成本记录与超时查单对账 | 记录供应商真实任务号与微元成本，配置全局日预算熔断；对 `dispatch` 超时任务支持向上游查单后再决定 `capture` 或 `release`                                                          |
| 3    | 正式用户认证、私有云对象存储与内容审核 | 替换本机匿名会话为正式登录态；将本地 `data/platform-private` 替换为 S3/OSS/R2 私有桶；接入前置文本/参考图与后置生成图合规审核                                                    |
| 4    | 点数兑换码 / 正式支付对账              | 先通过签名兑换码核销验证付费闭环，正式接入支付时通过回调验签、幂等入账与退款冲销验收                                                                                             |
