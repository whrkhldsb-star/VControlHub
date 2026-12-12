# Agent 云盘

文件 Agent 通过出站 HTTPS 为一个云盘提供指定目录。Linux 和 Windows 使用同一文件协议。文件凭据绑定当前管理 Agent 的身份和团队。SSH、命令 Agent 和已有 SFTP 云盘继续使用各自的配置。

1. 在“文件 → 存储节点”中创建 Agent 云盘，选择已启用 Agent 管理的服务器。已有 SFTP 云盘的服务器也可选择。
2. 在新云盘卡片中选择“配对或更换文件 Agent”，生成配置。把 JSON 保存在节点上共享目录之外，仅允许运行文件 Agent 的账户读取。Linux 可使用权限 `0600`。Windows 可使用仅该账户和管理员可读的 NTFS ACL。
3. 将 `root` 填为本机已有目录的绝对路径。Linux 示例为 `/srv/backups`，Windows 的 JSON 路径示例为 `D:\\Backups`。已有文件会出现在云盘内。默认只读，若需接收上传，将 `writable` 设为 `true` 并赋予运行账户相应的目录权限。
4. 从包含本功能的 GitHub Release 选取匹配系统和 CPU 的 `vch-files-*`，按 `agent-files.sha256` 核对文件。运行时无需 Go。也可在此目录用 Go 1.25 或更高版本运行 `go build -trimpath -o vch-files .`，Windows 输出文件名用 `vch-files.exe`。
5. Linux 运行 `./vch-files -config /path/to/file-agent.json`，Windows 运行 `.\vch-files.exe -config C:\VControlHub\file-agent.json`。长期运行时可使用专用低权限账户和系统服务或计划任务。网站中的“立即检测”会探测共享目录。

站点的文件 ACL、回收站和上传配额仍适用。文件以 1 MiB 分块传输。暂存区在共享目录下的 `.vch-transfers-*` 专用目录，文件 Agent 每小时清理当前配对已闲置超过 48 小时的分块。重新配对后，可由本机管理员移除旧配对的暂存目录。整文件上传先核验 SHA-256 后发布；完整下载验证整文件，Range 下载验证所取分块。重试同一上传时，节点根据路径和摘要返回已保存的偏移量。结果未知的最终发布保留原有上传记录供核查。

可写模式会检查 `.vch-transfers-*` 日志目录：Linux 上须由 Agent 账户拥有且权限为 `0700`；Windows 上须由该账户拥有，禁用权限继承，仅允许 Agent 账户和 SYSTEM 访问。升级后如果旧目录未通过检查，先停用 Agent 并保留原日志，核对待处理传输后再迁移。不要直接删除日志，或将来源未经核实的日志改为可信。

切回 SSH 直连或重签管理 Agent 身份后，原文件凭据失效。需要重新切换并配对才能恢复访问。首次连接将配对固定到本机名和共享目录，更换任一项都需要重新配对。再次配对会撤销同一云盘的旧凭据。文件 Agent 只处理共享目录内的文件请求，单个目录最多列出 8192 项，目录过大时会显示错误并保留原有索引。共享目录应位于由可信本机账户管理的普通本地文件系统，子目录应继承相应的本机权限。

系统配置包会保存云盘与同团队服务器的关联。导入后需重新配对，若原服务器已删除，可先编辑云盘并选择当前团队的 Agent 服务器。


网站的“复制到”需要同步更新文件 Agent，保留已有配置即可。文件 Agent 在共享目录内暂存副本，待复制完整后发布。目录支持打包下载，下载中心可选择具体云盘保存文件。同一服务器上同时使用 SFTP 盘和 Agent 盘时，已创建的 Agent 下载任务始终写入选定的盘。

转移服务器会一并检查所绑定的所有云盘。先处理旧客户的分享等依赖，转移后由新客户重新配对。删除服务器前，文件、版本和分享都会计入依赖检查。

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
    "serviceManager": "systemd",
    "serviceName": "vch-agent"
  }
}
```

独立的更新进程负责停止服务、原子替换可执行文件并重新启动。服务账户需要启动更新单元的权限。更新单元使用同一账户、配置和状态目录，需要管理目标服务和写入程序目录的权限。程序目录和更新助手均应放在共享目录之外。

- Linux 使用 `systemd`。为 `vch-agent.service` 配置独立的 `vch-agent-update.service`，类型为 `oneshot`，启动命令为 `/usr/local/bin/vch-agent -config /etc/vch/agent.json -apply-update /usr/local/bin/vch-agent`。
- Windows 使用 `windows-service` 或 `windows-task`，将 `serviceName` 填为服务名或计划任务名。在任务计划程序中注册可按需启动的 `<serviceName>-update` 任务。将当前可信的 Agent 复制为独立的 `C:\VCH\updater.exe`，任务启动命令为 `C:\VCH\updater.exe -config C:\VCH\agent.json -apply-update C:\VCH\vch-agent.exe`。保留这份独立副本，以便主程序退出后 Windows 能释放目标文件。
- 如果主进程使用了 `-state-dir` 或 `-allow-insecure-http`，助手也需传入相同参数。更新地址始终使用 HTTPS。更新后 35 秒内至少一个通道须收到有效的认证轮询响应，否则恢复经校验的 `.prev`。若机器在交接时断电，重新运行更新单元会先检查待恢复记录。

### 离线签名

在离线机器上运行 `vch-manifest keygen -private-key release.key`，保存输出的 `KEY_ID=BASE64_PUBLIC_KEY`。私钥文件只保存在离线机器上。核验发布包的版本、来源和 SHA-256 后，使用已审核的二进制文件签名。示例适用于 Bash，时间为 RFC 3339 格式，`SEQUENCE` 必须大于此前同一频道发布的序号。

```bash
vch-manifest sign -private-key release.key -key-id "$KEY_ID" -version "$VERSION" \
  -channel stable -sequence "$SEQUENCE" -published-at "$PUBLISHED" -expires-at "$EXPIRY" vch-agent-*
vch-manifest verify -public-key "$KEY_ID=$PUBLIC_KEY" -channel stable -dir .
```

将原始 `manifest.json`、二进制分离签名 `manifest.json.sig` 和清单内的所有二进制文件放在同一 HTTPS 目录中，支持直接下载。签名覆盖清单的原始字节，重新排版会使签名失效。验证时指定 `-sequence` 可检查本机已安装的序号下限。

轮换时由当前受信任密钥签名，使用 `-rotate "$NEXT_ID=$NEXT_PUBLIC_KEY"` 授权新密钥。确认节点已安装过渡版本后，可在后续版本加入 `-revoke "$OLD_ID"`。签名和验证时使用可重复的 `-public-key "$OLD_ID=$OLD_PUBLIC_KEY"` 提供待撤销的旧公钥。新信任关系在更新成功后生效，已撤销的公钥即使更换 ID 也无法重新获得信任。
