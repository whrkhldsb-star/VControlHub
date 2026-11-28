/**
 * AI 托管工具定义（Function Calling）
 *
 * 安全操作（autoApproved=true）直接执行
 * 危险操作需要审批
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

// ── 工具列表 ──────────────────────────────────────────────

export const HOSTED_TOOLS: HostedTool[] = [
  {
    name: "list_servers",
    description: "List VPS targets that the current user can bind/operate. When the user says 'bind VPS' or 'operate on a VPS' but does not provide a serverId, call this tool first to get the id, name, and IP. Does not return passwords, keys, or connection credentials; this tool does not require serverId/serverQuery.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    riskLevel: "low",
    autoApproved: true,
    actionType: "list_servers",
    actionName: "List bindable VPS",
  },
  // === 安全操作（自动批准） ===
  {
    name: "get_server_status",
    description: "Get the server's running status, including CPU, memory, disk usage, and uptime. Works on Linux servers and on Agent-managed Windows servers (a fixed PowerShell summary). You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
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
    description: "Read log file contents on the server, supports tail line count and keyword filtering. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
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
    description: "List Docker containers on the server and their status. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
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
    description: "Check the running status of a service on the server: a systemd (or the server's init system) service on Linux, a Windows service (by its service name, e.g. W3SVC, wuauserv) on Agent-managed Windows servers. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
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
    description: "Execute a specified shell command on one server, or the same command on several servers of one customer as a rolling run. Dangerous operation; requires user confirmation and creating a command request to enter the approval workflow. For one server pass serverId (or serverQuery to let the backend resolve a VPS name/IP/keyword). For several pass serverIds instead (1-20 ids, in the order they should run, all of one customer and all Linux or all Agent-managed Windows): the first server runs alone as a canary by default, and a failure stops the rest by default. On Windows servers the command runs exactly as written under cmd.exe; write PowerShell as powershell.exe -NoProfile -Command followed by the quoted script.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID (single target; do not combine with serverIds)" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language (single target)" },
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
    description: "Restart a systemd service on the server. Requires user confirmation and creating a command request to enter the approval workflow. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
        serviceName: { type: "string", description: "Service name" },
        reason: { type: "string", description: "Restart reason" },
      },
      required: ["serviceName", "reason"],
    },
    riskLevel: "high",
    autoApproved: false,
    actionType: "restart_service",
    actionName: "Restart service",
  },
  {
    name: "modify_config",
    description: "Replace the whole content of a configuration file on a Linux server. The backend shows the person a diff against the current file (never to you), writes the file atomically and keeps a verified backup that can be rolled back in one click. Requires user confirmation and creating a command request to enter the approval workflow. Credential stores, system password/sudo files, pseudo-filesystems and the platform's backup directory are refused; credential-shaped files (.env, *.pem, *.key, ...) need an explicit critical acknowledgement and are written with mode 0600. Not available on Windows servers. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
        configPath: { type: "string", description: "Absolute config file path (no symlinked directories)" },
        content: { type: "string", description: "The complete new file content" },
        reason: { type: "string", description: "Modification reason" },
      },
      required: ["configPath", "content", "reason"],
    },
    riskLevel: "high",
    autoApproved: false,
    actionType: "modify_config",
    actionName: "Modify config file",
  },
  {
    name: "deploy_docker",
    description: "Deploy a Docker container on the server. Requires user confirmation and creating a command request to enter the approval workflow. You may pass serverId; if the user only provided a VPS name/IP/keyword, pass serverQuery to let the backend resolve and bind.",
    parameters: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Server ID" },
        serverQuery: { type: "string", description: "Optional: server name/IP/notes keyword, used to bind a VPS from natural language" },
        imageName: { type: "string", description: "Docker image name" },
        containerName: { type: "string", description: "Container name" },
        ports: { type: "string", description: "Port mapping, e.g. 80:8080" },
        envVars: { type: "string", description: "Environment variables, JSON format" },
        reason: { type: "string", description: "Deployment reason" },
      },
      required: ["imageName", "containerName", "reason"],
    },
    riskLevel: "critical",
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
    description: "Execute a saved ops Playbook (predefined command sequence). Requires user confirmation of the playbook ID to execute. You may pass playbookId or playbookName to look it up in the backend.",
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
    description: "Pause or resume an existing scheduled task. This changes schedule state and always requires explicit user confirmation.",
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
    description: "Propose a generic multi-server automation from a reviewed command template or an explicit command. The user must confirm the fully rendered command, plan, target scope, schedule, verification and rollback before anything is created. Supports immediate, one-time, and daily execution.",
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
    riskLevel: "critical",
    autoApproved: false,
    actionType: "create_automation_task",
    actionName: "Create automation task",
  },
  {
    name: "list_files",
    description: "List files and directories on a VPS. The path must be absolute and cannot contain traversal segments.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string", description: "Absolute directory path" } }, required: ["path"] },
    riskLevel: "low", autoApproved: true, actionType: "list_files", actionName: "List files",
  },
  {
    name: "search_file_contents",
    description: "Search text content under a VPS directory using a literal query. Results are capped for safety.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, path: { type: "string" }, query: { type: "string" }, filePattern: { type: "string" } }, required: ["path", "query"] },
    riskLevel: "low", autoApproved: true, actionType: "search_files", actionName: "Search file contents",
  },
  {
    name: "read_file",
    description: "Read the tail of a text file on a VPS. Output is capped at 1000 lines.",
    parameters: { type: "object", properties: { serverId: { type: "string" }, serverQuery: { type: "string" }, filePath: { type: "string" }, tail: { type: "number" } }, required: ["filePath"] },
    riskLevel: "low", autoApproved: true, actionType: "read_file", actionName: "Read file",
  },
  {
    name: "get_docker_logs",
    description: "Read recent Docker container logs from a VPS.",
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
    riskLevel: "high",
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

/** The action type behind a tool name, for permission checks at the call site. */
export function hostedToolActionType(name: string): HostedActionType | null {
  return getToolByName(name)?.actionType ?? null;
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

