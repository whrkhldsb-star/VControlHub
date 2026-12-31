# VControlHub

面向个人运维及多客户服务场景的自托管服务器管理平台，管理 VPS、独立服务器和 Windows 主机。通过一个 Web 界面管理服务器、SSH 终端、文件存储、应用部署、监控和运维任务。平台管理员集中管理客户与资源，客户账号按身份模板在各自隔离的范围内操作。

VControlHub 使用 Next.js、React、TypeScript、PostgreSQL 和 Prisma，生产环境由独立的 Web、后台 Worker 与 SSH WebSocket 进程组成。

完整说明见 [《项目全景、功能详解与使用指南》](docs/project-overview-and-user-guide.zh-CN.md)：逐模块说明功能设计目标、用户操作、权限和能力边界，并包含架构图、数据模型、后台任务、全部页面和接口的索引。另有 [离线 HTML 阅读版](docs/project-overview-and-user-guide.zh-CN.html)，下载后可用浏览器打开、搜索和打印。

后续功能升级可引用指南中的固定功能编号，按 [功能变更模板](docs/feature-change-template.zh-CN.md)记录现状、目标、兼容要求、验收条件及发布结果。

## 主要功能

| 模块 | 能力 |
| --- | --- |
| 服务器 | 纳管 Linux 与 Windows 服务器；浏览器 SSH 终端（手机上有 Esc、Ctrl 等按键，断开后可接回）；系统服务一页看全，一键重启，停止时提醒；批量命令、按风险审批、每台服务器的备份 |
| Windows 服务器 | 浏览器 RDP；原生 Agent 负责监控和命令，可在网页里升级；可选 OpenSSH/SFTP 云盘及文件直连网关（见 [Windows 指南](docs/windows-development.md)） |
| 云盘 | LOCAL / SFTP / WebDAV / Agent 存储节点；上传续传、在服务器之间复制和移动文件、回收站、分享链接、在线预览与编辑 |
| 应用管理 | Quick Services 应用模板、Docker 与 Compose 项目管理 |
| 监控 | 资源与流量采样、历史趋势、公开状态页、告警规则；通知可发到邮件、Telegram、微信、QQ 和 Webhook |
| 运维 | 定时任务、Playbook、备份、部署记录、工单与审计 |
| AI 助手 | 日常问答、知识库检索和手动／自动／全自动运维。外部 AI 代理可经 MCP 查询服务器与任务、管理服务、执行命令及调用获授权的 JSON 接口 |
| 访问控制 | 平台管理员与客户账号、身份模板、逐服务器／目录授权、可选 TOTP 双因子认证、已登录设备列表。[个人 API Token](docs/project-overview-and-user-guide.zh-CN.md#settings-api) 支持按用途选择权限和全部审批／仅高风险审批／免审批三档命令策略 |
| 界面 | 中文与英文、深色与浅色主题、响应式布局 |

旧工作区模型已改为“客户＋身份模板”；升级前应阅读 [客户与账号边界及迁移说明](docs/multi-tenant.md)。平台健康与 Hub 主机监控仅供平台管理员使用，公告阅读对所有登录账号开放。近期变化见 [完整指南](docs/project-overview-and-user-guide.zh-CN.md#recent-changes)。

不同存储驱动的能力并不完全相同，部署前请阅读下方的能力边界。

## 安装

### 环境要求

- Debian / Ubuntu 系 Linux 可自动安装依赖；其他 systemd Linux 可预装依赖并使用 `SKIP_PACKAGES=1`。Windows 生产运行使用 PowerShell 入口，见 [Windows 指南](docs/windows-development.md)。
- PostgreSQL 14 及以上；具体依赖安装和运行配置见 [部署文档](deploy/README.md)。
- 推荐使用域名和 HTTPS，公开 Web 入口使用 80/443。
- Web 与 SSH WebSocket 服务默认仅监听本机回环端口 3000/3001，不应直接暴露公网。

### 推荐方式

先下载并检查安装脚本，再执行。安装器会修改系统服务、数据库和反向代理配置，建议使用专用主机并提前备份。

```bash
curl -fsSL https://raw.githubusercontent.com/whrkhldsb-star/VControlHub/main/deploy/bootstrap.sh -o bootstrap.sh
# 检查 bootstrap.sh 后执行
sudo DOMAIN=cloud.example.com bash bootstrap.sh
```

默认安装到 `/opt/VControlHub`。菜单里的安装、重装和更新默认选择仓库中版本号最高的正式标签（`latest-release`）。需要指定版本时输入 `vX.Y.Z` 格式的标签，跟随开发分支时输入 `main`。无正式标签的仓库需要明确指定分支。生产使用应配置 HTTPS。无域名安装、离线包、自定义目录和卸载说明见 [deploy/README.md](deploy/README.md)。

### 更新现有部署

先备份数据库、配置、密钥及运行数据，确认工作区没有未保存修改。在菜单中选择“Update”，也可以直接运行升级脚本。

```bash
cd /opt/VControlHub
sudo bash deploy/upgrade.sh
```

Git 安装默认从 `origin` 获取最新正式版。已安装版本更高或当前提交已包含正式标签时直接结束。同版本的早期开发构建会快进到正式标签。菜单和升级脚本都支持 `UPGRADE_REF=v0.4.0` 这样的固定版本或 `UPGRADE_REF=main`。只重建当前检出内容可用 `sudo SKIP_PULL=1 bash deploy/upgrade.sh`。

升级脚本在独立目录构建，随后停服务、迁移数据库、切换发布目录、更新 systemd 单元并启动检查。切换失败时恢复原程序和单元，已执行的数据库迁移需要通过快照恢复。详见[升级部署](deploy/README.md#升级部署)。

## 本地开发

使用与项目工具链兼容的 Node.js 和可访问的 PostgreSQL。环境变量示例见 [`.env.example`](.env.example)，生产示例见 [`deploy/env.production.example`](deploy/env.production.example)。不要复用生产凭据或生产数据库进行开发测试。

```bash
git clone https://github.com/whrkhldsb-star/VControlHub.git
cd VControlHub
npm ci
cp .env.example .env
# 编辑 .env，填写开发数据库连接与必要密钥
npm run prisma:generate
npm run prisma:deploy
npm run db:seed
npm run dev
```

上述开发服务器用于页面和普通 API 开发。完整 WebDAV 非标准 HTTP 方法需要自定义 Node 服务器；普通 `next dev` / `next start` 不能替代完整生产入口。SSH 终端和后台任务也需要对应独立进程与配置。

Windows 上的开发、构建与运行同样受支持（平台差异与功能边界见 [Windows 指南](docs/windows-development.md)）；所有 `tsx` 驱动的脚本会自动加载项目根目录的 `.env`。

## 架构与目录

```text
浏览器 / API 客户端
        │
  HTTPS 反向代理
        ├── Web / API（自定义 Node + Next.js）
        └── SSH WebSocket 代理
                    │
       PostgreSQL + 后台 Worker
                    │
       服务器 / 存储节点 / 外部服务
```

```text
src/app/          页面、API 路由和页面相关逻辑
src/components/   共享 UI 组件
src/lib/          认证、存储、任务及其他业务模块
src/server.ts     自定义 Web 服务入口
src/worker.ts     后台任务入口
src/ssh-ws-proxy.ts SSH WebSocket 入口
prisma/           数据模型、迁移和初始化数据
scripts/          检查与开发工具
deploy/           安装、服务配置和发布工具
docs/             功能设计、兼容性与维护文档
```

## 文件分享与 WebDAV

分享链接的访问者无需登录平台账号；密码、有效期、访问限制与链接撤销仍由服务端校验。在线打开的能力取决于文件类型、浏览器支持和安全策略，不支持的格式应下载后查看。

项目中的 WebDAV 分为两种用途：

- **连接外部 WebDAV 存储**：通过服务端代理读取或写入远端存储，凭据不发送给浏览器。
- **对外提供 WebDAV 接口**：通过 `/api/webdav/{nodeId}` 和 API Token 挂载受支持的存储节点，仍执行权限校验。

### 能力边界

- 不声明支持完整 DAV 2、锁或所有第三方客户端行为。
- WebDAV 分享不提供整目录打包下载。
- 远端支持 Range 时使用分段读取；忽略 Range 的服务采用流式截取回退，仍可能需要读取前置字节。
- 远端缺失但具有版本历史或子项的索引保留并告警，避免破坏历史；此类记录可能继续显示。
- 已有本地 HTTP fixture 和安全回归测试，不代表已完成 Nextcloud、群晖、坚果云等真实服务的全量兼容认证。
- 反向代理、CDN 或防火墙必须允许 WebDAV HTTP 方法，不能对客户端施加浏览器交互挑战。

详见 [WebDAV 兼容性说明](docs/webdav-compatibility.md) 和 [文件预览与分享](docs/file-preview-sharing.md)。

## 检查与测试

```bash
npm run typecheck
npm run lint
npm test
npm run route:verify
npm run i18n:key-check
npm run api-copy:audit
npm run docs:check
```

部署后可以验证 WebDAV 原始 HTTP 入口：

```bash
python3 scripts/webdav-http-smoke.py http://127.0.0.1:3000
```

该检查不使用凭据、不执行存储写入，只验证方法路由和认证提示；不能替代已认证的端到端读写测试。

## 安全与配置

- 不要提交 `.env`、API Token、SSH 私钥、备份或运行数据。
- 密钥和加密配置应独立备份；丢失密钥可能导致已保存的凭据无法解密。
- 为外部集成创建最小权限 Token，并定期轮换。
- 文件分享链接属于访问凭证，请仅发给预期接收者；不再使用时及时撤销。
- 内部浏览器 API 请求使用统一客户端，CSRF 与特殊请求边界见 [前端请求规范](docs/frontend-fetch-policy.md)。
- 不要在公开 Issue 中贴出凭据或包含敏感信息的日志。

## 进阶文档与运维指南

- [部署说明](docs/deploy-vps.md) · [CI 校验与质量门禁](docs/ci-gates.md) · [界面设计规范](docs/ui-system.md)
- [Windows Agent 设计](docs/windows-agent.md) · [Windows 远程桌面（RDP）](docs/windows-remote-desktop.md) · [RDP 证书固定](docs/rdp-certificate-pinning.md)
- [公开状态展示页](docs/public-status-board.zh-CN.md) · [存储直连访问](docs/storage-direct-access.md) · [断点上传恢复](docs/upload-recovery.md)

## 参与开发

提交 Issue 时请提供复现步骤、部署方式、预期行为和脱敏日志。提交代码前运行相关测试及类型、lint 检查；涉及路由、权限或翻译时，同时运行对应审计。

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。在包含上一正式版标签的 Git 检出中运行 `npm run version:check -- --check-migrations`，可核对版本号及中英文升级说明中的新增迁移清单。源码包可运行 `npm run version:check` 核对版本号。版本包生成见部署文档。

## 许可证

当前仓库未包含独立的 LICENSE 文件。公开可见不等于授予开源许可证；使用、修改或分发前请向维护者确认授权范围。

<details>
<summary>仓库统计（自动生成，不代表运行验收结果）</summary>

<!-- README_METRICS_START -->
| 指标            | 数量                                             |
| --------------- | ------------------------------------------------ |
| 功能页面            | 60                                               |
| API 路由文件        | 240                                              |
| 数据模型            | 91                                               |
| UI 组件           | 180                                              |
| Docker 应用模板     | 42 (本地) + 社区源实时同步                                |
| i18n            | 113 字典文件                                         |
<!-- README_METRICS_END -->

通过 `npm run readme:metrics:write` 更新。

</details>
