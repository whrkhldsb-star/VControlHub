# VControlHub 部署与迁移说明

本目录提供把 VControlHub 部署到新机器的脚本和模板。默认应用标识为 `VControlHub` / `vcontrolhub`，安装脚本和打包脚本均支持通过 `APP_NAME`、`APP_SLUG`、`SITE_NAME`、`SERVICE_PREFIX`、`PACKAGE_ROOT_NAME` 和 `DOMAIN` 改成任意新品牌/新域名。目标是：在一台干净的 Debian/Ubuntu systemd 主机上，复制项目后可以通过一个脚本完成依赖安装、构建、数据库迁移、systemd 服务安装和 Caddy 反代配置。

## 快速部署

### 方式 A：一行生命周期菜单（推荐）

适合 **Debian 12 / Ubuntu 22.04+ systemd** 主机（`apt-get` 包管理）。菜单提供安装/重装、备份后更新、彻底卸载、健康检查、查看凭据和退出。安装时会询问域名、应用名/slug、安装目录、服务前缀、端口和仓库。安装、重装和更新的版本选择默认为 `latest-release`，回车接受默认值。

> 系统兼容说明：自动安装依赖支持 Debian/Ubuntu + systemd。RHEL、Rocky、AlmaLinux、Fedora、openSUSE、Arch 等其他 systemd Linux 可预装 Node.js 22.22.2+（22.x）、24.15+（24.x）或 26+、PostgreSQL、git、curl、make、gcc、Python 3、OpenSSL 与 Caddy，再以 `SKIP_PACKAGES=1 SKIP_DOCKER=1 DOMAIN=your.example.com` 运行 `deploy/install.sh`。非 apt 的无域名 Apache 自动配置不适用；使用域名和已安装的 Caddy。Windows 生产部署见 [Windows 指南](../docs/windows-development.md) 和 `deploy/windows/install.ps1`。

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | sudo DOMAIN=your.example.com bash
```

IP 直连/无域名：

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | sudo bash
```

常用覆盖项：

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | \
  sudo APP_DIR=/opt/VControlHub APP_SLUG=vcontrolhub SERVICE_PREFIX=vcontrolhub DOMAIN=your.example.com bash
```

如需私有仓库或 fork：

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | \
  sudo REPO_URL=https://github.com/your-org/your-repo.git UPGRADE_REF=main APP_DIR=/opt/my-console DOMAIN=your.example.com bash
```

非交互/自动化环境必须通过 `VCONTROLHUB_ACTION` 选择操作。完整卸载还要求 `VCONTROLHUB_UNINSTALL_CONFIRM=1`，防止误删：

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | \
  sudo VCONTROLHUB_ASSUME_DEFAULTS=1 VCONTROLHUB_ACTION=install DOMAIN=your.example.com bash

curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | \
  sudo VCONTROLHUB_ASSUME_DEFAULTS=1 VCONTROLHUB_ACTION=update UPGRADE_REF=latest-release bash

curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh | \
  sudo VCONTROLHUB_ASSUME_DEFAULTS=1 VCONTROLHUB_ACTION=uninstall VCONTROLHUB_UNINSTALL_CONFIRM=1 bash
```

安装成功后查看首次登录密码：

```bash
sudo /opt/VControlHub/deploy/install.sh --show-credentials
```

### 完整卸载

卸载器没有保留模式，始终不可恢复地删除应用数据库/角色、密钥配置、运行数据、应用用户、unit、安装器管理的反向代理配置，以及本机 VControlHub Quick Service 容器和数据目录。先用 `--dry-run` 核对精确作用域：

```bash
sudo /opt/VControlHub/deploy/uninstall.sh --dry-run
sudo /opt/VControlHub/deploy/uninstall.sh --yes
```

Node.js、PostgreSQL、Caddy、Apache 和 Docker 是共享系统软件包，不会卸载；无关 Docker 容器、网络、卷和镜像不会删除。

> 该入口不会要求先手动 clone，也不会把 token/密码写入文档或 Git remote。私有仓库请优先使用机器上已有 SSH deploy key 或临时 HTTPS 凭据。

### 方式 B：已有 Git 仓库目录部署

适合已经把代码放在服务器上的情况。仓库里不要提交 `.env.local`、私钥、数据库备份、上传/下载文件或日志。

```bash
sudo APP_NAME="my-console" APP_SLUG=my-console SITE_NAME="我的控制台" APP_DIR=/opt/my-console DOMAIN=your.example.com /opt/my-console/deploy/install.sh
```

### 方式 C：压缩包部署，解压后直接运行一键脚本

#### Linux 预构建包

GitHub Release 提供 Linux x64、glibc 2.35 及以上、Node.js 22（至少 22.22.2）的预构建包和同名 `.sha256` 文件。下载两者后，在同一目录校验并解压到独立的、由 root 管理的目录。以下示例使用 v0.4.0，请换成实际版本号。

```bash
name=vcontrolhub-v0.4.0-linux-x64-glibc-node22
sha256sum -c "$name.tar.gz.sha256"
sudo install -d -m 755 /opt/vcontrolhub-releases
sudo tar --no-same-owner -xzf "$name.tar.gz" -C /opt/vcontrolhub-releases
cd "/opt/vcontrolhub-releases/$name"

# 首次安装
sudo DOMAIN=your.example.com APP_DIR=/opt/VControlHub ./install.sh --prebuilt

# 升级已有实例时，从新版本的解压目录执行这一条
sudo APP_DIR=/opt/VControlHub ./deploy/upgrade.sh --prebuilt
```

安装和升级会自动识别 `prebuilt-manifest.json`。`--prebuilt` 或 `SKIP_BUILD=1` 要求清单存在。也可用 `SOURCE_DIR` 指向解压目录。脚本会核对平台、架构、glibc 版本、Node.js 主版本及 ABI，并校验文件的 SHA-256。校验失败会中止部署。升级在停止服务前完成校验和数据库备份，切换后健康检查失败会恢复原程序、数据路径及服务状态。已执行的数据库迁移会保留。

预构建包包含 `.next`、`dist`、生产依赖、已生成的 Prisma Client 和迁移文件。新装与升级都会执行数据库预检、迁移和初始化数据写入。`SKIP_SEED=1` 仅跳过初始化数据，`SKIP_DB_SETUP=1` 跳过全部数据库步骤。浏览器使用构建时的 `NEXT_PUBLIC_*` 值（见清单的 `publicBuildEnv`）。需要定制时，可在匹配目标架构的 Linux glibc 构建机上设置这些变量并运行 `./deploy/package.sh --prebuilt`，它会在临时目录中从 Git `HEAD` 构建。

#### 源码包

源码安装和升级会在主机上运行 `next build`。可用内存低于构建堆预算（默认 4096 MiB）时脚本会发出警告，内存较小的主机可使用预构建包。生成源码包：

```bash
cd /opt/VControlHub
./deploy/package.sh
# 默认输出示例：/opt/VControlHub/dist/vcontrolhub-v0.4.0.tar.gz
# 自定义包名/根目录：APP_NAME="我的 控制台" APP_SLUG=my-console PACKAGE_ROOT_NAME=my-console-bundle ./deploy/package.sh
```

把压缩包传到新服务器后：

```bash
sudo install -d -m 755 /opt/vcontrolhub-source
sudo tar --no-same-owner -xzf my-console-v0.4.0.tar.gz -C /opt/vcontrolhub-source
cd /opt/vcontrolhub-source/my-console-bundle   # 默认包则是 vcontrolhub-v0.4.0
sudo APP_NAME="我的控制台" APP_SLUG=my-console SITE_NAME="我的控制台" \
  SERVICE_PREFIX=my-console DOMAIN=your.example.com APP_DIR=/opt/my-console ./install.sh
# 首次运行会创建 /opt/my-console/.env.local，自动生成密钥并继续安装完成。
# 如需自定义数据库/端口/外部服务，可编辑后重跑同一命令：
# sudoedit /opt/my-console/.env.local
# sudo APP_NAME="我的控制台" APP_SLUG=my-console SITE_NAME="我的控制台" SERVICE_PREFIX=my-console DOMAIN=your.example.com APP_DIR=/opt/my-console ./install.sh
```

默认的源码包只归档当前 Git `HEAD` 中已跟踪且未被 `.gitattributes export-ignore` 排除的文件。本机 `.env`、私钥、数据库/备份、`node_modules`、`.next`、上传/下载/日志/临时文件和未提交改动不会进入源码包。

### 方式 D：不上公网仓库，从旧服务器/本地目录同步部署

适合代码只保留在当前服务器或内网机器。先把源码传到新服务器，再用 `SOURCE_DIR` 同步到最终安装目录。

```bash
# 在旧服务器或本地机器执行；按实际新服务器地址替换 root@new-server。
# 排除项都以 / 开头，只匹配安装目录顶层的运行数据；不带 / 会连同 src/lib/storage、src/lib/downloads 等同名源码目录一起排除。
rsync -a --delete --chown=root:root --chmod=go-w \
  --exclude /.git --exclude /node_modules --exclude /.next --include=/.env.example --exclude='/.env*' \
  --exclude /storage --exclude /tmp --exclude /uploads --exclude /downloads --exclude /backups --exclude /logs \
  /opt/VControlHub/ root@new-server:/root/vcontrolhub-src/

# 在新服务器执行。
cd /root/vcontrolhub-src
sudo SOURCE_DIR=/root/vcontrolhub-src APP_DIR=/opt/VControlHub DOMAIN=your.example.com deploy/install.sh
# 如需自定义，编辑后重跑：
# sudoedit /opt/VControlHub/.env.local
# sudo SOURCE_DIR=/root/vcontrolhub-src APP_DIR=/opt/VControlHub DOMAIN=your.example.com deploy/install.sh
```

### 方式 E：已有源码目录时

```bash
cd /path/to/VControlHub
sudo DOMAIN=your.example.com APP_DIR=/opt/VControlHub deploy/install.sh
# 首次运行会创建 /opt/VControlHub/.env.local、自动生成密钥并继续安装完成。
# 只有需要自定义数据库/端口/外部服务时，才需要编辑后重跑：
# sudoedit /opt/VControlHub/.env.local
# sudo DOMAIN=your.example.com APP_DIR=/opt/VControlHub deploy/install.sh
```

常用变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `APP_NAME` | `VControlHub` | 应用/品牌名；可为中文 |
| `APP_SLUG` | 从 `APP_NAME` 自动生成，空时 `vcontrolhub` | 安全短标识，用于默认安装目录、运行目录和 cookie/session issuer |
| `SITE_NAME` | `$APP_NAME` | systemd 描述、部署展示名 |
| `SERVICE_PREFIX` | `$APP_SLUG` | systemd 服务名前缀，生成 `$SERVICE_PREFIX-next.service`、`$SERVICE_PREFIX-worker.service` 与 `$SERVICE_PREFIX-ssh-ws.service` |
| `APP_DIR` | `/opt/VControlHub`（`APP_SLUG` 不是 `vcontrolhub` 时为 `/opt/$APP_SLUG`） | 应用安装目录 |
| `APP_USER` | `$APP_SLUG` | systemd 运行用户 |
| `DOMAIN` | 空 | Caddy 绑定域名；为空时跳过 Caddy 配置 |
| `ENV_FILE` | `$APP_DIR/.env.local` | 运行环境变量文件 |
| `ENV_TEMPLATE` | `$APP_DIR/deploy/env.production.example` | 首次创建 `.env.local` 使用的模板 |
| `SOURCE_DIR` | 当前仓库根目录 | 无 `REPO_URL` 时从该目录 rsync 到 `APP_DIR` |
| `REPO_URL` | 空 | 指定后从 Git 仓库 clone/pull |
| `SKIP_PACKAGES` | `0` | 设为 `1` 使用已安装的系统依赖；构建仍检查 make、gcc、Python 3 |
| `SKIP_CADDY` | `0` | 设为 `1` 跳过 Caddy 配置 |
| `TAKE_OVER_CADDYFILE` | `0` | 已有的 `/etc/caddy/Caddyfile` 不是安装器写的（可能还托管着其他站点）时，安装器会停下；设为 `1` 才用模板替换它，原文件保留为同目录的 `Caddyfile.bak.<时间>` |
| `SKIP_DB_SETUP` | `0` | 设为 `1` 跳过发布迁移（`scripts/release-migrate.mjs`：迁移、封存存储的密钥和 seed） |
| `SKIP_RESTART` | `0` | 只安装/构建不重启服务 |
| `APP_VERSION` | `package.json` 中的版本 | `deploy/package.sh` 生成包的语义版本，可显式覆盖 |
| `PACKAGE_ROOT_NAME` | `$APP_SLUG-v$APP_VERSION` | `deploy/package.sh` 生成压缩包内顶层目录 |
| `ARCHIVE_NAME` | `$APP_SLUG-v$APP_VERSION.tar.gz` | `deploy/package.sh` 输出文件名 |

> `APP_SLUG` 可包含短横线（如 `my-console`），用于目录、service、cookie 等标识；安装脚本为 PostgreSQL 默认库名/用户名会单独转换为安全标识符（如 `my_console`）。如果你显式设置 `PG_DB_NAME` / `PG_DB_USER`，脚本会按你的值使用。

安装脚本会在全新 Debian/Ubuntu 主机上自动安装基础依赖：`ca-certificates`、`curl`、`gnupg`、`git`、`openssh-client`、`sshpass`、`rsync`、`iproute2`、`aria2`、`build-essential`、Python 3、OpenSSL 和 `sudo`，并在 Node.js 与锁定工具链不兼容 时通过 NodeSource 安装 Node.js；设置 `DOMAIN` 且未设置 `SKIP_CADDY=1` 时，系统缺少 Caddy 才会自动安装。脚本随后执行 `npm ci`、`npm run prisma:generate`、`node scripts/release-migrate.mjs`（除非 `SKIP_DB_SETUP=1`）、`npm run build`、`npm run build:runtime`（生成 `dist/server.js`、`dist/worker.js` 与 `dist/ssh-ws-proxy.js`），最后写入 systemd 并重启服务。已配置外部 `DATABASE_URL` 时，安装器保留该 URL 并跳过本地 PostgreSQL 账户创建，数据库迁移仍会运行。

安装脚本会在生成 systemd unit 时自动探测当前可用的 `node`、`npm`、`npx` 绝对路径，并把这些目录写入 systemd `PATH`。这可以兼容 Node 安装在 `/root/.local/bin`、`/usr/local/bin`、NodeSource `/usr/bin` 等不同位置的服务器，避免 systemd 启动时报 `/usr/bin/env: node: No such file or directory`。

首次部署时脚本会优先从 `deploy/env.production.example` 创建 `.env.local`，自动生成数据库密码、Session/SSH/云盘直连签名/加密密钥和管理员初始密码，并**继续完成**构建与启动（不会在创建 env 后中途退出）。生产使用前如需自定义外部数据库/端口，再编辑 `.env.local` 后重跑安装脚本。安装器会确保：

- `DATABASE_URL`
- `AUTH_SESSION_SECRET`
- `ADMIN_INITIAL_PASSWORD`
- `NEXT_PUBLIC_APP_PUBLIC_LABEL`
- `HOSTNAME` / `DOMAIN` 相关地址
- `STORAGE_ROOT`
- 如启用内置 SSH WebSocket：`SSH_WS_HOST`、`SSH_WS_PORT`、`SSH_WS_ALLOWED_ORIGINS`

> 不要把 `.env.local`、私钥、真实数据库连接串提交到仓库。


## 运维脚本入口

除 `deploy/install.sh` 外，仓库还提供以下可移植入口，便于在新机器或升级环境中复用。生产服务器推荐先执行 `make help` 查看统一维护入口；`Makefile` 会把常用的构建、runtime bundle、重启、健康检查和 smoke 串成固定命令，避免漏掉 systemd 实际运行的 `dist/server.js`、`dist/worker.js` 与 `dist/ssh-ws-proxy.js`。

| 入口 | 用途 | 示例 |
| --- | --- | --- |
| `Makefile` | 本地/生产统一维护入口 | `make verify && sudo make restart && make smoke DOMAIN=your.example.com SERVICE_PREFIX=vcontrolhub` |
| `deploy/fakeroot-install-check.sh` | installer fakeroot/dry-run 回归；通过 Vitest 的 DESTDIR 隔离 fixture 覆盖域名/Caddy、无域名/Apache、`SKIP_PACKAGES=1`、`DESTDIR` 和凭据同步等 fresh-install 分支，不会改动宿主 systemd/反代服务 | `make installer-fakeroot` |
| `deploy/uninstall.sh` | 彻底删除应用和全部本机应用数据，不提供保留模式；共享软件包和无关 Docker 资源不删除 | `sudo deploy/uninstall.sh --dry-run` |
| `deploy/preflight.sh` | 部署前置检查；验证基础命令、环境变量占位符、密钥值编码（CRLF 行尾/首尾空白）、Node 版本、端口占用、磁盘空间和运行目录，且不输出密钥值 | `APP_DIR=/opt/my-console ENV_FILE=/opt/my-console/.env.local deploy/preflight.sh` |
| `deploy/upgrade.sh` | 升级部署；在独立目录准备并核验候选版本，通过迁移预检后备份、切换目录并验证服务 | `sudo APP_NAME=my-console APP_SLUG=my-console APP_DIR=/opt/my-console DOMAIN=your.example.com deploy/upgrade.sh` |
| `deploy/check.sh` | 检查环境变量、运行目录、systemd 服务和本地 `/login` | `APP_DIR=/opt/VControlHub CHECK_PUBLIC_URL=https://your.example.com deploy/check.sh` |
| `scripts/backup.mjs` | 备份平台：不带参数只备份数据库，`--files` 备份文件，`--full` 两者都备份；写入 `BACKUP_DIR` | `sudo APP_DIR=/opt/VControlHub BACKUP_DIR=/var/backups/vcontrolhub node scripts/backup.mjs --full` |
| `scripts/restore.mjs` | 在平台停止后恢复备份：`database`、`files` 或 `full`；需要 `CONFIRM_RESTORE=1` 防误操作 | `CONFIRM_RESTORE=1 APP_DIR=/opt/VControlHub node scripts/restore.mjs database /var/backups/vcontrolhub/xxx.sql.gz` |

备份和恢复在 Linux 和 Windows 上是同一个程序，也可以用 `npm run backup` / `npm run restore` 启动。旧名字 `deploy/backup.sh` 和 `scripts/backup-db.sh` 只为已有的 cron 保留到 2027-06-30。

## 升级部署

```bash
cd /path/to/VControlHub
sudo APP_NAME=my-console APP_SLUG=my-console APP_DIR=/opt/my-console DOMAIN=your.example.com deploy/upgrade.sh
```

Git 安装在菜单和 `deploy/upgrade.sh` 中使用同一套版本选择。下载地址中的 `main` 用于获取菜单脚本，安装的应用版本由本次 `UPGRADE_REF` 决定。旧的菜单调用仍可传 `BRANCH`，两者都设置时优先采用 `UPGRADE_REF`。

| 选择 | 行为 |
| --- | --- |
| `latest-release`（默认） | 按版本号选远端最高的 `vX.Y.Z` 正式标签，跳过预发布和带构建后缀的标签。没有正式标签时停止并提示指定分支。已安装版本更高或当前历史已包含正式标签时结束。同版本的早期构建会快进到正式标签。 |
| `v0.4.0` 等固定标签 | 选择该标签指向的提交。升级只允许快进，回退请按下文的恢复流程操作。 |
| `main` 或其他分支 | 使用该分支的最新提交，可能包含尚未发布的改动。每次调用时都要指定。 |

更新菜单从选定提交读取升级脚本和配套文件，随后构建同一提交。旧版安装器仅支持直接拉取当前分支时，重装会提示改选“Update”。`SKIP_PULL=1` 可在本地重建当前检出内容。压缩包安装可用 `SOURCE_DIR` 指向解包目录。

升级脚本在安装目录的同一文件系统准备完整发布。安装依赖、生成 Prisma Client、构建页面和后台进程、核验产物期间，旧服务继续运行。

脚本读取目标数据库的 Prisma 迁移记录，只自动执行可识别的增量 DDL。待执行迁移包含删表、删列、清空或改写数据、动态 SQL，或迁移记录无法核实时，升级在停服前退出；评审过的迁移旁有 `reviewed.sha256`（`npm run prisma:approve -- <迁移名>` 写入其 SQL 的摘要），同样自动执行，SQL 改动后需重新评审。

### 从 0.3.0 升级到 0.4.0

1. 先做完整备份，另行保管当时的 `ENCRYPTION_KEY`。大表建索引会阻塞写入，请为维护窗口和磁盘空间留余量。
2. Linux 使用上面的升级脚本。Windows 在目标版本目录以管理员身份运行 `.\deploy\windows\install.ps1`。Compose 在目标版本目录运行 `docker compose up -d --build app`，保留 `RUN_MIGRATIONS_ON_START=true`。手动管理数据库时，在已安装依赖、生成 Prisma Client 并加载目标环境的新版本目录执行 `node scripts/release-migrate.mjs --pre-migrate-backup --seed`。
3. 登录后在设置中核对版本和构建提交（如有），检查 Worker 心跳、令牌审批模式、任务中心和备份演练报告。换回旧程序会保留已执行的迁移。需要回退数据库时，停服并用升级前的版本恢复配套快照。

若已安装 0.4.0 的早期开发构建，旧脚本可能看到相同的版本号就结束。正式标签发布后，可在安装目录运行 `sudo UPGRADE_REF=v0.4.0 bash deploy/upgrade.sh`，也可通过最新的生命周期菜单更新。

本次从 0.3.0 起共有十项增量迁移。已在开发构建上执行的迁移会由 Prisma 跳过。

| 迁移目录 | 升级影响 |
| --- | --- |
| `20261226010000_renewable_chat_generations` | 为 `ai_messages` 增加可空的生成租约到期时间 `generationExpiresAt`。 |
| `20261226053000_traffic_snapshot_retention` | 为 `traffic_snapshots.sampledAt` 建索引，加快过期采样清理。 |
| `20261226062000_unread_notice_settlement` | 为 `notifications` 中待处理和已解决的未读通知建部分索引。 |
| `20261226222400_server_activity_incidents` | 为 `alert_incidents` 建立按服务器、时间和 ID 查询的索引。 |
| `20261228025700_api_token_command_approval` | 新增 `ApiTokenApprovalMode` 和 `api_tokens.approvalMode`。已有令牌默认采用高风险审批 `high_risk`。 |
| `20261231131000_share_transfer_bytes` | 新增 `share_access_logs.bytesSent`。历史记录的传输字节数为空。 |
| `20261231131500_scheduled_backup_drills` | 新增 `backup_schedules.drillAfterBackup`，已有计划默认关闭备份后演练。 |
| `20261231133200_daily_resource_summary` | 为 `server_uptime_snapshots` 增加 CPU 日均值与峰值、内存和磁盘峰值。采样进程启动后，首轮成功采样会用保留的原始样本补齐过去七天缺失的资源统计。原始样本已清理或少于当天检查次数的日期保留原记录。 |
| `20261231140000_deployment_dispatch_fingerprint` | 新增可空的 `deployment_runs.dispatchFingerprint`，用于在重试时核对原始部署参数。 |
| `20261231140100_metric_observation_time` | 新增可空的 `metric_snapshots.observedAt`，区分指标的实际观测时间和入库时间。 |

### 统一发布迁移（`scripts/release-migrate.mjs`）

Docker 入口脚本、`deploy/install.sh`、`deploy/upgrade.sh`、Windows 的 `deploy/windows/publish-release.ps1`、便携部署包的 `deploy.sh` 和恢复脚本 `scripts/restore.mjs` 都通过 `node scripts/release-migrate.mjs` 处理数据库，容器、Linux 与 Windows 部署升级后的数据状态一致。命令依次执行：

1. 获取 PostgreSQL 会话级咨询锁 `pg_try_advisory_lock(45056, 0)`，最多等待 `VCH_MIGRATION_LOCK_TIMEOUT_MS` 毫秒（默认 30000，可设置为 1 至 3600000）。超时即失败退出，不会无限期排队；
2. 在锁内重新运行迁移预检 `deploy/check-upgrade-migrations.mjs`；
3. 指定 `--pre-migrate-backup` 时，若已有数据的数据库存在待应用迁移，先写入迁移前快照（见下文）；
4. 执行 `prisma migrate deploy`，其中也包括数据迁移（例如一次性从收件箱补录预算告警投递回执）；
5. 封存存储的密钥（`scripts/seal-stored-secrets.ts`，构建产物 `dist/seal-stored-secrets.js`，见下文）；
6. 指定 `--seed` 时同步管理员、角色和权限。

每一步都可重复执行，失败后重新运行即可继续。任一步失败时命令返回非零状态，入口脚本和安装器随即停止，不会启动半迁移的版本。

#### 封存存储的密钥（第 5 步）

加密只能用 `ENCRYPTION_KEY` 完成，SQL 迁移做不到，所以这一步由 Node 执行，用的是平台自己的加密代码。它只处理旧版本可能以其他形式留下的值：

| 表.列 | 处理 |
| --- | --- |
| `servers.password`、`servers.rdpPassword`、`SshKey.privateKey`、`SshKey.passphrase`、`User.twoFactorSecret`、`ai_providers.apiKey`、`cloud_billing_accounts.credentialsEnc`、`itsm_connections.credentialsEnc` | 明文 → 用 `ENCRYPTION_KEY` 加密保存；2026-07-24 之前的三段式密文（固定盐）→ 解开后改写为带随机盐的四段式信封；已是四段式信封的值不改 |
| `settings.value`（密钥类设置，如 `smtp.pass`、`telegram.botToken`、`wechat.key`、`qq.appSecret`、`offsite.secretAccessKey`、`security.turnstileSecretKey`） | 同上；旧版本把“未设置”加密保存成的空值改为空字符串（未设置） |
| `itsm_connections.config` | 仍以明文放在连接配置里的 Webhook 地址和私密请求头移入该连接的加密凭证；凭证里已有的地址和同名请求头优先 |

每行按读到的原值做比较后再写（compare-and-swap），分批进行；读取后被服务改过的行保持原样并重新读取。第二次运行不改动任何行，也不需要密钥。日志只记录每列改了多少行（例如 `servers.password: 2 sealed from plain text`），从不记录值。

有值需要处理时，写入任何值之前，这一步先确认上表各列里每个已加密的值都能用当前 `ENCRYPTION_KEY` 解开（四段式和三段式都检查）。只要有一个解不开，它就以非零状态退出、一行都不改，并逐条列出表、列和行 id（不含值），例如 `SshKey.privateKey id=…: three-segment ciphertext (written before 2026-07-24) under another key, or damaged`。原因：用错的密钥加密明文，或把本版本不再读取的三段式密文留在原处，都会让这些凭据从此无法读取。原生升级随之失败，`deploy/upgrade.sh` 像迁移失败时一样换回旧版本程序；容器不会启动。处理办法：把 `ENCRYPTION_KEY` 改回当初加密这些值的密钥；或在仍在运行的旧版本里重新填写（或删除）列出的凭据（服务器密码、SSH 密钥、两步验证、AI Key 等），然后重新升级。需要封存而没有设置 `ENCRYPTION_KEY` 时这一步同样停止，不会临时生成密钥。

此后平台只读取加密信封：明文或旧格式的值会被拒绝并给出明确错误（例如“无法读取该服务器保存的登录密码”），不会原样当作密码使用。跳过发布迁移（`SKIP_DB_SETUP=1`）的部署需要自行运行一次 `node scripts/release-migrate.mjs`。

| 参数 | 作用 |
| --- | --- |
| `--seed` | 迁移后运行 seed：构建产物 `dist/seed.js`，源码树中为 `prisma/seed.ts` |
| `--pre-migrate-backup` | 已有数据且存在待应用迁移时，迁移前先写入快照 |
| `--backup-dir <目录>` | 快照写入的目录；默认 `BACKUP_DIR`，未设置时为发布目录下的 `backups` |
| `--snapshot-record <文件>` | 把本次快照的路径写入该文件，供安装器回滚时提示 |
| `--skip-migrate` | 只在锁内运行 seed，需与 `--seed` 同时使用 |
| `--verify-restored-secrets` | 隔离恢复演练使用。即使没有待封存的数据，也要验证已封存凭据能否解密。与 `--skip-migrate` 互斥 |
| `--rotate-encryption-key` | 单独使用。在发布锁内检查并重新加密所有已存凭据，最后报告仍需旧密钥的值数 |
| `--allow-unreviewed` | 运维人员已人工审阅待执行 SQL 时，放行预检拒绝的未审阅迁移 |

预检拒绝的迁移不会自动执行，也没有环境变量可以绕过。审阅 SQL 并确认数据影响和备份后，在新版本目录用迁移账户执行一次 `node scripts/release-migrate.mjs --allow-unreviewed`，再重新运行升级。Docker 部署执行 `docker compose run --rm app node scripts/release-migrate.mjs --allow-unreviewed` 后重新启动。完整性错误不受该参数影响，包括已应用的迁移被修改、存在未完成的迁移，以及数据库包含本版本缺失的迁移。

#### 轮换安装密钥

怀疑 `ENCRYPTION_KEY` 泄露或按计划换钥时，先完成版本升级和一次完整备份。选用空闲时段，等 WebDAV 上传和长任务结束。数百到上千个密文通常需几分钟，取决于 CPU 和数量。两次重启会短暂中断连接。密码登录的服务器和 WebDAV 节点会重新积累健康记录，投递结果未知的 ITSM Webhook 需与接收方核对。

**单机 systemd** 在安装主机执行 `sudo /opt/VControlHub/deploy/rotate-encryption-key.sh`。自定义安装请换成实际路径，按需传入 `ENV_FILE`、`RUNTIME_ENV_FILE`、`SERVICE_PREFIX`。脚本在原文件旁保留权限为 600 的 `*.before-rotation.*` 副本，逐份原子更新安装和运行配置，重启服务让它们只用新密钥写入、同时能读两把密钥。它逐项验证后分批重加密，复查剩余为 0 才移除旧密钥并再次重启。中断后保留现场，重跑同一命令。若列出表、列和行号，先核对密钥或修复对应凭据。

**Windows 计划任务安装** 没有这个脚本，照下面 Compose 的三步做：改安装目录的 `.env.local`，把重建命令换成重新发布（`deploy/windows/install.ps1`），轮换命令换成在 `.vch-releases\current` 目录执行 `node --env-file=.env.local scripts/release-migrate.mjs --rotate-encryption-key`。

**Docker Compose** 在项目目录操作。共用数据库的所有实例须同步更换，先确认外部环境变量没有覆盖 `.env`。

1. 安全保存原 `.env`（权限 600）。把原密钥移到 `ENCRYPTION_KEY_PREVIOUS`，用密码管理器生成 32 个随机字节的十六进制字符串作为新 `ENCRYPTION_KEY`。
2. 执行 `docker compose up -d --no-deps --force-recreate app`，等所有实例都用上这对密钥，再执行 `docker compose exec -T app node scripts/release-migrate.mjs --rotate-encryption-key`。
3. 命令成功且报告 `0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS` 后，移除 `ENCRYPTION_KEY_PREVIOUS`，重复上面的重建命令。失败或中断时保留同一对密钥，修复后重跑轮换命令。

轮换期间数据库备份和完整备份会被拒绝，完成后补做备份。将每一代密钥与对应备份和完整配置导出的日期一起安全留存。旧数据仍需当时的密钥，单独的 SQL 转储没有密钥校验。恢复前先核对版本和密钥，恢复后可再轮换。会话与旧版恢复码使用的 `AUTH_SESSION_SECRET` 单独保管。

### Docker 入多副本启动的迁移互斥（D-02）

`docker-entrypoint.sh` 在启动服务前运行 `scripts/release-migrate.mjs`。`RUN_MIGRATIONS_ON_START=true` 时传入 `--pre-migrate-backup`，`SEED_ON_START=true` 时传入 `--seed`，只开启 seed 时使用 `--skip-migrate --seed`。并发拉起的多个副本中，抢到迁移锁的先执行，其余副本等待锁后执行（迁移为空操作、seed 幂等跳过）。等待超过 `VCH_MIGRATION_LOCK_TIMEOUT_MS` 的副本非零退出，由重启策略再次拉起。要点：

- 锁键 45056 刻意选在应用自身命名空间 45057–45099（`src/lib/concurrency/advisory-lock.ts`）之外，不会与应用内锁冲突。旧版入口脚本使用同一锁键，滚动升级时新旧副本仍然互斥；
- 会话锁随连接结束自动释放，容器崩溃不会遗留死锁；
- 锁获取、预检、迁移或 seed 任一失败都会让入口脚本非零退出，不允许半迁移状态对外服务；
- 迁移耗时较长时可调大 `VCH_MIGRATION_LOCK_TIMEOUT_MS`，并把它加入 `docker-compose.yml` 中 `app` 服务的 `environment`，否则变量不会进入容器；
- 多副本部署：只给一个副本（或一次性 migrate Job）保留 `RUN_MIGRATIONS_ON_START=true` / `SEED_ON_START=true`，其余副本设为 `false`；两者都为 `false` 时整个块被跳过，不取锁、不迁移、不 seed。

#### 迁移前数据库快照（`SKIP_PRE_MIGRATE_BACKUP` / `PRE_MIGRATE_BACKUP_KEEP`）

迁移会就地改写表结构，回滚只能换回旧版本程序，无法撤销已执行的迁移。因此在 `RUN_MIGRATIONS_ON_START=true` 且存在待应用的迁移、数据库中已有数据时，容器启动时的发布迁移会在迁移锁内先把当前数据库导出到备份目录（`BACKUP_DIR`，默认 `/app/backups`），文件名为 `pre-migrate-<UTC 时间戳>.sql.gz`，可用 `scripts/restore.mjs database` 恢复。快照写入失败时不会应用任何迁移，容器也不会启动。

两个开关与 `RUN_MIGRATIONS_ON_START` 一样，写在宿主机环境或 `.env` 中，由 `docker-compose.yml` 传入容器：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SKIP_PRE_MIGRATE_BACKUP` | `false` | 设为 `true` 时跳过迁移前快照、直接迁移。仅在已有可用备份时使用，例如刚做过数据库卷快照，或数据库服务端版本高于镜像内置的 `pg_dump` 而导致导出失败。用完请改回 `false`。 |
| `PRE_MIGRATE_BACKUP_KEEP` | `5` | 保留最新的若干份 `pre-migrate-*.sql.gz`，更早的在新快照写入成功后删除。非数字按 `5` 处理，最小为 `1`。 |

原生部署的 `deploy/install.sh`（在已有数据的主机上重装）、`deploy/upgrade.sh` 和 Windows 发布脚本都以 `--pre-migrate-backup` 调用发布迁移，采用相同的两个变量：存在待应用的迁移时先写入快照，失败则中止；成功后只保留最新的 `PRE_MIGRATE_BACKUP_KEEP` 份。较早版本的 `deploy/upgrade.sh` 写入的 `pre-upgrade-*.sql.gz` 按文件名中的时间戳与 `pre-migrate-*.sql.gz` 一起计数清理；定时备份按自己的保留策略处理。Linux 安装器以独立的构建账户运行发布迁移，快照先写入备份目录旁的私有目录，完成后由安装器移入备份目录并设为与该目录相同的属主、权限 600。在已运行的安装上重装时，`deploy/install.sh` 先在私有目录里构建新程序（预构建包自带），然后才停服务、迁移，迁移成功后才替换程序；替换之前任何一步失败，都会重新启动刚才停掉的服务。

脚本记录 systemd 状态，再停服务、迁移数据库（存在待应用的迁移时先写入 `pre-migrate-*.sql.gz` 快照）并切换整个发布目录。运行数据和环境文件随目录切换保留原路径。启动、就绪探测或部署检查失败时，脚本恢复旧代码、客户文件以及先前运行的服务，数据库保留已执行的迁移，最新的迁移前快照即为迁移前的数据库。成功后旧代码保存在 `$APP_DIR/dist.releases/`，保留最近 3 份，更早的自动删除：每份是一套约 1.5 GB 的完整程序。`UPGRADE_RELEASES_KEEP` 设为其他份数，最少 1 份。

升级沿用已安装的反向代理配置，systemd 单元则按新版本的模板重写：停服务之前在工作目录里渲染，并用 `systemd-analyze verify` 检查，有单元被拒绝时升级在停服务前中止；切换目录之后、启动服务之前才写入。取值与安装器一样来自环境文件，环境文件里没有的（`User=`、Node.js 路径、`PATH`、端口、站点名称）沿用已安装单元的；两者不一致时单元保持原样，升级结束时说明原因。已安装单元可写入的路径只要在本机存在，就继续留在 `ReadWritePaths` 中。`<单元>.d/` 里的 drop-in 不动，只删除旧版升级写入、内容完全一致的 `25-vcontrolhub-aria2-check.conf`。安装里没有的单元不补装，只有备份服务和定时器都缺时，按安装器的做法补上并启用定时器。被替换的单元文件在升级失败时随旧代码一起恢复，成功后保存在 `dist.releases/<名称>/systemd-units/`。已安装单元里两个版本的模板都没有的行不再保留，升级结束时逐行列出：自己的设置请写入 `systemctl edit <单元>` 生成的 drop-in，升级会保留它。安装时还没有 `UMask=0027` 的单元由此第一次得到它：服务此后新建的文件只有服务账户及其组可读（文件 0640、目录 0750）。平台自己读这些文件的只有这个账户和 root；本机上以别的账户读取本地存储节点目录的程序（例如以非 root 用户运行的容器、Samba）需要加入服务账户的组。

环境文件缺少较新版本需要的 `STORAGE_DIRECT_ACCESS_SECRET` 时，升级把同一个值写入环境文件和 `.env.runtime`，已有的值不替换。另一个部署持有部署锁，或安装目录里有 `.restore.lock` 或 `.restore-files.jsonl`（恢复正在进行或中途停止）时，升级不做任何改动，以退出码 75 结束。服务停止期间，`FILE_VERSION_DIR`（未设置时为 `/var/lib/<slug>/file-versions`）或其中的文件夹仍属于 root 时，升级把其中属于 root 的一切交给单元的 `User=` 账户，并输出一行说明：10 月中旬以前服务以 root 运行，留下的文件历史目录让服务账户无法写入。只处理这个目录，与 `STORAGE_ROOT`、`BACKUP_DIR` 或安装目录重叠时不动（2027-06-30 之后去掉）。根目录的 `deploy.sh` 只把所在目录交给 `SKIP_PULL=1 deploy/upgrade.sh`，2027-06-30 之后删除。

`SKIP_PRE_MIGRATE_BACKUP=true` 跳过迁移前快照（原变量 `SKIP_PRE_BACKUP=1` 暂时仍有同样效果）。`SKIP_POST_CHECK=1` 跳过扩展自检，启动和本机就绪检查仍会执行。`CHECK_PUBLIC_URL=https://your.example.com` 增加公网检查。`SKIP_BUILD=1` 需要提供独立、完整的预构建版本。旧版安装首次升级可使用最新的一键菜单，菜单会从目标提交读取升级驱动。

### 预检拒绝的密钥编码问题（A-06）

`deploy/preflight.sh` 检查 `.env*` 中 `SSH_WS_SECRET`、`AUTH_SESSION_SECRET`、`ENCRYPTION_KEY` 和可选的 `ENCRYPTION_KEY_PREVIOUS`。值中的回车符和首尾空白会改变密钥。预检只报告变量名。用 LF 行尾重存文件，删去值两端多余的空白后重跑预检。

### `TRUSTED_PROXY_HOPS` 与 `X-Forwarded-*` 契约（A-07）

- `TRUSTED_PROXY_HOPS=0`（Compose 默认，应用直接暴露）：自定义服务器把每个请求的对端地址写入内部头并删除客户端自带的同名头（`src/lib/http/peer-address.ts`），限流与审计按真实对端地址分桶，伪造头无效。不加反代时保持 0，切勿在加了反代后仍为 0。
- `TRUSTED_PROXY_HOPS=N>0`（例如随发行版 Caddy 反代的默认 1）：`getClientIp` 从 `X-Forwarded-For` 右侧数第 N 个条目取客户端 IP——由最近一台可信代理追加的条目。客户端无法靠在最左侧塞假条目轮换限流桶。
- 在 Compose `app` 前加显式反代时，把 `TRUSTED_PROXY_HOPS` 设为代理层数，并确认代理是追加（而非覆盖）`X-Forwarded-For`。

### Team 软删除与 `SetNull` 隔离语义（D-06）

两个不同机制保护租户数据，不要混淆：

- **软删除（`Team.deletedAt`）**：平台管理员“删除客户”。所有行保留且保持作用域不可达，成员在下次会话校验即失去访问；清空该字段即恢复。运维面（健康探测、状态汇总）通过 `team: { deletedAt: null }` 排除这些行（`liveCustomerRowsWhere`、`activeCustomerTeamWhere`，见 `src/lib/auth/team-scope.ts`）。
- **`onDelete: SetNull`（隔离）**：物理删除 `Team` 行时，从属行数据保留但 `teamId` 置空。这类行被隔离而非共享：非管理员的租户选择器把 `teamId: null` 当作空匹配（`strictCustomerScope` 的 `id IN ()`，或 `serverTeamWhere` 里的显式空判断），其他客户的成员永远看不到——仅平台管理员的“全部客户”视图仍可列出以备审计。运维存活探测仍覆盖这些行（`liveCustomerRowsWhere` 同时匹配 `teamId: null`——它们仍消耗运行时资源），这正是必须隔离而非删除的原因。

运维原则：UI 里删除客户走软删除（可逆、有审计）；物理删除 `Team` 行仅适用于一次性/CI 数据库，留下的隔离行只有管理员能查。

## 数据库初始化示例

如果目标机器使用本机 PostgreSQL，可以先创建最小权限数据库用户；也可以跳过本节，直接在 `.env.local` 里填写外部 PostgreSQL 的 `DATABASE_URL`。

```bash
sudo -u postgres psql <<'SQL'
CREATE USER vcontrolhub WITH PASSWORD 'REPLACE_WITH_DB_PASSWORD';
CREATE DATABASE vcontrolhub OWNER vcontrolhub;
SQL
```

随后把 `.env.local` 中的 `DATABASE_URL` 改成对应连接串。不要在聊天记录、README 或提交历史里写入真实密码。

## 安全校验

`deploy/install.sh` 会拒绝继续执行以下不安全配置：

- `DATABASE_URL`、`AUTH_SESSION_SECRET`、`ADMIN_INITIAL_PASSWORD` 仍为空或仍是占位值；
- `AUTH_SESSION_SECRET` 少于 32 个字符；
- `SSH_WS_ALLOWED_ORIGINS` 或公开标签仍是示例域名；
- 生产安装中启用了 `ENABLE_DEMO_FALLBACK=true`、`AUTH_DEMO_FALLBACK=true`、`SERVER_DEMO_FALLBACK=true`、`STORAGE_DEMO_FALLBACK=true`、`COMMAND_DEMO_FALLBACK=true` 或 `SEED_DEMO_DATA=true`。

`deploy/install.sh` 在正式构建前会自动调用 `deploy/preflight.sh`，提前检查基础命令、环境文件、占位符、Node/npm、PostgreSQL 客户端、端口占用、磁盘空间和运行目录。该脚本只输出变量名与检查结果，不打印数据库连接串、密码、token 或私钥值。

如果只是本地演示，请不要使用生产安装脚本直接带 demo fallback 或 demo seed 上线。

## 验证命令

`deploy/check.sh` 检查运行中的安装（环境变量、运行目录、systemd 服务和本地 `/login`），不构建也不运行测试：构建与测试属于构建机和 CI。部署后 smoke 支持按部署形态拆分，避免把本机 systemd、PostgreSQL 和公网反代假设混在一起：

```bash
# 完整默认检查：本机 systemd/端口 + 公网 HTTP
make smoke DOMAIN=your.example.com SERVICE_PREFIX=my-console

# 只检查本机 systemd/端口/localhost（适合外部数据库或反代暂未切换时）
make smoke-systemd SERVICE_PREFIX=my-console

# 只做公网黑盒 HTTP 检查（适合 Compose、自定义反代或非本机部署）
make smoke-http DOMAIN=your.example.com SERVICE_PREFIX=my-console
# 也可直接指定完整公网 URL
SMOKE_PUBLIC_URL=https://your.example.com make smoke-http SERVICE_PREFIX=my-console
```


## 运行时目录与可移植性规则

这些目录属于每台机器本地运行数据，不应随源码提交或 rsync 覆盖：

- `storage/`：本地云盘/文件管理数据
- `tmp/`：临时检查、转码、中转下载或导入缓存
- `uploads/`、`downloads/`：运行期上传/下载落地目录
- `backups/`、`logs/`：备份和日志

仓库只保留上述目录的 `.gitkeep` 占位文件；`.gitignore` 会忽略目录内真实文件。部署脚本同步源码时也会排除这些目录，避免把当前服务器的数据带到新服务器，或在升级时误删线上数据。新机器应通过 `.env.local` 中的 `STORAGE_ROOT`、`BACKUP_DIR` 配置自己的实际数据路径。

### 上传暂存目录与缩略图缓存

分片上传的分片、合并出的完整文件，以及 WebDAV 上传的请求体，在写入云盘之前先放在**上传暂存目录**；生成的缩略图放在**缩略图缓存目录**。两者默认位于数据目录下（文件历史目录的上一级）：

| 用途 | 默认位置 | 环境变量 |
| --- | --- | --- |
| 上传暂存 | `/var/lib/<slug>/upload-tmp` | `MEDIA_UPLOAD_TMP_DIR` |
| 缩略图缓存 | `/var/lib/<slug>/thumbnails` | `MEDIA_THUMB_CACHE_DIR` |

- 这两个目录不放在 `/tmp`：各 systemd 服务的 `/tmp` 互相隔离（`PrivateTmp=true`），Worker 的清理任务看不到 Web 服务写下的文件；而且在 `/tmp` 为内存盘（tmpfs）的系统上，暂存的每个字节都计入 Web 服务的内存上限（`MemoryMax`），同时上传几个大文件就会让整个站点卡住。
- 数据目录不可写时（开发环境、没有挂载数据卷的容器）回退到 `/tmp/vcontrolhub-media-uploads` 与系统临时目录下的 `vcontrolhub-thumbnails`。
- 暂存目录需要的空间：每个进行中的上传约为文件大小的 2 倍（分片 + 合并文件），另外保留 512 MB；空间不足时上传在开始前就被拒绝。暂存目录与本地云盘在同一文件系统时，合并出的文件直接移动到位，不再复制一遍。
- 自定义位置时，Web 与 Worker 两个服务必须都能读写该目录（`ProtectSystem=strict` 下需要写进各自单元的 `ReadWritePaths`），并且应位于磁盘而不是内存盘上。
- 无人认领的暂存数据由维护任务清理：过期的上传会话、会话记录已不存在或已结束的暂存目录、超过 24 小时未写入的 WebDAV 上传临时文件。结果待人工确认的上传会保留其数据，直到管理员处理。

## 数据库备份

手动备份数据库：

```bash
APP_DIR=/opt/VControlHub BACKUP_DIR=/var/backups/vcontrolhub node /opt/VControlHub/scripts/backup.mjs
```

Cron 示例：

```cron
0 3 * * * APP_DIR=/opt/VControlHub BACKUP_DIR=/var/backups/vcontrolhub node /opt/VControlHub/scripts/backup.mjs >> /var/log/vcontrolhub-backup.log 2>&1
```

`deploy/install.sh` 已会渲染并启用 `<APP_SLUG>-backup.service/.timer`（每日 03:30 运行 `scripts/backup.mjs --full`，产物写入环境文件里的 `BACKUP_DIR`，随后由 `dist/upload-recovery-backup.js` 按设置做异地上传）；只有不用安装器的部署才需要上面的 cron。查看：`systemctl list-timers '<APP_SLUG>-backup*'`。

## 服务结构

- `${SERVICE_PREFIX:-vcontrolhub}-next.service`：Next.js 应用，默认监听 `127.0.0.1:3000`
- `${SERVICE_PREFIX:-vcontrolhub}-worker.service`：独立后台任务进程，通过数据库心跳向 Web 端报告健康状态
- `${SERVICE_PREFIX:-vcontrolhub}-ssh-ws.service`：SSH WebSocket 辅助服务，默认监听 `127.0.0.1:3001`
- `${SERVICE_PREFIX:-vcontrolhub}-aria2.service`：磁力/BT 中继下载守护进程（`deploy/aria2-daemon.sh` 拉起 `aria2c`，只监听 `127.0.0.1:6800`）。该 unit 用 `IPAddressDeny` 禁止访问私有网段、CGNAT、链路本地与云元数据地址，只放行回环供应用 RPC 调用；安装器会写入 `ARIA2_MANAGED_EXTERNALLY=1`，应用因此不再自行拉起无限制的 aria2。没有 systemd 或未安装 `aria2c` 的主机保持旧的自拉起行为。该守护进程的 BitTorrent 监听（peer 与 DHT）固定在 `6881–6889/tcp+udp`，可在防火墙中按需放行或封锁；LAN 对等发现（LPD）已关闭。Docker Compose 拓扑不带 `aria2c`，磁力/BT 中继在该拓扑下不可用（http/https 下载不受影响，由目标 VPS 自行下载）。
- `caddy`：公网 HTTPS 反向代理
- PostgreSQL 14 及以上：通过 `DATABASE_URL` 连接，可以是本机或外部数据库（公开看板的历史图表用到 PostgreSQL 14 的 `date_bin`；Debian 11 自带的 13、Ubuntu 20.04 自带的 12 都不够，需要改装官方源的新版本）

## 回滚建议

`deploy/upgrade.sh` 失败时会换回旧代码和先前运行的服务。成功后换下的程序保存在 `$APP_DIR/dist.releases/`（最近 3 份）。若本次升级生成了迁移前快照，请按升级日志核对对应的 `pre-migrate-*.sql.gz` 文件（见上文“统一发布迁移”）。

### 备份演练与离线恢复

在 Worker 上按[演练库配置](../docs/windows-development.md#在线演练)设置 `BACKUP_DRILL_DATABASE_URL`，即可在线演练数据库或完整备份。报告中“隔离数据库导入”通过才表示实际导入过。普通完整备份可只带密钥校验值，单独的 SQL 转储没有密钥校验。`BACKUP_INCLUDE_ENV=true` 或 `--restore-snapshot` 生成的归档可能含原始密钥和配置，须按密钥保管。

1. 在备份页选择“恢复 → 校验并生成步骤”，保存命令。核对目标数据库和应用 schema（默认 `public`），准备支持 `\restrict` 的 `psql`（14.19+、15.14+、16.10+、17.6+ 或 18+）。
2. 停止所有实例上的 Web、Worker、SSH WebSocket、备份定时器和正在执行的备份，断开其他数据库客户端，保持 PostgreSQL 运行。按页面命令生成恢复前安全快照，确认成功后再调整密钥或导入。systemd 的停止和启动命令需在同一终端运行，以便恢复原定时器状态。
3. 原生安装从带密钥的完整包恢复全部内容时，只合并 `ENCRYPTION_KEY`，保留目标连接和其他设置。仅恢复数据库、归档只带校验值或使用自定义配置文件时，先将安装和运行环境中的密钥与备份配对。Compose 请在宿主机 `.env` 和覆盖它的环境变量中核对密钥。
4. 恢复命令需要 `CONFIRM_RESTORE=1`。非 systemd 部署手动确认所有实例已停止后，另设 `VCONTROLHUB_SERVICE_UNITS=none`。遇到 `PARTIAL RESTORE` 或 `DATABASE RESTORED, NOT UPGRADED` 时保持停服，按[用户指南第 13.4 节](../docs/project-overview-and-user-guide.zh-CN.md#134-实际恢复)处理。确认文件和迁移都已完成再启动服务，Compose 恢复数据库后执行 `docker compose up -d --force-recreate app`。

### Optional: AList WebDAV rclone mount

If the target host also runs AList and needs the cloud-drive mount for Emby/media access, install the optional rclone unit after creating a valid `alist:` remote in rclone:

```bash
sudo install -m 0644 deploy/systemd/rclone-alist.service.example /etc/systemd/system/rclone-alist.service
sudo systemctl daemon-reload
sudo systemctl enable --now rclone-alist.service
systemctl is-active rclone-alist.service
mount | grep ' /media/alist '
```

The unit intentionally runs `rclone mount` in the foreground (`Type=simple`, no `--daemon`) so systemd can track the real mount process. If migrating from an old daemonized unit, stop it first and clear any stale mount with `fusermount -uz /media/alist`.

### 维护目录和旧版 Windows 任务

Linux 安装和升级请从管理员控制的源码和安装目录运行。服务账户只需写入数据目录。若旧安装的程序或配置仍由服务账户持有，请停服、保存并核对环境文件和数据，用可信发布包恢复程序及维护脚本，并将程序、配置和父目录交由 root 管理。构建在单独的低权限账户下执行。

Windows 的 SYSTEM 任务从受保护的 `.vch-releases/current` 启动，读取安装根目录的 `.env.local`。发布器在停服期间切换完整程序和配置，保留原地的数据目录，并在首次发布时将检出目录的旧数据路径联接到运行目录。请使用 SYSTEM 或 Administrators 所有、普通账户只读的安装目录、源码及 Node.js 工具链。首次从直接引用检出目录的旧任务升级时，用 `-PreviousRelease` 指定原版本的完整受保护副本，包括原来的运行脚本、辅助脚本、依赖、静态资源、构建产物和环境配置。该副本的数据路径须指向原安装的持久目录。后续升级失败时，发布器恢复上个版本的全部程序文件和任务定义。成功时换下的程序以随机名保存在 `.vch-releases` 下，只保留最近 3 份。修改数据库或监听端口后，请用更新的 `.env.local` 重新发布，安装器会在迁移前报告与当前进程冲突的键名。

### 预算告警投递回执

预算告警的投递回执保存在独立表 `cost_budget_alert_deliveries`。数据库迁移建表，并一次性从仍在收件箱中的旧告警补录回执（迁移 `20261213020000_backfill_cost_budget_alert_deliveries`），Docker、Linux 和 Windows 部署相同。数据库区分迁移角色和运行角色时，迁移以迁移角色执行；请给运行角色授予该表的 SELECT、INSERT 权限。
