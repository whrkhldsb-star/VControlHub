import type { ConfigChangeReceipt, ConfigPreview, HostedAction, HostedActionStatus, Message, ToolApprovalNeeded } from "./ai-types";

const SHA256_HEX = /^[0-9a-f]{64}$/;

function hexOrNull(value: unknown): string | null {
  return typeof value === "string" && SHA256_HEX.test(value) ? value : null;
}

/** The page-only diff preview a `modify_config` card carries in its params (null on older cards). */
export function configPreviewOf(params: Record<string, unknown>): ConfigPreview | null {
  const raw = params.configPreview;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const preview = raw as Record<string, unknown>;
  const statuses = ["diff", "new_file", "unchanged", "protected", "binary", "unavailable"] as const;
  const status = statuses.find((entry) => entry === preview.status);
  if (!status || typeof preview.path !== "string") return null;
  return {
    v: 1,
    status,
    path: preview.path,
    protected: preview.protected === true,
    beforeSha256: hexOrNull(preview.beforeSha256),
    afterSha256: hexOrNull(preview.afterSha256) ?? "",
    diff: typeof preview.diff === "string" ? preview.diff : null,
    truncated: preview.truncated === true,
    added: typeof preview.added === "number" ? preview.added : 0,
    removed: typeof preview.removed === "number" ? preview.removed : 0,
    notice: typeof preview.notice === "string" ? preview.notice : null,
    ...(preview.mode === "patch" ? { mode: "patch" as const } : {}),
    ...(secretChangeOf(preview.secretChange) ? { secretChange: secretChangeOf(preview.secretChange) } : {}),
    ...(typeof preview.beforeLines === "number" ? { beforeLines: preview.beforeLines } : {}),
    ...(typeof preview.afterLines === "number" ? { afterLines: preview.afterLines } : {}),
  };
}

/** The secret-bearing lines a config change touches, when the preview recorded any. */
function secretChangeOf(raw: unknown): { modified: number; lines: number[]; added: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const modified = typeof record.modified === "number" && record.modified > 0 ? record.modified : 0;
  const added = typeof record.added === "number" && record.added > 0 ? record.added : 0;
  if (modified === 0 && added === 0) return null;
  const lines = Array.isArray(record.lines) ? record.lines.filter((line): line is number => typeof line === "number") : [];
  return { modified, lines, added };
}

/** The replacements of a `patch_config` card (`params.edits`), as text. */
export function configPatchEditsOf(params: Record<string, unknown>): Array<{ oldText: string; newText: string }> {
  if (!Array.isArray(params.edits)) return [];
  return params.edits.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { oldText, newText } = entry as Record<string, unknown>;
    return typeof oldText === "string" && typeof newText === "string" ? [{ oldText, newText }] : [];
  });
}

/** The `configChange` receipt of a completed `modify_config` (null when it kept none). */
export function configChangeOf(result: string | null | undefined): ConfigChangeReceipt | null {
  if (!result) return null;
  try {
    const parsed: unknown = JSON.parse(result);
    const change = parsed && typeof parsed === "object" ? (parsed as { configChange?: unknown }).configChange : null;
    if (!change || typeof change !== "object" || Array.isArray(change)) return null;
    const record = change as Record<string, unknown>;
    if (typeof record.path !== "string") return null;
    return {
      v: 1,
      path: record.path,
      protected: record.protected === true,
      beforeSha256: hexOrNull(record.beforeSha256),
      afterSha256: hexOrNull(record.afterSha256),
      backupId: typeof record.backupId === "string" && record.backupId ? record.backupId : null,
      status: typeof record.status === "string" ? record.status : null,
    };
  } catch {
    return null;
  }
}

/** A completed config change whose backup a one-click rollback can restore. */
export function canRollbackConfig(action: { actionType?: string; status?: string | null; result?: string | null }): boolean {
  if (action.actionType !== "modify_config" || action.status !== "COMPLETED") return false;
  const change = configChangeOf(action.result);
  return Boolean(change?.backupId && change.status === "applied");
}

/** The `modify_config` a `rollback_config` card restores (`params.rollbackOf`). */
export function rollbackSourceOf(action: { actionType: string; params: string }): string | null {
  if (action.actionType !== "rollback_config") return null;
  try {
    const parsed: unknown = JSON.parse(action.params);
    const source = parsed && typeof parsed === "object" ? (parsed as { rollbackOf?: unknown }).rollbackOf : null;
    return typeof source === "string" && source ? source : null;
  } catch {
    return null;
  }
}

export type MultiTargetSummary = {
  targets: Array<{ id: string; name: string; host: string }>;
  canaryFirst: boolean;
  maxConcurrency: number;
  stopOnFailure: boolean;
};

/** The ordered targets and rollout of a multi-server `execute_command` card (null for one server). */
export function multiTargetSummary(params: Record<string, unknown>): MultiTargetSummary | null {
  if (!Array.isArray(params.serverIds) || params.serverIds.length === 0) return null;
  const snapshots = Array.isArray(params.serverSnapshots) ? params.serverSnapshots : [];
  const byId = new Map<string, { id: string; name: string; host: string }>();
  for (const entry of snapshots) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.id === "string") {
      byId.set(record.id, {
        id: record.id,
        name: typeof record.name === "string" ? record.name : record.id,
        host: typeof record.host === "string" ? record.host : "",
      });
    }
  }
  const targets = params.serverIds
    .filter((id): id is string => typeof id === "string")
    .map((id) => byId.get(id) ?? { id, name: id, host: "" });
  return {
    targets,
    canaryFirst: params.canaryFirst === true,
    maxConcurrency: typeof params.maxConcurrency === "number" ? params.maxConcurrency : 2,
    stopOnFailure: params.stopOnFailure === true,
  };
}

function parseParams(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Classifier reason codes as stored (a JSON array) or streamed; anything else is dropped. */
export function parseRiskReasons(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((reason): reason is string => typeof reason === "string" && reason.length > 0);
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      return parseRiskReasons(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  return [];
}

export function pendingApprovalsFromMessages(
  messages: Message[],
): ToolApprovalNeeded[] {
  return messages.flatMap((message) =>
    (message.hostedActions ?? [])
      .filter((action) => action.status === "PENDING_APPROVAL")
      .map((action) => {
        const riskReasons = parseRiskReasons(action.riskReasons);
        const effectiveRisk = action.effectiveRisk || action.riskLevel;
        const params = parseParams(action.params);
        return {
          toolCallId: action.toolCallId ?? action.id,
          actionId: action.id,
          actionName: action.actionName,
          actionType: action.actionType,
          riskLevel: effectiveRisk,
          params,
          // Kept with the card when it was proposed: why Auto / Full auto did not run it by itself.
          ...(typeof params.autoDeclineReason === "string" && params.autoDeclineReason ? { autoDeclineReason: params.autoDeclineReason } : {}),
          server: action.server ? { name: action.server.name, host: action.server.host } : null,
          ...(action.effectiveRisk ? { effectiveRisk: action.effectiveRisk } : {}),
          ...(riskReasons.length > 0 ? { riskReasons } : {}),
          ...(riskReasons.some((reason) => reason.startsWith("critical.")) ? { denylisted: true } : {}),
        };
      }),
  );
}

/**
 * A card that needs the explicit "I understand" acknowledgement: critical risk, a denylisted command, or a
 * critical classifier reason. The server files such a command for peer review unless it was acknowledged.
 */
export function isCriticalApproval(approval: Pick<ToolApprovalNeeded, "riskLevel" | "effectiveRisk" | "riskReasons" | "denylisted">): boolean {
  const risk = (approval.effectiveRisk || approval.riskLevel || "").toLowerCase();
  return risk === "critical"
    || approval.denylisted === true
    || (approval.riskReasons ?? []).some((reason) => reason.startsWith("critical."));
}

export const TERMINAL_ACTION_STATUSES: ReadonlySet<HostedActionStatus> = new Set<HostedActionStatus>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "REJECTED",
]);

export function isTerminalActionStatus(status: string | null | undefined): boolean {
  return Boolean(status) && TERMINAL_ACTION_STATUSES.has(status as HostedActionStatus);
}

/** The CommandRequest behind an action: its own column, or (older cards) the id recorded in its result. */
export function hostedActionCommandRequestId(action: Pick<HostedAction, "commandRequestId" | "result">): string | null {
  if (action.commandRequestId) return action.commandRequestId;
  if (!action.result) return null;
  try {
    const parsed: unknown = JSON.parse(action.result);
    const id = parsed && typeof parsed === "object" ? (parsed as { commandRequestId?: unknown }).commandRequestId : null;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/** Messages the page made up (an optimistic user bubble, a streamed reply, an error bubble): the server has none. */
function isLocalMessage(message: Pick<Message, "id">): boolean {
  return message.id.startsWith("temp-") || message.id.startsWith("stream-");
}

export type ContinuationCandidate = {
  /** The assistant message whose tool calls are waiting for the model. */
  messageId: string;
  actionIds: string[];
  /** Every action is final: POST /continue is accepted. */
  settled: boolean;
};

/**
 * Whether the conversation stopped at an assistant turn whose actions the model has not seen the outcome of —
 * the state POST /api/ai/conversations/[id]/continue resumes from. Only the last saved message counts: once
 * the user wrote again (or the model answered), there is nothing to continue.
 */
export function continuationCandidate(messages: Message[]): ContinuationCandidate | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    // The marker of an aborted stream (a conversation switch, a closed tab) is not an answer: the turn before it
    // is still the one to continue.
    if (message.role === "tool" || isLocalMessage(message) || message.interrupted === true) continue;
    if (message.role !== "assistant") return null;
    const actions = message.hostedActions ?? [];
    if (actions.length === 0) return null;
    return {
      messageId: message.id,
      actionIds: actions.map((action) => action.id),
      settled: actions.every((action) => isTerminalActionStatus(action.status)),
    };
  }
  return null;
}

const COUNTABLE_RESULT_FIELDS = ["servers", "containers", "results", "items", "files", "entries", "logs", "templates", "tasks", "backups", "playbooks", "matches", "lines"];
const OUTPUT_PREVIEW_CHARS = 1200;

function tail(text: string, chars: number): string {
  return text.length > chars ? `…${text.slice(-chars)}` : text;
}

/**
 * What the live timeline says about a tool call's answer: the stream's `tool_result.data`. Command outcomes
 * carry an exit code and masked output; read tools return data of their own shape, counted where it is a list.
 */
export function summarizeToolData(data: unknown): {
  count?: number;
  exitCode?: number | null;
  error?: string;
  output?: string;
} {
  if (data === null || data === undefined) return {};
  if (typeof data === "string") return data.trim() ? { output: tail(data, OUTPUT_PREVIEW_CHARS) } : {};
  if (Array.isArray(data)) return { count: data.length, ...(data.length > 0 ? { output: tail(JSON.stringify(data, null, 2), OUTPUT_PREVIEW_CHARS) } : {}) };
  if (typeof data !== "object") return { output: String(data) };
  const record = data as Record<string, unknown>;
  const result: { count?: number; exitCode?: number | null; error?: string; output?: string } = {};
  if (typeof record.error === "string" && record.error.trim()) result.error = record.error.trim().slice(0, 500);
  const looksLikeCommand = "exitCode" in record || "stdout" in record || "stderr" in record;
  if (looksLikeCommand) {
    result.exitCode = typeof record.exitCode === "number" ? record.exitCode : null;
    // read_file answers with `content` (a page of the file) in place of stdout.
    const stdout = typeof record.stdout === "string" ? record.stdout : typeof record.content === "string" ? record.content : "";
    const stderr = typeof record.stderr === "string" ? record.stderr : "";
    const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
    if (combined) result.output = tail(combined, OUTPUT_PREVIEW_CHARS);
    return result;
  }
  for (const field of COUNTABLE_RESULT_FIELDS) {
    const value = record[field];
    if (Array.isArray(value)) {
      result.count = value.length;
      break;
    }
  }
  const keys = Object.keys(record).filter((key) => key !== "error");
  if (keys.length > 0) result.output = tail(JSON.stringify(record, null, 2), OUTPUT_PREVIEW_CHARS);
  return result;
}

/** Actions the transcript shows as decided or finished: a streamed card for one of them is out of date. */
export function settledActionIds(messages: Message[]): Set<string> {
  return new Set(
    messages.flatMap((message) =>
      (message.hostedActions ?? []).filter((action) => action.status !== "PENDING_APPROVAL").map((action) => action.id),
    ),
  );
}

export type ApprovalDetail = {
  labelKey: string;
  value: string;
  /** Long or multi-line text (a command, a file's new content) shown in its own box. */
  block?: boolean;
};

function text(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * What a person must see to approve an action: the card used to show only the action's name, its risk and a raw server
 * id, so a command, a file's new content or a playbook was approved unseen (the chat text is whatever the model said,
 * not what will run).
 */
export function approvalDetails(
  actionType: string,
  params: Record<string, unknown>,
  /** Between the names of a list, in the page's language (`common.listSeparator`). */
  listSeparator = ", ",
): ApprovalDetail[] {
  const rows: ApprovalDetail[] = [];
  const add = (labelKey: string, value: string | null, block = false) => {
    if (value === null) return;
    rows.push({ labelKey, value, block });
  };
  switch (actionType) {
    case "execute_command":
      add("aiPage.approvalCommand", text(params, "command"), true);
      break;
    case "restart_service":
      add("aiPage.approvalService", text(params, "serviceName"));
      break;
    case "modify_config": {
      add("aiPage.approvalConfigPath", text(params, "configPath"));
      // With a diff the change is shown as one; the whole new content only when there is nothing to compare.
      const preview = configPreviewOf(params);
      const hasDiff = Boolean(preview && (preview.status === "diff" || preview.status === "new_file" || preview.status === "unchanged"));
      if (!hasDiff) add("aiPage.approvalConfigContent", typeof params.content === "string" ? params.content : null, true);
      // A patch with no diff to show (an older card, a preview that was cut): the replacements themselves.
      const edits = configPatchEditsOf(params);
      if (edits.length > 0 && !preview?.diff) {
        add("aiPage.approvalConfigEdits", edits.map((edit) => [
          ...edit.oldText.split("\n").map((line) => `- ${line}`),
          ...(edit.newText === "" ? [] : edit.newText.split("\n").map((line) => `+ ${line}`)),
        ].join("\n")).join("\n\n"), true);
      }
      break;
    }
    case "rollback_config":
      add("aiPage.approvalConfigPath", text(params, "configPath"));
      add("aiPage.approvalBackupId", text(params, "backupId"));
      break;
    case "deploy_docker": {
      add("aiPage.approvalImage", text(params, "imageName"));
      add("aiPage.approvalContainer", text(params, "containerName"));
      add("aiPage.approvalPorts", text(params, "ports"));
      // Names only: the values are secrets as often as not.
      const envVars = text(params, "envVars");
      if (envVars) {
        try {
          const parsed: unknown = JSON.parse(envVars);
          const names = Array.isArray(parsed) ? [] : parsed && typeof parsed === "object" ? Object.keys(parsed) : [];
          add("aiPage.approvalEnvNames", names.length > 0 ? names.join(listSeparator) : null);
        } catch {
          add("aiPage.approvalEnvNames", null);
        }
      }
      break;
    }
    case "run_playbook":
      if (Array.isArray(params.targetServerIds)) add("aiPage.automationTargets", params.targetServerIds.join(listSeparator));
      add("aiPage.approvalPlaybook", text(params, "playbookName") ?? text(params, "playbookId"));
      break;
    case "manage_cron":
      add("aiPage.approvalTask", text(params, "taskId"));
      add("aiPage.approvalOperation", text(params, "action"));
      break;
    default:
      break;
  }
  add("aiPage.approvalReason", text(params, "reason"));
  return rows;
}

/** Server names listed on an automation card before the rest are counted. */
const AUTOMATION_TARGET_NAMES = 8;

/**
 * When an automation plan runs, on which servers and under which approval, in words. The card showed the raw
 * values ("once", "every_run") and a server count: neither the time of a scheduled run nor the names of its
 * targets, which is what the person is asked to confirm.
 */
export function automationSummary(
  params: Record<string, unknown>,
  t: (key: string, vars?: Record<string, string | number>) => string,
  formatTime: (value: string) => string,
): { execution: string; targets: string; approval: string } {
  const mode = text(params, "executionMode");
  const zone = text(params, "timeZone") ?? "";
  const runAt = text(params, "runAt");
  const dailyTime = text(params, "dailyTime");
  const execution = mode === "now"
    ? t("aiPage.automationSchedule.now")
    : mode === "once" && runAt
      ? t("aiPage.automationSchedule.once", { time: formatTime(runAt), zone })
      : mode === "daily" && dailyTime
        ? t("aiPage.automationSchedule.daily", { time: dailyTime, zone })
        : (mode ?? "-");

  const names = Array.isArray(params.servers)
    ? params.servers.flatMap((server) => {
        const name = server && typeof server === "object" ? (server as { name?: unknown }).name : null;
        return typeof name === "string" && name.trim() ? [name] : [];
      })
    : [];
  const count = Array.isArray(params.serverIds) ? params.serverIds.length : names.length;
  const shown = names.slice(0, AUTOMATION_TARGET_NAMES);
  const targets = shown.length === 0
    ? String(count)
    : count > shown.length
      ? t("aiPage.automationTargetNamesMore", { count, names: shown.join(t("common.listSeparator")), more: count - shown.length })
      : t("aiPage.automationTargetNames", { count, names: shown.join(t("common.listSeparator")) });

  const approvalMode = text(params, "approvalMode");
  const approval = approvalMode === "approve_once"
    ? t("aiPage.automationApproval.approveOnce")
    : approvalMode === "every_run"
      ? t("aiPage.automationApproval.everyRun")
      : (approvalMode ?? "-");
  return { execution, targets, approval };
}

export type ActionResultSummary = {
  /** The command that ran (or the file a config change wrote). */
  command?: string;
  exitCode?: number | null;
  /** How many servers the run covered, when more than one. */
  targets?: number;
  /** How many entries a list-shaped result held. */
  count?: number;
  /** The end of what it printed (already masked by the server). */
  output?: string;
  error?: string;
  /** `read_file`: which lines of how many. */
  range?: { startLine: number; endLine: number; totalLines: number | null; truncated: boolean };
  /** The output was withheld by the server. */
  redacted?: boolean;
};

const RESULT_OUTPUT_PREVIEW_CHARS = 600;

/**
 * What an executed tool call did, in a few facts a person can read: the command, its exit code, the last lines it
 * printed. History showed only the stored result as a collapsed JSON blob (which stays available below it).
 */
export function summarizeActionResult(action: Pick<HostedAction, "actionType" | "params" | "result">): ActionResultSummary | null {
  if (!action.result || action.result === "null") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(action.result);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const basic = summarizeToolData(parsed);
    return basic.count !== undefined || basic.output ? { ...basic, ...(basic.output ? { output: tail(basic.output, RESULT_OUTPUT_PREVIEW_CHARS) } : {}) } : null;
  }
  const record = parsed as Record<string, unknown>;
  const params = parseParams(action.params);
  const summary: ActionResultSummary = {};
  const command = typeof record.command === "string" && record.command.trim()
    ? record.command
    : typeof params.command === "string" && params.command.trim()
      ? params.command
      : action.actionType === "modify_config" || action.actionType === "rollback_config"
        ? text(params, "configPath")
        : action.actionType === "read_file"
          ? text(params, "filePath")
          : action.actionType === "read_logs"
            ? text(params, "logPath")
            : null;
  if (command) summary.command = command.length > 400 ? `${command.slice(0, 400)}…` : command;
  const basic = summarizeToolData(record);
  if (basic.exitCode !== undefined) summary.exitCode = basic.exitCode;
  if (basic.count !== undefined) summary.count = basic.count;
  if (basic.error) summary.error = basic.error;
  // The raw JSON of a data-shaped result stays in the collapsed block: only real output is previewed here.
  if (basic.output && basic.exitCode !== undefined) summary.output = tail(basic.output, RESULT_OUTPUT_PREVIEW_CHARS);
  if (Array.isArray(record.targets) && record.targets.length > 1) summary.targets = record.targets.length;
  if (record.redacted === true) summary.redacted = true;
  const range = record.returnedRange && typeof record.returnedRange === "object" ? record.returnedRange as Record<string, unknown> : null;
  if (range && typeof range.startLine === "number" && typeof range.endLine === "number") {
    summary.range = {
      startLine: range.startLine,
      endLine: range.endLine,
      totalLines: typeof record.totalLines === "number" ? record.totalLines : null,
      truncated: record.truncated === true,
    };
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

export function mergePendingApprovals(
  streamed: ToolApprovalNeeded[],
  persisted: ToolApprovalNeeded[],
): ToolApprovalNeeded[] {
  const byActionId = new Map<string, ToolApprovalNeeded>();
  for (const approval of [...persisted, ...streamed]) {
    byActionId.set(approval.actionId, approval);
  }
  return [...byActionId.values()];
}
