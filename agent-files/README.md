# Agent 云盘

文件 Agent 通过出站 HTTPS 为一个云盘提供指定目录。Linux 和 Windows 使用同一文件协议。文件凭据绑定当前管理 Agent 的身份和团队。SSH、命令 Agent 和已有 SFTP 云盘继续使用各自的配置。

1. 在“文件 → 存储节点”中创建 Agent 云盘，选择已启用 Agent 管理的服务器。已有 SFTP 云盘的服务器也可选择。
2. 在新云盘卡片中选择“配对或更换文件 Agent”，生成配置。把 JSON 保存在节点上共享目录之外，仅允许运行文件 Agent 的账户读取。Linux 可使用权限 `0600`。Windows 可使用仅该账户和管理员可读的 NTFS ACL。
3. 将 `root` 填为本机已有目录的绝对路径。Linux 示例为 `/srv/backups`，Windows 的 JSON 路径示例为 `D:\\Backups`。已有文件会出现在云盘内。默认只读，若需接收上传，将 `writable` 设为 `true` 并赋予运行账户相应的目录权限。
4. 从包含本功能的 GitHub Release 选取匹配系统和 CPU 的 `vch-files-*`，按 `agent-files.sha256` 核对文件。运行时无需 Go。也可在此目录用 Go 1.26 或更高版本运行 `go build -trimpath -o vch-files .`，Windows 输出文件名用 `vch-files.exe`。
5. 按网站生成的服务模板安装后，Linux 运行 `/usr/local/bin/vch-files -config /etc/vcontrolhub/file-agent.json`。Windows 在 PowerShell 中运行 `& "$env:ProgramFiles\VControlHub\vch-files.exe" -config "$env:ProgramFiles\VControlHub\file-agent.json"`。网站中的“立即检测”会探测共享目录。

统一 Agent 的 Linux 服务命令为 `/usr/local/bin/vch-agent -config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent`。Windows 的 `vch-agent` 计划任务使用 `%ProgramFiles%\VControlHub\vch-agent.exe` 和同目录的 `agent.json`。启动时若某个共享目录暂时离线，该通道会单独重试，管理通道和其他可用共享可照常连接。目录恢复后会重新核对真实路径和目录身份。

站点的文件 ACL、回收站和上传配额仍适用。文件以 1 MiB 分块传输。暂存区在共享目录下的 `.vch-transfers-*` 专用目录，文件 Agent 每小时清理当前配对已闲置超过 48 小时的分块。重新配对后，可由本机管理员移除旧配对的暂存目录。整文件上传先核验 SHA-256 后发布；完整下载验证整文件，Range 下载验证所取分块。重试同一上传时，节点根据路径和摘要返回已保存的偏移量。结果未知的最终发布保留原有上传记录供核查。

可写模式会检查 `.vch-transfers-*` 日志目录。Linux 上须由 Agent 账户拥有且权限为 `0700`。Windows 上所有者须为 Agent 进程的用户或令牌指定的默认所有者，禁用权限继承，仅允许 Agent 账户和 SYSTEM 访问。升级后如果旧目录未通过检查，先停用 Agent 并保留原日志，核对待处理传输后再迁移。不要直接删除日志，或将来源未经核实的日志改为可信。

切回 SSH 直连或重签管理 Agent 身份后，原文件凭据失效。需要重新切换并配对才能恢复访问。凭据被 Hub 拒绝时，Agent 停止领取工作但不退出，隔 1 分钟再问一次，之后每次间隔翻倍（1 小时、2 小时……最长 24 小时），一被接受就恢复工作：Hub 的数据库短暂回到旧状态时，不需要到节点上处理。首次连接将配对固定到本机名和共享目录，更换任一项都需要重新配对。再次配对会撤销同一云盘的旧凭据。文件 Agent 只处理共享目录内的文件请求，单个目录最多列出 8192 项，目录过大时会显示错误并保留原有索引。共享目录应位于由可信本机账户管理的普通本地文件系统，子目录应继承相应的本机权限。

系统配置包会保存云盘与同团队服务器的关联。导入后需重新配对，若原服务器已删除，可先编辑云盘并选择当前团队的 Agent 服务器。


网站的“复制到”需要同步更新文件 Agent，保留已有配置即可。文件 Agent 在共享目录内暂存副本，待复制完整后发布。目录支持打包下载，下载中心可选择具体云盘保存文件。同一服务器上同时使用 SFTP 盘和 Agent 盘时，已创建的 Agent 下载任务始终写入选定的盘。

转移服务器会一并检查所绑定的所有云盘。先处理旧客户的分享等依赖，转移后由新客户重新配对。删除服务器前，文件、版本和分享都会计入依赖检查。

## 从网站安装 Windows vch-agent

Windows 服务器详情中的“获取原生 Agent 安装命令”生成一行 PowerShell 命令，15 分钟内有效，在目标机的管理员 PowerShell 中执行。安装程序只安装 Hub 在 `src/lib/server/agent/native-release-pin.ts` 中固定的版本：按 `$env:PROCESSOR_ARCHITECTURE`（`AMD64` 或 `ARM64`）从仓库的 GitHub Release 下载 `vch-agent-windows-<arch>.exe`，或读取 `$env:VCH_AGENT_EXE` 指定的本机副本，核对固定的大小和 SHA-256 之后才改动主机。随后等待 Hub 确认当前 Agent 已交回领取的任务，移除脚本 Agent（`VControlHubAgent` 任务、`%ProgramData%\VControlHub` 中的 `agent.ps1`、凭据文件 `agent-token` 和 `install-id`）以及此前的原生任务和程序，把 `vch-agent.exe` 和 `agent.json` 写入只允许 SYSTEM 和 Administrators 访问的 `%ProgramFiles%\VControlHub`，注册并启动以 SYSTEM 运行的 `vch-agent` 计划任务。凭据由命令作为参数交给安装程序，Hub 下发的安装脚本中没有凭据。生成的 `agent.json` 没有 `update` 对象，也不注册更新和恢复助手：签名清单发布之前不启用自动更新。私有状态目录 `agent.json.state` 只允许 SYSTEM 访问，重新安装时保留，新凭据在其中使用自己的存储。Agent 的启动、停止和连接问题记在其中的 `agent.log`，写满 1 MB 后换新文件并保留上一份 `agent.log.old`。命令以 SYSTEM 运行，在网站上对该服务器执行 `type "%ProgramFiles%\VControlHub\agent.json.state\agent.log"` 就能查看。

命令由 `cmd.exe` 执行，它的一行最长 8,191 个字符。更长的 PowerShell 程序（第一行为 `#!powershell` 的命令，Hub 以 `-EncodedCommand` 编码后下发）由 Agent 放进环境变量交给 PowerShell，结果和退出码与短程序相同；Agent 用轮询中的能力 `long-powershell` 告诉 Hub 自己能这样做。

发布工作流为 `v*` 标签发布 `vch-agent-*` 和 `vch-agent.sha256` 之后，维护者运行 `node scripts/pin-native-agent-release.mjs <标签>`。脚本只从该 Release 下载（经 HTTPS 跟随 GitHub 到其文件存储的跳转），按 `vch-agent.sha256` 核对两个 Windows 程序，写入它们的文件名、大小和 SHA-256 并打印。固定值为空时，Hub 不生成原生安装命令，网站只提供脚本 Agent。

之后的更新不需要登录目标机：Hub 固定了更新的版本后，在线原生 Agent 的节点详情提供“更新到 …”按钮（`src/lib/server/agent/native-update.ts`）。当前 Agent 先在普通任务里下载并校验新程序，再启动一次性的 SYSTEM 任务 `VCH-AgentUpdate`。该任务和安装程序一样等 Hub 确认交回领取的任务，然后只替换 `vch-agent.exe`，`agent.json` 保持不变；新程序没有持续运行时换回旧程序。启用了下述签名更新的 Agent 由它自己更新，按钮会拒绝。

## vch-agent 签名更新

在 v2 配置中加入以下 `update` 对象可启用自动更新。省略该对象或设置 `enabled: false` 即可关闭。将示例中的密钥 ID 和公钥替换成离线生成的值，配置和状态目录只允许服务账户访问。

```json
{
  "update": {
    "enabled": true,
    "manifestUrl": "https://releases.example.com/stable/manifest.json",
    "channel": "stable",
    "publicKeys": { "KEY_ID": "BASE64_PUBLIC_KEY" },
    "checkIntervalSeconds": 3600,
    "drainTimeoutSeconds": 60,
    "retryCooldownSeconds": 86400,
    "serviceManager": "systemd",
    "serviceName": "vch-agent"
  }
}
```

发现已签名的新版本后，Agent 会暂停领取新任务，等待在途命令和文件操作结束并保存回执。`drainTimeoutSeconds` 默认为 60 秒，可设置为 1 至 3600 秒。到期仍有任务运行时，Agent 恢复轮询，在下次检查时再尝试更新。

独立的更新进程负责停止服务、原子替换可执行文件并重新启动。服务账户需要启动更新单元的权限。更新单元使用同一账户、配置和状态目录，需要管理目标服务和写入程序目录的权限。程序目录和更新助手均应放在共享目录之外。

更新单元运行的是独立保留的恢复副本，不是被替换的服务程序：Linux 为 `vch-agent` 同目录的 `vch-agent-recovery`，Windows 为 `vch-agent-update.exe`。替换服务程序时不会改动恢复副本，候选版本即使无法启动也不需要自己回滚。每次启动更新单元前，Agent 用当前运行的可信程序以改名方式替换内容不同的恢复副本，不会就地写入正在运行的副本。存在未确认的交接记录时不刷新恢复副本，此时运行的可能是候选版本，副本保持交接前的版本。

- Linux 使用 `systemd`。为 `vch-agent.service` 配置独立的 `vch-agent-update.service`，类型为 `oneshot`，在 `[Unit]` 中加入 `OnFailure=vch-agent-recover.service`，启动命令为 `/usr/local/bin/vch-agent-recovery -config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent -apply-update /usr/local/bin/vch-agent`。再配置 `vch-agent-recover.service`，类型为 `oneshot`，启动命令为 `/usr/local/bin/vch-agent-recovery -config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent -recover-update /usr/local/bin/vch-agent`，在 `[Install]` 中设置 `WantedBy=multi-user.target` 并执行 `systemctl enable vch-agent-recover.service`。这样开机时和更新单元失败（包括被终止或超时）后都会检查交接记录。
- Windows 使用 `windows-service` 或 `windows-task`，将 `serviceName` 填为服务名或计划任务名。网站模板在 `%ProgramFiles%\VControlHub` 中创建独立副本 `vch-agent-update.exe`，并注册可按需启动的 `vch-agent-update` 任务。助手的启动参数为 `-config "C:\Program Files\VControlHub\agent.json" -apply-update "C:\Program Files\VControlHub\vch-agent.exe"`。再以 SYSTEM 账户注册 `vch-agent-recover` 任务，执行同一个 `vch-agent-update.exe`，参数为 `-config "C:\Program Files\VControlHub\agent.json" -recover-update "C:\Program Files\VControlHub\vch-agent.exe"`，触发器为开机启动（`New-ScheduledTaskTrigger -AtStartup`）和每 15 分钟重复一次的触发器。如安装目录不同，请相应调整路径。
- 如果主进程使用了 `-state-dir` 或 `-allow-insecure-http`，助手和恢复任务也需传入相同参数。更新地址始终使用 HTTPS。

`-recover-update` 只处理被中断的交接，不访问网络，也不安装新版本。没有交接记录时立即退出。更新进程停止服务后若被终止、超时或遇到断电，恢复任务会核对 `.prev` 的大小和 SHA-256，停止服务，恢复交接前的程序并重新启动。若新版本的序号已提交，只清除交接记录。更新锁被仍在运行的更新进程持有时，恢复任务最多等待 2 分钟，之后交由该进程自行完成。重新运行更新单元也会先检查待恢复记录。

更新后 35 秒内须收到经认证的有效轮询响应，否则恢复经校验的 `.prev`。配置了管理通道（`control`）时只认管理通道的响应，文件通道正常不能确认管理通道失效的版本；仅含文件通道的 Agent 由任一文件通道确认。更新进程每次启动服务前写入一次性的激活代号，只接受本次启动的程序在首次认证响应后带回同一代号和同一程序路径的确认，旧进程或上一轮激活的确认无效。启动时只要交接记录仍在，即使尚未写入激活代号，进程也不领取命令和文件写入：管理通道只发送不领取任务的停止轮询来确认就绪，文件通道只以只读方式投递待确认的回执；仅含文件通道时由文件通道以只读方式轮询确认。交接记录一清除就立即恢复领取；交接记录 10 分钟后仍未清除时，Agent 会请求独立恢复服务处理，并继续暂停领取，直到确认记录已清除。

回滚成功后，Agent 会记录失败的版本、序号和时间。同一版本在 `retryCooldownSeconds` 之后才会再次尝试，默认 86400 秒（24 小时），可设置为 21600 至 2592000 秒。一次 Hub 中断导致的失败不会让节点永久停留在旧版本，持续失败的版本最多每个冷却周期重试一次，不会每次检查都重启服务。同一频道发布更高序号时立即尝试新版本，不受冷却时间限制。

### 离线签名

在离线机器上运行 `vch-manifest keygen -private-key release.key`，保存输出的 `KEY_ID=BASE64_PUBLIC_KEY`。私钥文件只保存在离线机器上。核验发布包的版本、来源和 SHA-256 后，使用已审核的二进制文件签名。示例适用于 Bash，时间为 RFC 3339 格式，`SEQUENCE` 必须大于此前同一频道发布的序号。

```bash
vch-manifest sign -private-key release.key -key-id "$KEY_ID" -version "$VERSION" \
  -channel stable -sequence "$SEQUENCE" -published-at "$PUBLISHED" -expires-at "$EXPIRY" vch-agent-*
vch-manifest verify -public-key "$KEY_ID=$PUBLIC_KEY" -channel stable -dir .
```

将原始 `manifest.json`、二进制分离签名 `manifest.json.sig` 和清单内的所有二进制文件放在同一 HTTPS 目录中，支持直接下载。签名覆盖清单的原始字节，重新排版会使签名失效。验证时指定 `-sequence` 可检查本机已安装的序号下限。

轮换时由当前受信任密钥签名，使用 `-rotate "$NEXT_ID=$NEXT_PUBLIC_KEY"` 授权新密钥。确认节点已安装过渡版本后，可在后续版本加入 `-revoke "$OLD_ID"`。签名和验证时使用可重复的 `-public-key "$OLD_ID=$OLD_PUBLIC_KEY"` 提供待撤销的旧公钥。新信任关系在更新成功后生效，已撤销的公钥即使更换 ID 也无法重新获得信任。
