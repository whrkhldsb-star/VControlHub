# VControlHub 新 VPS 部署指南

本文档用于把 VControlHub（服务器管理 + 分布式云盘平台）部署到一台干净的 VPS。所有敏感值请只写入目标机器的 `.env.local`，不要提交到仓库。

## 1. 系统依赖

推荐 Ubuntu/Debian：

```bash
sudo apt-get update
sudo apt-get install -y curl git build-essential openssh-client rsync iproute2 aria2 postgresql postgresql-contrib caddy
# 如需密码方式 SSH 执行命令，再安装：
sudo apt-get install -y sshpass
```

安装 Node.js 22 LTS 或更新版本，并确认：

```bash
node -v
npm -v
```

## 2. 获取代码与安装依赖

自动选择最新正式版可使用[一行生命周期菜单](../deploy/README.md#快速部署)。手工部署时先选定一个已发布的标签，下例以 `v0.4.0` 为例。

```bash
git clone --branch v0.4.0 https://github.com/whrkhldsb-star/VControlHub.git /opt/VControlHub
cd /opt/VControlHub
npm ci
```

## 3. 初始化 PostgreSQL

示例命令（请替换密码）：

```bash
sudo -u postgres createuser vcontrolhub || true
sudo -u postgres createdb vcontrolhub -O vcontrolhub || true
sudo -u postgres psql -c "ALTER USER vcontrolhub WITH PASSWORD '<CHANGE_ME_DB_PASSWORD>';"
```

## 4. 配置环境变量

```bash
cp .env.example .env.local
chmod 600 .env.local
$EDITOR .env.local
```

必须替换：

- `DATABASE_URL`：目标 VPS 的 PostgreSQL 地址。
- `AUTH_SESSION_SECRET`：用 `openssl rand -base64 48` 生成。
- `ENCRYPTION_KEY`：用 `openssl rand -hex 32` 生成。服务器密码、SSH 私钥、两步验证密钥、AI Key 和其他外部服务凭据都用它加密保存；之后不要更换，并与数据库备份一起妥善保管。
- `ADMIN_INITIAL_PASSWORD`：首次 seed 创建管理员用的一次性强密码。
- `NEXT_PUBLIC_APP_PUBLIC_LABEL`：部署域名或站点名。

生产环境保持 demo fallback 全部为 `false`。

## 5. Prisma 与初始化数据

Prisma 7 本项目使用 `prisma.config.ts` 读取 `DATABASE_URL`，执行命令前请加载 `.env.local`：

```bash
set -a; . ./.env.local; set +a
npm run prisma:generate
npm run prisma:deploy
npm run db:seed
```

`db:seed` 会创建/更新权限、角色和初始管理员；再次执行不会覆盖已修改过的管理员密码。

上面的命令适用于新建的空数据库。升级已有数据的数据库时改用发布迁移 `node scripts/release-migrate.mjs --pre-migrate-backup --seed`（`deploy/install.sh`、`deploy/upgrade.sh` 都这样做）：它在迁移之后还会用 `ENCRYPTION_KEY` 加密旧版本留下的明文凭据；某个已保存的凭据无法用当前密钥解开时，它会停止并列出表、列和行 id，详见 `deploy/README.md` 的“统一发布迁移”。

## 6. 构建与启动

```bash
VCONTROLHUB_ALLOW_BUILD=1 npm run build
npm run build:runtime
NODE_ENV=production NEXT_HOST=127.0.0.1 PORT=3000 npm run start
```

`npm run build` 会先检查本机的 `vcontrolhub-next.service`，避免直接覆盖正在提供服务的 `.next`。首次手动安装时用 `VCONTROLHUB_ALLOW_BUILD=1` 明确放行。服务运行后，用 `sudo bash deploy/upgrade.sh` 更新到最新正式版。脚本在独立目录构建，再切换并按新版本的模板重写 systemd 单元。固定版本、跟随分支和原版本重建见[升级部署](../deploy/README.md#升级部署)。

SSH WebSocket 代理另启一个进程：

```bash
SSH_WS_HOST=127.0.0.1 SSH_WS_PORT=3001 npm run start:ssh-ws
```

生产建议使用 `deploy/systemd/` 下模板创建 systemd 服务。`deploy/upgrade.sh` 按新版本的模板重写这些单元（见 `deploy/README.md`），自己的设置请写入 `systemctl edit <单元>` 生成的 drop-in。

## 7. 反向代理

参考 `deploy/Caddyfile.example`，将域名替换为目标域名。基本路由：

- `/` → Next.js `127.0.0.1:3000`
- `/ssh` → SSH WebSocket proxy `127.0.0.1:3001`
- `/rdp` → 同一 SSH WebSocket proxy `127.0.0.1:3001`（Windows 远程桌面）
- 可选 `/direct` → 本机存储直连网关 `127.0.0.1:31888`
- 可选 `/files-proxy` → AList
- 可选 `/emby`、`/web` → Emby

`deploy/upgrade.sh` 沿用现有反向代理配置。`deploy/install.sh` 按模板重写整个 `/etc/caddy/Caddyfile`，并在同目录保留最近 5 份 `Caddyfile.bak.<时间>`。手工加的规则应同步到模板，否则升级后需从备份恢复。已有的 Caddyfile 不是安装器写的（没有 `# Managed by VControlHub installer:` 这一行，可能还托管着其他站点）时，安装器停下并说明原因；确认要替换时以 `TAKE_OVER_CADDYFILE=1` 重跑，原文件留作备份，其中的其他站点可从备份加回。

## 8. 验证

```bash
npm run typecheck
npm run lint
npm test
curl -I http://127.0.0.1:3000/login
```

服务已经在运行时，不要为了验证再执行 `npm run build`：构建会覆盖正在使用的 `.next`。

浏览器访问你的域名，登录后先进入“修改密码”更换初始密码，再添加 SSH 密钥、服务器和存储节点。

## 9. 可移植性注意事项

- 不要硬编码当前域名、仓库路径或凭据；通过 `.env.local` 和 systemd 环境文件配置。
- 每台服务器的本地存储目录需提前创建并授权给运行用户。
- 远端文件下载/流式访问优先从目标服务器直连用户；控制端只保存必要元数据。
- 生产禁用 demo fallback；数据库不可用时应失败并告警，而不是回落到演示数据。

## 10. 安全边界：应用用户与 Docker

- 安装器把应用用户加入 `docker` 组（`deploy/install.sh` 的 `usermod -aG docker`），快捷服务、Docker 页和 Compose 项目都靠它调用本机 dockerd。**能访问 `/var/run/docker.sock` 就等价于宿主 root**：一旦 Web/worker 进程被远程执行代码，`docker run --privileged -v /:/host` 可以读写整台宿主（含 `.env.runtime`、PostgreSQL 数据目录和所有客户的存储）。systemd 单元上的 `ProtectSystem=strict`、`NoNewPrivileges`、`SystemCallFilter` 等只约束进程本身，拦不住与守护进程的 API 对话。
- 不需要快捷服务/Docker 功能的部署，请用 `SKIP_DOCKER=1` 安装，并把应用用户移出 `docker` 组（`gpasswd -d <APP_USER> docker`）；需要的部署请把这台主机视为"应用进程可取得 root"的单租户主机，不要与其他敏感服务共用。
- 更严格的做法（尚未内置）：在应用与 dockerd 之间放一个只放行白名单端点、校验 `HostConfig`（拒绝 `Privileged`、`PidMode=host`、`CapAdd`、`/opt/<服务>` 以外的 `Binds`）的套接字代理，或改用 rootless Docker。
- 安装器会渲染并启用 `<APP_SLUG>-backup.timer`（每日 03:30 全量恢复备份，写入 `BACKUP_DIR`），保留天数与异地上传开关来自环境文件。
