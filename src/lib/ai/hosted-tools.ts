/**
 * AI 托管工具定义（Function Calling）
 *
 * 安全操作（autoApproved=true）直接执行
 * 变更操作是否直接执行取决于会话的执行模式与审批策略（见 execution-mode.ts）
 *
 * Tool descriptions are mode-neutral: what auto-runs and what waits for a person is told to the model once, in the
 * per-mode system prompt (chat-orchestrator.ts), not repeated (wrongly, in Auto / Full auto) on every tool.
 */

import type { AiAutomationMode } from "@prisma/client";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

// ── 工具类型定义 ──────────────────────────────────────────────

export type RiskLevel = "low" | "medium" | "high" | "critical";
export type HostedActionType =
  | "list_servers"
  | "get_status"
  | "read_logs"
  | "list_docker_containers"
  | "check_service_status"
  | "execute_command"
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
  | "rollback_config";

export interface HostedTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
  riskLevel: RiskLevel;
  autoApproved: boolean; // true = 安全操作，直接执行
  actionType: HostedActionType; // 对应 AiHostedAction.actionType
  actionName: string; // 人类可读名称
  /**
   * Never offered to (or callable by) the model: the action is created by the page itself, e.g. the one-click
   * config rollback, and then follows the same confirmation, policy and approval path as every other action.
   */
  internal?: boolean;
}

/** Most targets one AI `execute_command` may name in `serverIds`. */
export const MAX_AI_COMMAND_TARGETS = 20;
/** Default parallelism of a multi-target AI command after its canary. */
export const DEFAULT_AI_ROLLOUT_CONCURRENCY = 2;
/** Most targeted replacements one `patch_config` call may carry. */
export const MAX_CONFIG_PATCH_EDITS = 20;
/** Lines one `read_file` call returns at most. */
export const MAX_READ_FILE_LINES = 1000;

/** Said once on every tool that changes something: the mode decides, the result reports. */
const MODE_NOTE = "Changes the server: whether it runs at once or first waits for the user's confirmation or a reviewer depends on the conversation's execution mode and the approval policy (see the system prompt); the tool result says which happened.";

// ── 工具列表 ──────────────────────────────────────────────

export const HOSTED_TOOLS: HostedTool[] = [
  {
    name: "list_servers",
    description: "List servers that the current user can bind/operate. When the user says 'bind a server' or 'operate on a server' (or calls it a VPS or a node) but does not provide a serverId, call this tool first to get the id, name, and IP. Does not return passwords, keys, or connection credentials; this tool does not require serverId/serverQuery.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "list_servers",
    actionName: "List bindable servers",
  },
  // === 安全操作（自动批准） ===
  {
    name: "get_server_status",
    description: "Get the server's running status, including CPU, memory, disk usage, and uptime. Works on Linux servers and on Agent-managed Windows servers (a fixed PowerShell summary). You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a server from natural language" },
      },
      required: [],
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "get_status",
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
    autoApproved: true,
    actionType: "read_logs",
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
    autoApproved: true,
    actionType: "list_docker_containers",
    actionName: "List Docker containers",
  },
  {
    name: "check_service_status",
    description: "Check the running status of a service on the server: a systemd (or the server's init system) service on Linux, a Windows service (by its service name, e.g. W3SVC, wuauserv) on Agent-managed Windows servers. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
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
    autoApproved: true,
    actionType: "check_service_status",
    actionName: "Check service status",
  },

  // === 中等风险操作（需审批） ===
  {
    name: "execute_command",
    description: `Execute a specified shell command on one server, or the same command on several servers of one customer as a rolling run. ${MODE_NOTE} For one server pass serverId (or serverQuery to let the backend resolve a server name/IP/keyword). For several pass serverIds instead (1-20 ids, in the order they should run, all of one customer and all Linux or all Agent-managed Windows): the first server runs alone as a canary by default, and a failure stops the rest by default. On Windows servers the command runs exactly as written under cmd.exe, as one line without line breaks; write PowerShell as powershell.exe -NoProfile -Command followed by the quoted script, its statements separated by semicolons.`,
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
    autoApproved: false,
    actionType: "execute_command",
    actionName: "Execute command",
  },
  {
    name: "restart_service",
    description: `Restart a service on the server: a systemd unit on Linux, a Windows service by its service name (not the display name, e.g. MSSQL$SQLEXPRESS) on Windows, where the services that depend on it and were running are started again. ${MODE_NOTE} You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.`,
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
    autoApproved: false,
    actionType: "restart_service",
    actionName: "Restart service",
  },
  {
    name: "modify_config",
    description: `Replace the WHOLE content of a configuration file on a Linux server (or create a new file). Prefer patch_config for a change to part of an existing file. ${MODE_NOTE} The backend shows the person a diff against the current file (never to you), writes the file atomically and keeps a verified backup that can be rolled back in one click. Never copy a redaction placeholder ([REDACTED], [REDACTED_TOKEN], ...) from something you read into content: file reads mask secrets, and writing the placeholder back would overwrite the real secret; such content is refused. Content with far fewer lines than the existing file is refused unless allowTruncation is true (read_file returns files in pages: make sure you have read all of it). Credential stores, system password/sudo files, pseudo-filesystems and the platform's backup directory are refused; credential-shaped files (.env, *.pem, *.key, ...) always need the person's explicit critical acknowledgement and are written with mode 0600. Not available on Windows servers. You may pass serverId; if the user only provided a server name/IP/keyword, pass serverQuery to let the backend resolve and bind.`,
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
    autoApproved: false,
    actionType: "modify_config",
    actionName: "Modify config file",
  },
  {
    name: "patch_config",
    description: `Change part of an existing configuration file on a Linux server with targeted replacements, applied on the server against the real file: you never have to reproduce the rest of the file or any secret in it. ${MODE_NOTE} Each edit replaces oldText, which must occur EXACTLY ONCE in the file (include enough surrounding text to be unique, copied exactly including whitespace), with newText; edits apply in order, all or none. oldText and newText must not contain a redaction placeholder ([REDACTED], ...): anchor on text that is not a masked secret; to set a new secret value, anchor on the key and the text around the masked value's line that you can see. The person reviews the replacements as a diff, the file is written atomically and a verified backup is kept for one-click rollback. The same path rules as modify_config apply. Not available on Windows servers.`,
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
    autoApproved: false,
    // The same action as a whole-file change (preview, backup, rollback, audit evidence): only how the new content
    // is produced differs (`params.edits` instead of `params.content`).
    actionType: "modify_config",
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
    autoApproved: false,
    actionType: "deploy_docker",
    actionName: "Deploy Docker container",
  },
  // === 跨模块安全查询（自动批准） ===
  {
    name: "list_backups",
    description: "List backup records in the system, including the type, status, and creation time of database backups, file backups, and full backups.",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", description: "Optional: filter by type DATABASE/FILES/FULL" },
        status: { type: "string", description: "Optional: filter by status COMPLETED/FAILED/PENDING" },
      },
      required: [],
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "list_backups",
    actionName: "List backup records",
  },
  {
    name: "run_playbook",
    description: "Execute a saved ops Playbook (predefined command sequence). Always shown to the user as a confirmation card first, in every execution mode. You may pass playbookId or playbookName to look it up in the backend.",
    parameters: {
      type: "object",
      properties: {
        playbookId: { type: "string", description: "Playbook ID" },
        playbookName: { type: "string", description: "Optional: look up Playbook by its exact name (the Playbook's own saved targets are used)" },
      },
      required: [],
    },
    riskLevel: "medium",
    autoApproved: false,
    actionType: "run_playbook",
    actionName: "Execute Playbook",
  },
  {
    name: "query_traffic",
    description: "Query the network traffic overview of the servers the user can see: the average inbound and outbound rate over the period (bytes per second, averaged over every sample of every interface), the number of samples and the latest sample. Not specific to any server; it does not return byte totals.",
    parameters: {
      type: "object",
      properties: {
        period: { type: "string", description: "Query period: today/7d/30d, default today" },
      },
      required: [],
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "query_traffic",
    actionName: "Query traffic data",
  },
  {
    name: "list_scheduled_tasks",
    description: "List scheduled tasks and their current state. This is read-only and never changes a schedule.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "list_scheduled_tasks",
    actionName: "List scheduled tasks",
  },
  {
    name: "manage_cron",
    description: "Pause or resume an existing scheduled task. This changes schedule state and is always shown to the user as a confirmation card first, in every execution mode.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "Action type: pause/resume", enum: ["pause", "resume"] },
        taskId: { type: "string", description: "Scheduled task ID" },
      },
      required: ["action", "taskId"],
      additionalProperties: false,
    },
    riskLevel: "medium",
    autoApproved: false,
    actionType: "manage_cron",
    actionName: "Manage scheduled tasks",
  },
  {
    name: "list_command_templates",
    description: "List built-in and team command templates available to the current user. Call this before proposing a common operation so the proposal can reuse a reviewed template instead of inventing a command.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional name, description, or tag filter" },
      },
      additionalProperties: false,
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "list_command_templates",
    actionName: "List command templates",
  },
  {
    name: "create_automation_task",
    description: "Propose a generic multi-server automation from a reviewed command template or an explicit command. In every execution mode the user must confirm the fully rendered command, plan, target scope, schedule, verification and rollback before anything is created. Supports immediate, one-time, and daily execution. Compute runAt / dailyTime from the current date and time given in the system prompt.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short task name" },
        plan: { type: "string", description: "Detailed implementation and risk plan shown before confirmation" },
        reason: { type: "string", description: "Business reason for the operation, at most 500 characters" },
        executionMode: { type: "string", enum: ["now", "once", "daily"], description: "Run immediately, once at runAt, or every day at dailyTime" },
        targetScope: { type: "string", enum: ["all", "selected"], description: "All enabled visible servers or selected server IDs" },
        serverIds: { type: "array", items: { type: "string" }, description: "Required when targetScope is selected" },
        templateId: { type: "string", description: "Preferred command template ID from list_command_templates" },
        templateName: { type: "string", description: "Template name lookup fallback" },
        variables: { type: "object", additionalProperties: { type: "string" }, description: "Values for template {{variables}}" },
        command: { type: "string", description: "Explicit command only when no suitable template exists" },
        verificationCommand: { type: "string", description: "Optional read-only command used by the operator to verify success" },
        rollbackCommand: { type: "string", description: "Optional recovery command shown with the plan" },
        // The zone is this installation's (APP_TIME_ZONE), which schedules are evaluated in: the text named
        // Asia/Shanghai on every installation, so elsewhere the model converted the user's time to the wrong zone.
        runAt: { type: "string", description: `Future time when executionMode is once: ISO-8601 with a UTC offset (for example 2026-12-01T03:00:00+08:00); a time without an offset is read as ${APP_TIME_ZONE} wall-clock time` },
        dailyTime: { type: "string", description: `${APP_TIME_ZONE} (the application time zone) wall-clock time in HH:mm format when executionMode is daily` },
        approvalMode: { type: "string", enum: ["approve_once", "every_run"], description: "approve_once allows unattended runs after this confirmation and requires command approval permission; every_run creates an approval request on every run" },
      },
      required: ["name", "plan", "reason", "executionMode", "targetScope", "approvalMode"],
      additionalProperties: false,
    },
    // A floor: the card's risk is derived from the command it would run (hosted-service.ts). `df -h` on a
    // schedule used to carry the same red critical warning as `rm -rf`.
    riskLevel: "medium",
    autoApproved: false,
    actionType: "create_automation_task",
    actionName: "Create automation task",
  },
  {
    name: "list_files",
    description: "List files and directories on a server. The path must be absolute and cannot contain traversal segments.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string", description: "Absolute directory path" } }, required: ["path"] },
    riskLevel: "low", autoApproved: true, actionType: "list_files", actionName: "List files",
  },
  {
    name: "search_file_contents",
    description: "Search text content under a server directory using a literal query. Results are capped for safety.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string" }, query: { type: "string" }, filePattern: { type: "string" } }, required: ["path", "query"] },
    riskLevel: "low", autoApproved: true, actionType: "search_files", actionName: "Search file contents",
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
    riskLevel: "low", autoApproved: true, actionType: "read_file", actionName: "Read file",
  },
  {
    name: "get_docker_logs",
    description: "Read recent Docker container logs from a server.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, containerId: { type: "string" }, tail: { type: "number" } }, required: ["containerId"] },
    riskLevel: "low", autoApproved: true, actionType: "get_docker_logs", actionName: "Read Docker logs",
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
    autoApproved: true,
    actionType: "search_knowledge",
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
    autoApproved: false,
    actionType: "rollback_config",
    actionName: "Roll back config file",
    internal: true,
  },
];

// ── 工具查找 ──────────────────────────────────────────────

/** A tool the model may call by name: page-only (internal) actions are never resolved from a tool call. */
export function getToolByName(name: string): HostedTool | undefined {
  return HOSTED_TOOLS.find((t) => t.name === name && !t.internal);
}

/** Any hosted action definition by its action type, including page-only ones. */
export function getToolByActionType(actionType: string): HostedTool | undefined {
  return HOSTED_TOOLS.find((t) => t.actionType === actionType);
}

// ── OpenAI Function Calling 格式 ──────────────────────────

/** Plan-only conversations may inspect and propose automations, never mutate directly. */
export function toolAvailableInMode(tool: HostedTool, mode: AiAutomationMode = "ASSISTED"): boolean {
  return mode !== "PLAN_ONLY" || tool.autoApproved || tool.actionType === "create_automation_task";
}

function toolsForMode(mode: AiAutomationMode = "ASSISTED") {
  return HOSTED_TOOLS.filter((tool) => !tool.internal && toolAvailableInMode(tool, mode));
}

export function getOpenAIToolsFormat(
  mode: AiAutomationMode = "ASSISTED",
  allow?: (tool: HostedTool) => boolean,
): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return toolsForMode(mode).filter((tool) => !allow || allow(tool)).map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

// ── Anthropic Tool Use 格式 ────────────────────────────────

