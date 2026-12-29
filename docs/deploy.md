# 公网 HTTPS 部署（Aliyun ECS + systemd + Nginx + certbot）

目标拓扑：浏览器访问 `https://douge.pengonline.com` → Nginx（443/TLS，托管 `dist/`）→ 本机 Node `server/serve.mjs`（仅监听 `127.0.0.1:8788`，挂载 `/api/studio/*` AI 代理）。AI 密钥由用户在浏览器输入，只保存在服务器 Node 进程内存中 30 分钟，不落盘、不写日志。

适用环境：Aliyun ECS Ubuntu 24.04，2C/2G，Node 20.20+。**2G 内存机器不要在服务器上执行前端构建**（Vite/tsc/依赖安装很容易 OOM）；在本地构建后只上传产物。

## 1. 本地构建与上传（AI 启用版）

```sh
# 在开发机执行，不要加 VITE_DOUGE_STATIC_PREVIEW=1（那是纯静态预览，会隐藏 AI 配置入口）
npm ci
npm test          # 包含 npm run build
```

打包并上传到服务器 `/opt/douge`（路径可按实际调整，需与 systemd / Nginx 配置一致）：

```sh
# 服务器运行时只需要 dist/、server/ 和色板文件；server/*.mjs 仅使用 Node 内置模块
# 注意 server/providers.mjs 会读取 src/assets/palette-mard-291.json 与 src/assets/palette.json，必须随服务端一起上传。
tar czf douge-dist.tgz dist server src/assets/palette.json src/assets/palette-mard-291.json package.json package-lock.json deploy
scp douge-dist.tgz <user>@<ecs-ip>:/tmp/
```

在服务器上解包：

```sh
sudo mkdir -p /opt/douge
sudo tar xzf /tmp/douge-dist.tgz -C /opt/douge
sudo useradd --system --home /opt/douge --shell /usr/sbin/nologin douge 2>/dev/null || true
sudo chown -R douge:douge /opt/douge
```

`server/serve.mjs` 及 `server/ai.mjs` / `providers.mjs` / `security.mjs` / `proxy.mjs` 全部使用 Node 内置模块，运行时无需 `node_modules`；如需在服务器上执行 npm 命令，可运行 `sudo -u douge npm ci --omit=dev`（可选，仅用于脚本入口）。

## 2. 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | Node 监听端口，默认 `8788`，仅绑定 `127.0.0.1`（代码中固定，不会监听 `0.0.0.0`） |
| `DOUGE_PUBLIC_ORIGIN` | 允许调用 `/api/studio/*` 的公网源白名单，逗号分隔的 HTTPS origin，例如 `https://douge.pengonline.com`。未设置时公网 HTTPS Origin 一律 403 |
| `DOUGE_IMAGE_BASE` | 可选：受信任的厂商兼容 HTTPS 接口根地址（仅在需要自定义接入点时设置，勿填任意地址） |

不设置 `DOUGE_PUBLIC_ORIGIN` 时仍保留本机 `http://127.0.0.1:<port>` / `http://localhost:<port>` 调试入口；公网域名必须显式加入白名单。服务端不读取 `X-Forwarded-*` 做安全判断。

## 3. systemd

```sh
sudo cp /opt/douge/deploy/douge.service /etc/systemd/system/douge.service
# 按需编辑 User/Group/WorkingDirectory/Environment（PORT、DOUGE_PUBLIC_ORIGIN）
sudo systemctl daemon-reload
sudo systemctl enable --now douge
sudo systemctl status douge
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/api/studio/options \
  -X POST -H 'Host: 127.0.0.1:8788' -H 'Origin: http://127.0.0.1:8788' \
  -H 'X-Douge: studio' -H 'Content-Type: application/json' -d '{}'
```

补充：`deploy/douge.service` 中 `ReadOnlyPaths=/opt/douge`、`ProtectSystem=strict` 仅允许读取项目目录，符合密钥不落盘的约束；如实际路径不同请同步修改。

## 4. Nginx + certbot

```sh
sudo apt-get update && sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo cp /opt/douge/deploy/nginx-douge.conf /etc/nginx/sites-available/douge.conf
# 首次签发证书前，先确认 80 端口 server 块可访问（或使用 certbot --nginx 自动修改配置）
sudo nginx -t
sudo ln -sf /etc/nginx/sites-available/douge.conf /etc/nginx/sites-enabled/douge.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d douge.pengonline.com
sudo systemctl list-timers | grep certbot   # 确认自动续期定时器
```

若证书尚不存在导致 443 配置无法通过 `nginx -t`，先注释 443 整段，仅启用 80 端口并运行 `sudo certbot certonly --webroot -w /opt/douge/dist -d douge.pengonline.com`（或 `--nginx`）签发后再取消注释并 reload。

Nginx 配置要点（见 `deploy/nginx-douge.conf`）：

- 80 → 443 重定向，保留 `/.well-known/acme-challenge/` 供续期；
- 443 server 的 `root` 指向 `/opt/douge/dist`，`location /` 使用 `try_files $uri $uri/ /index.html` 做 SPA 回退，`index.html` 使用 `Cache-Control: no-cache`；
- `location /assets/` 对 Vite 带哈希静态资源设置一年 `immutable` 缓存；
- `location /api/studio/` 反向代理到 `http://127.0.0.1:8788`，`proxy_set_header Host $host`，`proxy_set_header X-Real-IP $remote_addr`，`client_max_body_size 20m`，`proxy_read_timeout 130s`（服务端上游超时 120s）。

## 5. 验收

```sh
curl -sI https://douge.pengonline.com/                       # 200, Cache-Control: no-cache
curl -sI https://douge.pengonline.com/assets/<hash>.js       # 200, immutable
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST https://douge.pengonline.com/api/studio/options \
  -H 'Origin: https://douge.pengonline.com' \
  -H 'X-Douge: studio' -H 'Content-Type: application/json' -d '{}'   # 200
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST https://douge.pengonline.com/api/studio/options \
  -H 'Origin: https://evil.example.com' \
  -H 'X-Douge: studio' -H 'Content-Type: application/json' -d '{}'   # 403
```

更新发布：本地重新 `npm run build`，上传新的 `dist/` 覆盖 `/opt/douge/dist`，无需重启 Node（静态由 Nginx 直接提供；若改动了 `server/` 则 `sudo systemctl restart douge`）。
