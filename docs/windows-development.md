# Windows 开发与运行指南

VControlHub 的生产部署目标历来是 Debian/Ubuntu（systemd + Caddy + apt 安装链），但代码层面从 2026-09 起已支持在 Windows 上开发、构建和运行。本文说明在 Windows 上的环境搭建、可用的功能范围，以及与 Linux 部署的差异。

## 环境要求

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | 22 LTS | `build:runtime` 以 `--target=node22` 打包；锁定的工具链 要求 Node 22.22.2+（22.x）、24.15+（24.x）或 26+ |
| PostgreSQL | 14+ | Windows 安装包、便携版（zip）或远程实例均可。备份和恢复还需要本机客户端工具，版本要求见下文 |
| Git | 任意近期版本 | 可选，仅克隆代码需要 |
| aria2 | 可选 | 仅影响“中转下载（aria2 磁力/直链）”功能，见下文 |
| Docker Desktop | 可选 | 仅影响 hub-host Docker 管理功能，见下文 |

## 快速开始（开发模式）

```powershell
git clone https://github.com/whrkhldsb-star/VControlHub.git
cd VControlHub
npm ci
copy .env.example .env
# 编辑 .env：填写 DATABASE_URL、AUTH_SESSION_SECRET、ENCRYPTION_KEY、ADMIN_INITIAL_PASSWORD
npm run prisma:generate
npm run prisma:deploy
npm run db:seed
npm run dev
```

说明：

- 从 2026-09 起，需要数据库的 `tsx` 脚本（`db:seed`、`admin:consistency-check` 等）会自动加载项目根目录的 `.env`（`--env-file-if-exists=.env`）。此前需要手动导出环境变量，这是跨平台修复，Linux 同样受益。
- `prisma generate` 通过 `prisma.config.ts` 读取 `.env`，因此 `.env` 必须先于它创建（`DATABASE_URL` 占位值即可，generate 不连接数据库）。
- Windows 上生成密钥示例（无 openssl 时）：

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"   # AUTH_SESSION_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"      # ENCRYPTION_KEY / SSH_WS_SECRET
```

## 生产构建与运行（Windows）

Linux 生产环境的入口是 `deploy/install.sh`、`deploy/upgrade.sh` / systemd。Windows 使用 PowerShell 安装入口；先安装 Node.js 22.22.2+（22.x）、24.15+（24.x）或 26+ 和 PostgreSQL 14+，准备 `.env.local`，再在管理员 PowerShell 中执行：

```powershell
./deploy/windows/install.ps1
```

首次运行会生成 `.env.local` 并停止，以便填写数据库 URL 和密钥；生成的本地数据目录使用项目内的 `storage/`、`downloads/`、`backups/`。再次运行会自动生成云盘直连签名密钥，随后执行 npm 依赖安装、Prisma 生成及迁移、数据库种子、Next.js 与运行时构建，并注册 Web、Worker、SSH WebSocket 三个开机任务。`-SkipTasks` 只执行构建和数据库步骤，`-SkipSeed` 跳过种子。日志在 `logs/windows-*.log`。公开访问需要另配 Caddy 或 IIS HTTPS 反向代理；将 `/ssh` 转发到 `127.0.0.1:3001`，其余请求转发到 `127.0.0.1:3000`。

手动运行时，三个进程必须读取同一份 `.env.local`，Worker 尤其不会自行加载 Next.js 的环境文件：

```powershell
$env:NODE_ENV="production"
npm run build            # Next.js 生产构建（含 route catalog 预生成）
npm run build:runtime    # esbuild 打包 dist/server.js / dist/worker.js / dist/ssh-ws-proxy.js
node --env-file=.env.local dist/server.js         # Web / API / WebSocket
node --env-file=.env.local dist/worker.js         # 后台 Worker（另开一个终端）
node --env-file=.env.local dist/ssh-ws-proxy.js   # SSH WebSocket 代理（另开一个终端）
```

公开暴露请置于反向代理之后并配置 HTTPS。Windows 原生部署需要手动提供 guacd（例如 WSL2 中运行）才能启用浏览器 RDP；这与管理远端 Windows 节点的 SFTP/Agent 无关。

### Windows 被管服务器的云盘流量

Windows Server 2019/2022/2025 或受支持的 Windows 10/11 可启用 Microsoft OpenSSH Server。添加 Windows VPS 时，RDP 和 SFTP 使用独立凭据；SFTP 根目录以 `/C:/VControlHub/Files` 这类 OpenSSH 路径填写，目录必须事先存在。首次连接需要核对 SSH 主机指纹。Windows SFTP 用户若要让管理端自动安装直连文件网关，还必须拥有管理员权限。

云盘目录浏览始终由管理端访问 SFTP；“网站中转”预览/下载的文件字节经过管理端；“目标直连”由管理端签发短时链接，浏览器向 Windows 文件网关获取字节。默认 `AUTO` 模式会在签发前检查网关健康，不保证文件请求失败后自动重试。Windows 托管网关目前监听 HTTP 31888；公网使用建议在 Windows 上用 Caddy 等反向代理提供 HTTPS，并在存储节点设置 HTTPS 公网地址。关闭网关会恢复中转。

## 平台差异与功能边界

### 已做跨平台处理的路径与端点

| 位置 | Linux 默认 | Windows 默认 |
| --- | --- | --- |
| aria2 中转下载暂存目录 | `/tmp/app-relay-<taskId>` | `%TEMP%\app-relay-<taskId>` |
| 文件版本快照目录 | `/var/lib/vcontrolhub/file-versions` | `%PROGRAMDATA%\VControlHub\file-versions` |
| hub-host Docker 端点 | `/var/run/docker.sock` | `\\.\pipe\docker_engine`（Docker Desktop 命名管） |

均可用环境变量覆盖（既有 `FILE_VERSION_DIR`、`DOCKER_HOST` 等），且 `DOCKER_HOST` 支持 `unix://`、`npipe://`、`tcp://` 三种形式，优先级最高。

### 功能在 Windows 上的边界

| 功能 | Windows 状态 | 说明 |
| --- | --- | --- |
| 纳管 Linux VPS（SSH 命令、SFTP、文件代理、同步、备份、OS 方言探测） | ✅ 完整可用 | 这些操作通过 SSH 在远端 VPS 上执行，远端仍是 Linux 语义，不受本机平台影响 |
| 本地存储节点（LOCAL） | ✅ 可用 | 路径使用本机文件系统 |
| 本机监控（CPU/内存/进程/TCP 连接/网卡流量） | ✅ 可用 | CPU 用 `os.cpus()` 差分；进程列表与 TCP 连接走 PowerShell / `netstat`；网卡计数走 `Get-NetAdapterStatistics`（带 2 秒缓存） |
| 流量页面（本机 + 远端 VPS） | ✅ 可用 | 本机走上述采样器，远端仍通过 SSH 读取 `/proc/net/dev` |
| 压缩包在线列表与解压（tar/tgz/zip） | ✅ 可用 | 在进程内读取（`src/lib/storage/zip-reader.ts`、`tar-reader.ts`），不调用 tar 或 unzip；7z／rar 的列表仍需要本机安装对应命令 |
| `.gz` 单文件解压 | ✅ 可用 | 使用 Node 内置 zlib，不依赖 gunzip 二进制 |
| 磁力/直链中转下载（aria2） | ⚠️ 需安装 aria2 | 需自行安装 [aria2](https://github.com/aria2/aria2/releases) 并保证 `aria2c.exe` 在 `PATH`；未安装时接口返回缺二进制的友好错误 |
| hub-host Docker 管理 | ⚠️ 需 Docker Desktop | 走命名管或 `DOCKER_HOST`；quick-service 应用模板按 Linux 容器编写（挂载 `/var/run/docker.sock` 等），在 Windows 上仅对远端 VPS 目标有意义 |
| 目录打包下载（tar.gz） | ✅ 可用 | Windows 使用系统自带 bsdtar；`--exclude` 按 glob 匹配（Linux 为字面量匹配），名称含 `*?[` 的排除项可能不精确；排除清单过大（>30K 命令行字符）会明确报错 |
| RDP 远程桌面网关 | ❌ 默认关闭 | 依赖 guacd（guacamole-server，无 Windows 原生版本）。`RDP_ENABLED` 默认非 `true`，不开即无影响；guacd 连接固定 `127.0.0.1`、端口可用 `GUACD_PORT` 覆盖，确需使用可在 WSL2 内运行 guacd 并把端口转发到本机回环 |
| 纳管 Windows RDP 服务器（作为被管对象） | ⚠️ 需 guacd | 连接远端 Windows 服务器的 3389 端口；管理端 Windows 主机需另行运行 guacd（例如 WSL2），Linux 管理端按现有部署配置 |
| 纳管 Windows 云盘 | ✅ 需 OpenSSH Server | SFTP 浏览、中转预览与下载；托管直连网关需管理员权限，公网建议配 HTTPS 反代 |
| `deploy/windows/install.ps1` | ✅ 支持 | Windows CI 在临时 PostgreSQL 上执行 `-SkipTasks` 安装，启动三个进程并检查登录、SSH 网关和 Worker 心跳。SYSTEM 开机任务及 HTTPS 反代需在目标主机验收 |
| `deploy/upgrade.sh`、`deploy.sh`、Linux `install.sh`、`bootstrap.sh`、Makefile、`scripts/*.sh` | ❌ 不适用 | Linux 部署/CI 专用脚本（依赖 bash/apt/systemd） |
| `ci:local`、`dast:baseline`、`release:package` | ❌ 不适用 | 同上，bash 脚本入口 |

### 已知限制

- Linux bash 脚本入口（见上表）在 Windows 上不可用；`verify:deploy-assets` 已改为跨平台包装（Windows 上明确跳过并提示由 Linux CI 覆盖），因此 `npm run verify` 在 Windows 上可完整执行。
- RDP 网关依赖的 guacd 没有 Windows 原生构建。
- Windows 的 `tar.exe`（bsdtar）与 GNU tar 的排除语义有细微差别（见上表）。

## 备份与恢复（Windows 与 Linux 统一入口）

安装 `tar`、主版本不低于源数据库的 `pg_dump`，并用 `psql --version` 确认客户端支持 `\restrict`（14.19+、15.14+、16.10+、17.6+ 或 18+）。脚本优先查找 `PATH`，Windows 上还会检查 `Program Files\PostgreSQL` 下的安装目录。日常备份可在运行目录执行以下任一命令。计划任务安装请先按下文设置 `ENV_FILE`，指向当前发布目录的 `.env.local`。

```powershell
npm run backup -- --full                       # 完整备份（数据库 + 文件）
npm run backup -- --files backups/files.tar.gz # 仅文件
npm run backup                                 # 仅数据库，输出到 backups/
```

### 在线演练

在执行演练的 Worker 上配置 `BACKUP_DRILL_DATABASE_URL`，例如 `postgresql://drill:…@drill-db:5432/postgres?sslmode=verify-full`。连接必须指向维护库 `/postgres`，查询参数仅支持 `sslmode`。使用独立 PostgreSQL 实例，专用账号须与应用账号用户名不同，权限为 `LOGIN CREATEDB NOSUPERUSER NOCREATEROLE`。在 PostgreSQL 14 上演练非 public 架构时，需先由管理员在专用演练实例的 `template1` 库执行 `REVOKE CREATE ON SCHEMA public FROM PUBLIC`。为压缩包、副本、解压文件和临时数据库预留空间。

在备份页运行演练，或在已加载安装环境的终端运行 `node scripts/restore-drill.mjs FULL backups/full.tar.gz <备份记录中的64位小写SHA256>`。数据库备份使用 `DATABASE`。报告中“隔离数据库导入”通过表示临时库实际完成了导入。程序还会运行当前版本迁移，检查平台管理员和已封存的凭据，完整包另核对历史文件摘要。未配置演练库或仅备份文件时，页面执行摘要与格式检查。异常断电后可检查演练账号名下的 `vch_drill_*` 残留库，确认任务已结束再清理。

### Windows 离线恢复

先在备份页选择“恢复 → 校验并生成步骤”，保存离线命令。停止每台主机上的 `VControlHub Web`、`VControlHub Worker` 和 `VControlHub SSH WS` 计划任务及其他备份任务，确认相关进程已退出，断开其他数据库客户端，保持 PostgreSQL 运行。

下面以计划任务安装、默认备份目录和完整恢复为例。在新开的管理员 PowerShell 中替换安装路径及备份文件名。安装程序读取根目录的 `.env.local`。三个计划任务从 `.vch-releases\current` 读取程序和配置，回滚时一起切换。修改根目录配置后重新发布才会生效。手动启动的实例请改用实际运行目录和配置文件。

```powershell
$install = 'C:\VControlHub'
Set-Location -LiteralPath "$install\.vch-releases\current" -ErrorAction Stop
$env:ENV_FILE = "$install\.vch-releases\current\.env.local"
$snapshot = 'backups\pre-restore-' + [guid]::NewGuid().ToString('N') + '.tar.gz'
node scripts/backup.mjs --full --restore-snapshot $snapshot
if ($LASTEXITCODE -ne 0) { throw '安全快照失败，请保持停服并排查' }
```

安全快照可能含密钥，须妥善保管。确认快照成功后，核对目标数据库和备份时的 `ENCRYPTION_KEY`。完整包只带校验值时，先把原密钥同步到安装根目录、当前发布目录的 `.env.local` 和实际使用的运行配置。带原密钥的完整包恢复全部内容时，脚本会合并密钥并保留目标连接设置。

```powershell
try {
  $env:CONFIRM_RESTORE = '1'
  $env:VCONTROLHUB_SERVICE_UNITS = 'none'
  node scripts/restore.mjs full backups/full.tar.gz all .
  if ($LASTEXITCODE -ne 0) { throw '恢复未完成，请保持停服并检查日志' }
} finally {
  Remove-Item Env:CONFIRM_RESTORE, Env:VCONTROLHUB_SERVICE_UNITS, Env:ENV_FILE -ErrorAction SilentlyContinue
}
```

若只恢复独立 SQL 备份，先手动核对原密钥，再把上面的恢复命令替换为 `node scripts/restore.mjs database backups/database.sql.gz .`。恢复完成并确认迁移成功后再启动原计划任务，检查登录和 Worker 心跳。异常处理见[用户指南第 13.4 节](project-overview-and-user-guide.zh-CN.md#134-实际恢复)。

## 测试

```powershell
npm run typecheck
npm run lint
npm test
```

单测（vitest）与类型检查在 Windows 上可完整运行。Playwright e2e 未在 Windows 上验证，浏览器矩阵按 CI（Linux）为准。
