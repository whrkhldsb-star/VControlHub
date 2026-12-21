/**
 * i18n dictionary: `backend.mcp.*`, the MCP endpoint's answers to outside AI agents (src/lib/mcp).
 *
 * Tool descriptions are written for the model and stay in English; what an agent may show its owner is here.
 */

export const zh: Record<string, string> = {
	"backend.mcp.tokenRequired": "此接口只接受个人 API 令牌（Authorization: Bearer whr_…），不接受登录会话。",
	"backend.mcp.noToolScope": "此令牌没有 MCP 接口可用的任何权限范围。请在“个人 API Token”页面用“AI 运维（MCP）”选项创建令牌。",
	"backend.mcp.foreignOrigin": "拒绝来自其他网站的请求。",
	"backend.mcp.methodNotAllowed": "请用 POST 发送 MCP 消息；此接口不提供事件流，也没有会话可结束。",
	"backend.mcp.unsupportedVersion": "不支持的 MCP-Protocol-Version：{version}。支持：{supported}。",
	"backend.mcp.invalidRequest": "不是有效的 JSON-RPC 2.0 消息。",
	"backend.mcp.batchUnsupported": "不支持批量请求：每次请求只发送一条消息。",
	"backend.mcp.methodNotFound": "未知方法：{method}",
	"backend.mcp.invalidParams": "参数无效：{issues}",
	"backend.mcp.unknownTool": "未知工具：{name}",
	"backend.mcp.toolNotAllowed": "此令牌不能使用 {tool}：需要以下权限范围之一：{scopes}。",
	"backend.mcp.toolFailed": "{tool} 意外失败，详情见平台日志（请求 {requestId}）。",
	"backend.mcp.serverNotFound": "找不到名称或 ID 为“{server}”、且此令牌可操作的服务器。",
	"backend.mcp.serverAmbiguous": "有 {count} 台服务器名为“{server}”，请改用 ID：{ids}。",
	"backend.mcp.serverUnavailable": "{server} 现在不能执行命令：{reason}。",
	"backend.mcp.targetReason.disabled": "服务器已停用",
	"backend.mcp.targetReason.agent-offline": "Agent 离线",
	"backend.mcp.targetReason.ssh-not-ready": "SSH 登录或主机指纹尚未配置好",
	"backend.mcp.targetReason.recently-offline": "最近一次探测离线",
	"backend.mcp.targetReason.windows-agent-offline": "Windows Agent 离线",
	"backend.mcp.targetReason.windows-agent-required": "Windows 服务器需要先安装 Agent",
	"backend.mcp.targetReason.setup-incomplete": "服务器接入尚未完成",
	"backend.mcp.commandRateLimited": "提交命令过于频繁，请 {seconds} 秒后重试。",
	"backend.mcp.defaultTitle": "AI 代理（MCP）提交的命令",
};

export const en: Record<string, string> = {
	"backend.mcp.tokenRequired": "This endpoint takes only a personal API token (Authorization: Bearer whr_…), never a signed-in session.",
	"backend.mcp.noToolScope": "This token has none of the scopes the MCP endpoint uses. Create a token with the “AI operations (MCP)” choice on the Personal API token page.",
	"backend.mcp.foreignOrigin": "Requests from another website are refused.",
	"backend.mcp.methodNotAllowed": "Send MCP messages with POST: this endpoint opens no event stream and keeps no session to end.",
	"backend.mcp.unsupportedVersion": "Unsupported MCP-Protocol-Version {version}. Supported: {supported}.",
	"backend.mcp.invalidRequest": "Not a valid JSON-RPC 2.0 message.",
	"backend.mcp.batchUnsupported": "Batches are not supported: send one message per request.",
	"backend.mcp.methodNotFound": "Unknown method: {method}",
	"backend.mcp.invalidParams": "Invalid parameters: {issues}",
	"backend.mcp.unknownTool": "Unknown tool: {name}",
	"backend.mcp.toolNotAllowed": "This token cannot use {tool}: it needs one of these scopes: {scopes}.",
	"backend.mcp.toolFailed": "{tool} failed unexpectedly. The hub's log has the details (request {requestId}).",
	"backend.mcp.serverNotFound": "No server this token may operate is named “{server}” or has that id.",
	"backend.mcp.serverAmbiguous": "{count} {count|server|servers} share the name “{server}”. Use an id instead: {ids}.",
	"backend.mcp.serverUnavailable": "{server} cannot run commands now: {reason}.",
	"backend.mcp.targetReason.disabled": "the server is disabled",
	"backend.mcp.targetReason.agent-offline": "its Agent is offline",
	"backend.mcp.targetReason.ssh-not-ready": "its SSH login or host key is not set up",
	"backend.mcp.targetReason.recently-offline": "its last probe found it offline",
	"backend.mcp.targetReason.windows-agent-offline": "its Windows Agent is offline",
	"backend.mcp.targetReason.windows-agent-required": "a Windows server runs commands only through the Agent, which is not installed",
	"backend.mcp.targetReason.setup-incomplete": "its setup is not finished",
	"backend.mcp.commandRateLimited": "Too many commands were submitted. Try again in {seconds} s.",
	"backend.mcp.defaultTitle": "Command from an AI agent (MCP)",
};
