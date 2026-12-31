/**
 * The assistant's tools for the platform's own records rather than one server: backups, playbooks, traffic, scheduled
 * tasks, command templates and automation proposals. They stand in `HOSTED_TOOLS` where this list is spread.
 */
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import type { HostedTool } from "./hosted-tools";

export const RECENT_TASK_STATUSES = ["pending", "running", "completed", "failed", "rejected", "cancelled", "paused"] as const;

export const PLATFORM_RECORD_TOOLS: HostedTool[] = [
  {
    name: "list_recent_tasks",
    description: "Find recent command, scheduled run, deployment and Hub backup activity among the latest 50 visible tasks. The commandRequestId identifies a command whose current result you can request.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: RECENT_TASK_STATUSES },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Number of tasks to return, default 20" },
      },
      additionalProperties: false,
    },
    riskLevel: "low",
    kind: "read",
    actionType: "list_recent_tasks",
    permissions: ["task:read"],
    target: "platform",
    anyCustomer: true,
    discloses: "read",
    actionName: "List recent tasks",
  },
  {
    name: "get_command_result",
    description: "Get the current state and masked output of a command request by id. Check waitingForApproval and status before deciding whether further work is needed. Output may be hidden or truncated.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Command request id" } },
      required: ["id"],
      additionalProperties: false,
    },
    riskLevel: "low",
    kind: "read",
    actionType: "get_command_result",
    permissions: ["command:read"],
    target: "platform",
    anyCustomer: true,
    actionName: "Read command result",
  },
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
    kind: "read",
    actionType: "list_backups",
    permissions: ["backup:read"],
    target: "platform",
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
    kind: "always_confirm",
    actionType: "run_playbook",
    permissions: ["playbook:run"],
    target: "platform",
    anyCustomer: true,
    actionName: "Execute Playbook",
  },
  {
    name: "query_traffic",
    description: "Query the network traffic overview of the servers the user can see: the average inbound and outbound rate over the period (bytes per second, averaged over every sample of every interface), the number of samples and the latest sample. Not specific to any server; it does not return byte totals.",
    parameters: {
      type: "object",
      properties: {
        period: { type: "string", description: "Calendar days in the platform time zone: today (default), 7d or 30d. Use 24h for the last 24 hours." },
      },
      required: [],
    },
    riskLevel: "low",
    kind: "read",
    actionType: "query_traffic",
    permissions: ["health:read"],
    target: "platform",
    discloses: "read",
    anyCustomer: true,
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
    kind: "read",
    actionType: "list_scheduled_tasks",
    permissions: ["command:read"],
    target: "platform",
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
    kind: "always_confirm",
    actionType: "manage_cron",
    permissions: ["command:create"],
    target: "platform",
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
    kind: "read",
    actionType: "list_command_templates",
    permissions: ["command:read"],
    target: "platform",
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
        templateId: { type: "string", description: "Preferred command template ID from the command template list" },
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
    kind: "always_confirm",
    actionType: "create_automation_task",
    permissions: ["command:create", "server:ssh"],
    target: "platform",
    actionName: "Create automation task",
  },
];
