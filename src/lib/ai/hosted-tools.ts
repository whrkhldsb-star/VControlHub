/**
 * The assistant's tools, one definition each: what the model is offered and a call is checked against, and what the
 * tool may do (`tool-capabilities.test.ts` pins it). Whether a change runs at once is the mode's (execution-mode.ts).
 *
 * Tool descriptions are mode-neutral: what auto-runs and what waits for a person is told to the model once, in the
 * per-mode system prompt (chat-context.ts), not repeated (wrongly, in Auto / Full auto) on every tool.
 */

import type { AiAutomationMode } from "@prisma/client";
import type { Permission } from "@/lib/auth/rbac";
import { groupTools } from "@/lib/operations/tool-groups";
import { PLATFORM_RECORD_TOOLS } from "./hosted-platform-tools";

// ── 工具类型定义 ──────────────────────────────────────────────

export type RiskLevel = "low" | "medium" | "high" | "critical";

/**
 * How the platform treats a call:
 * - `read`: changes nothing and runs at once, in every mode;
 * - `change`: one change on servers through a command request; the mode decides whether a person confirms it first;
 * - `always_confirm`: a lasting automation (a playbook run, a schedule, a new automation), confirmed in every mode;
 * - `page_only`: never offered to or callable by the model: the page proposes it (the one-click config rollback), and it
 *   follows the same confirmation, policy and approval path as a change, without ever running by itself.
 */
export type HostedToolKind = "read" | "change" | "always_confirm" | "page_only";
export type HostedActionType =
  | "list_servers"
  | "get_status"
  | "read_logs"
  | "list_docker_containers"
  | "check_service_status"
  | "execute_command"
  | "get_command_result"
  | "list_recent_tasks"
  | "restart_service"
  | "modify_config"
  | "deploy_docker"
  | "list_backups"
  | "run_playbook"
  | "query_traffic"
  | "list_scheduled_tasks"
  | "manage_cron"
  | "list_command_templates"
  | "create_automation_task"
  | "list_files"
  | "search_files"
  | "read_file"
  | "get_docker_logs"
  | "search_knowledge"
  | "rollback_config"
  | "list_services"
  | "read_service_log";

export interface HostedTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
  riskLevel: RiskLevel;
  actionType: HostedActionType; // 对应 AiHostedAction.actionType
  actionName: string; // 人类可读名称
  kind: HostedToolKind;
  /**
   * Every permission a call needs, in the order they are checked: the first one missing is named in the refusal,
   * and without them the tool is not offered, its card cannot be decided and its result is not shown.
   */
  permissions: readonly [Permission, ...Permission[]];
  /** What a call acts on: one server it binds (serverId, serverQuery), or the platform's own records. */
  target: "server" | "platform";
  /** It runs on Agent-managed Windows servers too; every other server tool is Linux-only. */
  windows?: true;
  /**
   * The grant a viewer needs on every server a call names to see what it disclosed: read for what the server list
   * itself shows (names, addresses, traffic); otherwise connect as well, as for anything read from the server.
   */
  discloses?: "read";
  /**
   * A card without a customer may name servers of every live customer, for an administrator who sees them all: the
   * fleet-wide reads, and a playbook kept without a customer.
   */
  anyCustomer?: true;
}

/** Most targets one AI `execute_command` may name in `serverIds`. */
export const MAX_AI_COMMAND_TARGETS = 20;
/** Default parallelism of a multi-target AI command after its canary. */
export const DEFAULT_AI_ROLLOUT_CONCURRENCY = 2;
/** Most targeted replacements one `patch_config` call may carry. */
export const MAX_CONFIG_PATCH_EDITS = 20;
/** Lines one `read_file` call returns at most. */
export const MAX_READ_FILE_LINES = 1000;

/**
 * A change of a config file, whichever way the new content is produced (modify_config: `params.content`,
 * patch_config: `params.edits`): one action, with one preview, backup, rollback and audit evidence.
 */
const CONFIG_CHANGE = { kind: "change", actionType: "modify_config", permissions: ["server:ssh", "command:create"], target: "server" } as const;

/** Said once on every tool that changes something: the mode decides, the result reports. */
const MODE_NOTE = "Changes the server: whether it runs at once or first waits for the user's confirmation or a reviewer depends on the conversation's execution mode and the approval policy (see the system prompt); the tool result says which happened.";

// ── 工具列表 ──────────────────────────────────────────────

export const HOSTED_TOOLS: HostedTool[] = [
  {
    name: "list_servers",
    description: "List visible servers (VPS or nodes) to find their IDs, names and addresses. For the last recorded status, set includeMetrics to true. Report the check and sample times with the readings; metrics is null if no check exists. This reads inventory without connecting to any server.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Exact server ID or part of its name or address. Omit to list the fleet." },
        includeMetrics: { type: "boolean", description: "Include last online state, CPU, memory and disk percentages, and 1-minute load. Defaults to false." },
      },
      additionalProperties: false,
    },
    riskLevel: "low",
    kind: "read",
    actionType: "list_servers",
    permissions: ["server:read"],
    target: "platform",
    discloses: "read",
    anyCustomer: true,
    actionName: "List bindable servers",
  },
  // === 安全操作（自动批准） ===
  {
    name: "get_server_status",
    description: "Probe the server live for CPU, memory, disk usage, and uptime. Works on Linux servers and on Agent-managed Windows servers (a fixed PowerShell summary). You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
      },
      required: [],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "get_status",
    permissions: ["server:ssh"],
    target: "server",
    windows: true,
    actionName: "View server status",
  },
  {
    name: "read_server_logs",
    description: "Read log file contents on the server, supports tail line count and keyword filtering. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        logPath: { type: "string", description: "Log file path, e.g. /var/log/syslog" },
        tail: { type: "number", description: "Read the last N lines, default 50" },
        filter: { type: "string", description: "Keyword filter" },
      },
      required: ["logPath"],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "read_logs",
    permissions: ["server:ssh"],
    target: "server",
    actionName: "Read server logs",
  },
  {
    name: "list_docker_containers",
    description: "List Docker containers on the server and their status. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
      },
      required: [],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "list_docker_containers",
    permissions: ["server:ssh"],
    target: "server",
    actionName: "List Docker containers",
  },
  {
    name: "check_service_status",
    description: "Check the running status of a service on the server: a systemd (or the server's init system) service on Linux, a Windows service (by its service name, e.g. W3SVC, wuauserv) on Agent-managed Windows servers. The service list gives the exact name. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        serviceName: { type: "string", description: "Service name, e.g. nginx, postgresql" },
      },
      required: ["serviceName"],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "check_service_status",
    permissions: ["server:ssh"],
    target: "server",
    windows: true,
    actionName: "Check service status",
  },
  {
    name: "list_services",
    description: "List the services of a Linux (systemd) or Agent-managed Windows server as its services page shows them, read from the server now: without show, what needs attention (failed, restarting over and over, an automatic Windows service that ended with an error) and the services the user marked to be told about when they stop. Each has its exact name (used for status, logs and restarts), description, state, how it starts, since when it runs, why it needs attention with its exit code, whether it is watched (down, resting), the actions the services page offers, and platformOwn / platformNeeds when the platform itself runs on it or stands on it. The answer counts all four lists (attention, running, watched, all) and says truncated when it cut the list: narrow it with query or show. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        show: { type: "string", enum: ["attention", "running", "watched", "all"], description: "Which list (default: what needs attention and the watched ones; all with a query)" },
        query: { type: "string", description: "Only services whose name or description contains this text" },
        limit: { type: "integer", minimum: 1, maximum: 60, description: "Services to return at most (1-60, default 30)" },
      },
      required: [],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "list_services",
    // The services page's own reads, with its permissions: the list takes server:read, a log what commands print.
    permissions: ["server:read"],
    target: "server",
    windows: true,
    actionName: "List services",
  },
  {
    name: "read_service_log",
    description: "Read the newest lines of one service's log as the services page shows it, masked: on Linux journalctl -u (newest last), on Windows the Service Control Manager's events about it and the Application events it wrote, program crashes included (each part newest first). Pass the exact name from the service list. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        serviceName: { type: "string", description: "Exact service name, e.g. nginx.service, MSSQL$SQLEXPRESS" },
        lines: { type: "integer", minimum: 1, maximum: 200, description: "Newest lines to return (1-200, default 50; on Windows per part)" },
      },
      required: ["serviceName"],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "read_service_log",
    permissions: ["command:read", "server:read"],
    target: "server",
    windows: true,
    actionName: "Read service log",
  },

  // === 中等风险操作（需审批） ===
  {
    name: "execute_command",
    description: `Execute a specified shell command on one server, or the same command on several servers of one customer as a rolling run. ${MODE_NOTE} For one server pass serverId (or serverQuery to let the backend resolve a server name/IP/keyword). For several pass serverIds instead (1-20 ids, in the order they should run, all of one customer and all Linux or all Agent-managed Windows): the first server runs alone as a canary by default, and a failure stops the rest by default. On Windows servers the command is one line of cmd.exe or, when its first line is #!powershell, a PowerShell script: write it below that line as in a .ps1 file, on as many lines as it takes and with no quoting for cmd.exe.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID (single target; do not combine with serverIds)" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language (single target)" },
        serverIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_AI_COMMAND_TARGETS, description: "Ordered target server IDs for a multi-server run (1-20, unique, one customer, one operating system); the first is the canary" },
        canaryFirst: { type: "boolean", description: "Multi-server only: run the first server alone before the rest (default true for more than one server)" },
        maxConcurrency: { type: "integer", minimum: 1, maximum: 5, description: "Multi-server only: servers running at the same time after the canary (1-5, default 2)" },
        stopOnFailure: { type: "boolean", description: "Multi-server only: skip the remaining servers once one fails (default true)" },
        command: { type: "string", description: "Command to execute" },
        reason: { type: "string", description: "Execution reason description" },
      },
      required: ["command", "reason"],
    },
    riskLevel: "medium",
    kind: "change",
    actionType: "execute_command",
    permissions: ["server:ssh", "command:create"],
    target: "server",
    windows: true,
    actionName: "Execute command",
  },
  {
    name: "restart_service",
    description: `Restart a service on the server: a systemd unit on Linux, a Windows service by its service name (not the display name, e.g. MSSQL$SQLEXPRESS) on Windows, where the services that depend on it and were running are started again. The service list gives the exact name. ${MODE_NOTE} You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        serviceName: { type: "string", description: "Service name" },
        reason: { type: "string", description: "Restart reason" },
      },
      required: ["serviceName", "reason"],
    },
    riskLevel: "medium",
    kind: "change",
    actionType: "restart_service",
    permissions: ["server:ssh", "command:create"],
    target: "server",
    windows: true,
    actionName: "Restart service",
  },
  {
    name: "modify_config",
    description: `Replace the WHOLE content of a configuration file on a Linux server (or create a new file). Prefer a targeted patch for a change to part of an existing file. ${MODE_NOTE} The backend shows the person a diff against the current file (never to you), writes the file atomically and keeps a verified backup that can be rolled back in one click. Never copy a redaction placeholder ([REDACTED], [REDACTED_TOKEN], ...) from something you read into content: file reads mask secrets, and writing the placeholder back would overwrite the real secret; such content is refused. Content with far fewer lines than the existing file is refused unless allowTruncation is true (file reads return pages: make sure you have read all of it). Credential stores, system password/sudo files, pseudo-filesystems and the platform's backup directory are refused; credential-shaped files (.env, *.pem, *.key, ...) always need the person's explicit critical acknowledgement and are written with mode 0600. Not available on Windows servers. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        configPath: { type: "string", description: "Absolute config file path (no symlinked directories)" },
        content: { type: "string", description: "The complete new file content (no redaction placeholders)" },
        allowTruncation: { type: "boolean", description: "Set true only when the file is really meant to lose more than half of its lines" },
        reason: { type: "string", description: "Modification reason" },
      },
      required: ["configPath", "content", "reason"],
    },
    riskLevel: "medium",
    ...CONFIG_CHANGE,
    actionName: "Modify config file",
  },
  {
    name: "patch_config",
    description: `Change part of an existing configuration file on a Linux server with targeted replacements, applied on the server against the real file: you never have to reproduce the rest of the file or any secret in it. ${MODE_NOTE} Each edit replaces oldText, which must occur EXACTLY ONCE in the file (include enough surrounding text to be unique, copied exactly including whitespace), with newText; edits apply in order, all or none. oldText and newText must not contain a redaction placeholder ([REDACTED], ...): anchor on text that is not a masked secret; to set a new secret value, anchor on the key and the text around the masked value's line that you can see. The person reviews the replacements as a diff, the file is written atomically and a verified backup is kept for one-click rollback. The path rules for a whole-file change apply. Not available on Windows servers.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        configPath: { type: "string", description: "Absolute path of the existing config file" },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: MAX_CONFIG_PATCH_EDITS,
          description: "Ordered replacements; each oldText must match exactly once",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string", description: "Exact text to replace (must occur exactly once)" },
              newText: { type: "string", description: "Replacement text (empty string deletes oldText)" },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
        },
        reason: { type: "string", description: "Modification reason" },
      },
      required: ["configPath", "edits", "reason"],
    },
    riskLevel: "medium",
    ...CONFIG_CHANGE,
    actionName: "Patch config file",
  },
  {
    name: "deploy_docker",
    description: `Deploy a Docker container on the server (docker run -d). ${MODE_NOTE} You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
        imageName: { type: "string", description: "Docker image name" },
        containerName: { type: "string", description: "Container name" },
        ports: { type: "string", description: "Port mapping, e.g. 80:8080" },
        envVars: { type: "string", description: "Environment variables, JSON format" },
        reason: { type: "string", description: "Deployment reason" },
      },
      required: ["imageName", "containerName", "reason"],
    },
    // A floor, not a verdict: the built `docker run` command is classified like any other.
    riskLevel: "medium",
    kind: "change",
    actionType: "deploy_docker",
    permissions: ["server:ssh", "command:create"],
    target: "server",
    actionName: "Deploy Docker container",
  },
  // === 跨模块安全查询（自动批准） ===
  ...PLATFORM_RECORD_TOOLS,
  // The file tools run find/grep/tail on any absolute path of the server as its SSH user, nothing like the storage
  // nodes storage:read scopes: they need what read_logs needs.
  {
    name: "list_files",
    description: "List files and directories on a server. The path must be absolute and cannot contain traversal segments.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string", description: "Absolute directory path" } }, required: ["path"] },
    riskLevel: "low", kind: "read", actionType: "list_files", permissions: ["server:ssh"], target: "server", actionName: "List files",
  },
  {
    name: "search_file_contents",
    description: "Search text content under a server directory using a literal query. Results are capped for safety.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string" }, query: { type: "string" }, filePattern: { type: "string" } }, required: ["path", "query"] },
    riskLevel: "low", kind: "read", actionType: "search_files", permissions: ["server:ssh"], target: "server", actionName: "Search file contents",
  },
  {
    name: "read_file",
    description: `Read a text file on a server in pages. By default it returns the file from line 1; pass startLine (and optionally limit) to read a later page, or tail to read the last N lines instead. One call returns at most ${MAX_READ_FILE_LINES} lines and a bounded number of characters. The result always says what you got: totalLines, returnedRange {startLine, endLine}, truncated (true whenever the content is not the whole file), and nextStartLine when more follows. Never assume you have the whole file while truncated is true. Recognizable secrets are masked ([REDACTED]); never write those placeholders back into a file.`,
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string" },
        serverQuery: { type: "string" },
        filePath: { type: "string", description: "Absolute file path" },
        startLine: { type: "integer", minimum: 1, maximum: 100000000, description: "First line to return (1-based, default 1)" },
        limit: { type: "integer", minimum: 1, maximum: MAX_READ_FILE_LINES, description: `Lines to return at most (default ${MAX_READ_FILE_LINES})` },
        tail: { type: "integer", minimum: 1, maximum: MAX_READ_FILE_LINES, description: "Return the last N lines instead (do not combine with startLine)" },
      },
      required: ["filePath"],
    },
    riskLevel: "low", kind: "read", actionType: "read_file", permissions: ["server:ssh"], target: "server", actionName: "Read file",
  },
  {
    name: "get_docker_logs",
    description: "Read recent Docker container logs from a server.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, containerId: { type: "string" }, tail: { type: "number" } }, required: ["containerId"] },
    riskLevel: "low", kind: "read", actionType: "get_docker_logs", permissions: ["server:ssh"], target: "server", actionName: "Read Docker logs",
  },

  {
    name: "search_knowledge",
    description: "Search the organization's knowledge base / runbooks (RAG). Use when the user asks about internal procedures, architecture notes, SOPs, or previously stored operational knowledge. Returns relevant document excerpts with titles.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language search query" },
        knowledgeBaseId: { type: "string", description: "Optional knowledge base id to scope search" },
        limit: { type: "integer", minimum: 1, maximum: 8, description: "Max excerpts, default 5, max 8" },
      },
      required: ["query"],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "search_knowledge",
    permissions: ["ai:chat"],
    target: "platform",
    actionName: "Search knowledge base",
  },
  {
    name: "rollback_config",
    description: "Restore a configuration file from the backup a completed modify_config change kept. Created from the page only.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string" },
        configPath: { type: "string" },
        backupId: { type: "string" },
        expectedAfterSha256: { type: "string" },
        force: { type: "boolean" },
        rollbackOf: { type: "string" },
        reason: { type: "string" },
      },
      required: ["serverId", "configPath", "backupId", "rollbackOf"],
      additionalProperties: false,
    },
    riskLevel: "medium",
    kind: "page_only",
    actionType: "rollback_config",
    permissions: ["server:ssh", "command:create"],
    target: "server",
    actionName: "Roll back config file",
  },
];

/**
 * What a token may use in the assistant's routes besides ai:chat: every permission a tool names, and what deciding a card,
 * running it and showing a playbook's steps take. Platform-only ones among them (backup:read) are never a token's.
 */
export const HOSTED_CHAT_TOKEN_PERMISSIONS: Permission[] = [...new Set<Permission>([
  ...HOSTED_TOOLS.flatMap((tool) => tool.permissions),
  "ai:action:approve", "command:approve", "command:execute", "playbook:read",
])];

// ── 工具查找 ──────────────────────────────────────────────

/** A tool the model may call by name: page-only actions are never resolved from a tool call. */
export function getToolByName(name: string): HostedTool | undefined {
  return HOSTED_TOOLS.find((t) => t.name === name && t.kind !== "page_only");
}

/** Any hosted action definition by its action type, including page-only ones. */
export function getToolByActionType(actionType: string): HostedTool | undefined {
  return HOSTED_TOOLS.find((t) => t.actionType === actionType);
}

// ── OpenAI Function Calling 格式 ──────────────────────────

/** Plan-only conversations may inspect and propose automations, never mutate directly. */
export function toolAvailableInMode(tool: HostedTool, mode: AiAutomationMode = "ASSISTED"): boolean {
  return mode !== "PLAN_ONLY" || tool.kind === "read" || tool.actionType === "create_automation_task";
}

/** Filter individual actions before grouping so a readable group never advertises a forbidden change. */
export function getOpenAIToolsFormat(
  mode: AiAutomationMode = "ASSISTED",
  allow?: (tool: HostedTool) => boolean,
): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  const allowed = HOSTED_TOOLS.filter((tool) =>
    tool.kind !== "page_only" && toolAvailableInMode(tool, mode) && (!allow || allow(tool)));
  return groupTools(allowed).map(({ name, description, parameters }) => ({
    type: "function",
    function: { name, description, parameters },
  }));
}
