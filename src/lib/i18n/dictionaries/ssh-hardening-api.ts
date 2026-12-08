/**
 * i18n dictionary: server-side hardening copy for the SSH/command domain
 * (SSH executors, host-key handling, docker/compose paths).
 *
 * Domain-owned by the SSH/command area — only SSH/command-area changes add
 * keys here, which keeps parallel edits off the shared service-translations.ts
 * barrel.
 */
export const zh: Record<string, string> = {
	// ── Host-key pinning (fail-closed connection refusals) ────────────────
	"backend.ssh.hostKeyNotPinned":
		"该节点尚未固定 SSH 主机密钥指纹，已拒绝连接。请先在节点设置中验证并固定主机指纹后重试。",
	"backend.ssh.hostKeyApprovalRequired":
		"首次连接需要确认 SSH 主机指纹：{fingerprint}。请勾选“我已验证并信任该 SSH 主机指纹”后重新提交。",
	"backend.ssh.hostKeyChanged":
		"SSH 主机指纹与已保存记录不一致，连接已被阻止。已保存：{expected}；当前：{actual}。这可能意味着服务器重装或存在中间人攻击。请核实后在该节点卡片上点击“重新验证主机指纹”来更新指纹。",
	"backend.ssh.hostKeyReverifyRequired":
		"SSH 主机指纹已变化。已保存：{previous}；主机当前提供：{fingerprint}。如果你重装了这台服务器，请在服务器控制台核对新指纹，勾选确认后重新提交以重新信任；若未重装，这可能是中间人攻击，请勿确认。",
	"backend.ssh.hostKeyReverifyNoSshEndpoint":
		"该节点没有可验证的 SSH 端点（Windows 节点需要先配置 OpenSSH/SFTP 云盘连接）。",

	// ── SSH client / connection lifecycle ─────────────────────────────────
	"backend.ssh.reconnectPaused": "连接失败后 SSH 暂时停止重连：{message}",
	"backend.ssh.connectionTimedOut": "SSH 连接超时",
	"backend.ssh.sftpSubsystemError": "SFTP 子系统错误：{message}",

	// ── SSH terminal WebSocket proxy (messages sent straight to browser) ──
	"backend.sshTerminal.missingParams": "缺少 serverId、会话或 handshake 参数",
	"backend.sshTerminal.authFailed": "认证失败，请重新登录",
	"backend.sshTerminal.permissionDenied": "缺少 SSH 终端使用权限",
	"backend.sshTerminal.connectionInfoDecryptFailed":
		"无法解密或读取 VPS 连接信息，请检查节点凭据配置",
	"backend.sshTerminal.connectionInfoMissing": "无法获取 VPS 连接信息，请检查节点配置",
	"backend.sshTerminal.originNotAllowed": "来源不受信任，已拒绝连接",
	"backend.sshTerminal.handshakeTokenInvalid": "SSH 终端临时令牌无效或已过期，请刷新页面重试",
	"backend.sshTerminal.idleClosed": "会话因 {minutes} 分钟无操作已自动关闭",
	"backend.sshTerminal.connectionClosed": "SSH 连接已关闭",
	"backend.sshTerminal.connectionLost": "与服务器的 SSH 连接已断开",
	"backend.sshTerminal.sessionReplaced": "该会话已在另一个连接中继续",
	"backend.sshTerminal.shellExited": "Shell 已退出（退出码 {code}）。点击“重连”开启新的会话。",
	"backend.sshTerminal.shellKilled": "Shell 被信号 {signal} 结束。点击“重连”开启新的会话。",
	"backend.sshTerminal.shellCreationFailed": "创建 Shell 失败：{message}",
	"backend.sshTerminal.connectionError": "SSH 连接错误：{message}",
	"backend.ssh.uploadStalled": "SFTP 上传停滞（{seconds} 秒无数据传输），已中止",
	"backend.ssh.downloadStalled": "SFTP 下载停滞（{seconds} 秒无数据传输），已中止",

	// ── Command execution (messages surfaced to the requesting client) ────
	"backend.command.sshpassMissing":
		"密码连接需要 sshpass 工具，但系统未安装 sshpass。请安装 sshpass 或改用 SSH 密钥连接。",
	"backend.command.sshKeyLacksPrivateKey":
		"节点 {name} 绑定的 SSH 密钥缺少私钥，无法执行真实 SSH 命令。",
	"backend.command.connectionChanged": "执行前节点连接配置已变更，请核对目标后重新提交。",
	"backend.command.passwordMissing":
		"节点 {name} 配置为密码连接但未配置密码，无法执行真实 SSH 命令。",
	"backend.command.hostKeyNotPinnedRefused":
		"节点 {name} 未固定 SSH 主机密钥指纹，已拒绝在未校验主机密钥的情况下执行命令。请先在节点设置中验证并固定主机指纹后重试。",
	"backend.command.agentOfflineNoSshFallback":
		"节点 {name} 的 Agent 当前不在线，且该节点没有可回退的 SSH 凭据，命令未执行。请先恢复 Agent 后重试。",
	"backend.quickService.credentialResetUnsupported": "该应用不支持重置登录信息：它的密码只在首次初始化时生效，重建容器不会改变它。请在应用内修改密码。",
	"backend.quickService.credentialResetFailed": "重置登录信息失败，已恢复原容器：{message}",
	"backend.user.twoFactorResetAdminOnly": "只有平台管理员可以重置账号的两步验证",
	"backend.user.twoFactorResetSelf": "不能在这里重置自己的两步验证，请在“账号安全”中使用验证码关闭",
	"backend.docker.selfTargetBlocked": "{name} 是 VControlHub 自身正在运行的容器。在这里停止或删除它会让控制台立即不可用，且无法再从页面恢复，操作已被阻止。如确需执行，请登录宿主机用 docker 命令操作。",
	"backend.docker.selfTargetConfirmRequired": "{name} 属于 VControlHub 自身的控制面（应用、数据库等）。该操作会中断所有用户的访问，需要输入名称进行二次确认后才能执行。",
};

export const en: Record<string, string> = {
	// ── Host-key pinning (fail-closed connection refusals) ────────────────
	"backend.ssh.hostKeyNotPinned":
		"This server has no pinned SSH host key fingerprint; connection refused. Verify and pin the host fingerprint in the server settings first.",
	"backend.ssh.hostKeyApprovalRequired":
		"First connection requires confirming the SSH host fingerprint: {fingerprint}. Please check “I have verified and trust this SSH host fingerprint” and resubmit.",
	"backend.ssh.hostKeyChanged":
		"The SSH host fingerprint does not match the saved record; connection blocked. Saved: {expected}; current: {actual}. This may indicate a server reinstall or man-in-the-middle attack. Verify it, then use “Re-verify host fingerprint” on the server card to update the pin.",
	"backend.ssh.hostKeyReverifyRequired":
		"The SSH host fingerprint changed. Saved: {previous}; presented now: {fingerprint}. If you reinstalled this server, compare the new fingerprint on its console, tick the confirmation and submit again to trust it. If you did not, this may be a man-in-the-middle attack: do not confirm.",
	"backend.ssh.hostKeyReverifyNoSshEndpoint":
		"This server has no SSH endpoint to verify (a Windows server needs its OpenSSH/SFTP storage connection configured first).",

	// ── SSH client / connection lifecycle ─────────────────────────────────
	"backend.ssh.reconnectPaused": "SSH reconnect temporarily paused after a connection failure: {message}",
	"backend.ssh.connectionTimedOut": "SSH connection timed out",
	"backend.ssh.sftpSubsystemError": "SFTP subsystem error: {message}",

	// ── SSH terminal WebSocket proxy (messages sent straight to browser) ──
	"backend.sshTerminal.missingParams": "Missing serverId, session, or handshake parameter",
	"backend.sshTerminal.authFailed": "Authentication failed, please log in again",
	"backend.sshTerminal.permissionDenied": "Missing SSH terminal permission",
	"backend.sshTerminal.connectionInfoDecryptFailed":
		"Unable to decrypt or read VPS connection info, please check the server credential configuration",
	"backend.sshTerminal.connectionInfoMissing": "Unable to get VPS connection info, please check the server configuration",
	"backend.sshTerminal.originNotAllowed": "Origin not allowed; connection refused",
	"backend.sshTerminal.handshakeTokenInvalid": "SSH terminal temporary token is invalid or expired; refresh the page and retry",
	"backend.sshTerminal.idleClosed": "Session closed after {minutes} min of inactivity",
	"backend.sshTerminal.connectionClosed": "SSH connection closed",
	"backend.sshTerminal.connectionLost": "The SSH connection to the server was lost",
	"backend.sshTerminal.sessionReplaced": "This session continued over another connection",
	"backend.sshTerminal.shellExited": "The shell exited (code {code}). Click Reconnect to start a new session.",
	"backend.sshTerminal.shellKilled": "The shell was ended by signal {signal}. Click Reconnect to start a new session.",
	"backend.sshTerminal.shellCreationFailed": "Shell creation failed: {message}",
	"backend.sshTerminal.connectionError": "SSH connection error: {message}",
	"backend.ssh.uploadStalled": "SFTP upload stalled (no data for {seconds}s); aborted",
	"backend.ssh.downloadStalled": "SFTP download stalled (no data for {seconds}s); aborted",

	// ── Command execution (messages surfaced to the requesting client) ────
	"backend.command.sshpassMissing":
		"Password connection requires the sshpass tool, but sshpass is not installed on the system. Please install sshpass or switch to SSH key connection.",
	"backend.command.sshKeyLacksPrivateKey":
		"The SSH key bound to node {name} lacks a private key; cannot execute real SSH command.",
	"backend.command.connectionChanged": "The connection settings changed before dispatch. Review the target and submit again.",
	"backend.command.passwordMissing":
		"Node {name} is configured for password connection but lacks a password; cannot execute real SSH command.",
	"backend.command.hostKeyNotPinnedRefused":
		"Node {name} has no pinned SSH host key; refusing to execute without host-key verification. Please verify and pin the host fingerprint in the server settings first.",
	"backend.command.agentOfflineNoSshFallback":
		"The Agent on node {name} is offline and the node has no SSH credentials to fall back on; the command was not run. Bring the Agent back and try again.",
	"backend.quickService.credentialResetUnsupported": "This app does not support a credential reset: its password is only applied on first initialisation, so recreating the container would not change it. Change the password inside the app instead.",
	"backend.quickService.credentialResetFailed": "Credential reset failed; the previous container was restored: {message}",
	"backend.user.twoFactorResetAdminOnly": "Only a platform administrator can reset an account's two-factor authentication",
	"backend.user.twoFactorResetSelf": "You cannot reset your own two-factor authentication here; turn it off with a code under Account security",
	"backend.docker.selfTargetBlocked": "{name} is the container VControlHub itself runs in. Stopping or removing it here takes the console down immediately, with no way to bring it back from this page, so the action was blocked. If you really need to, run the docker command on the host.",
	"backend.docker.selfTargetConfirmRequired": "{name} belongs to VControlHub's own control plane (application, database and related services). This action interrupts access for every user and needs a second confirmation: type the name to proceed.",
};
