/**
 * The audit record of a filed command (`command.submit`): who ran what, where, on its own line. One shape for the
 * command page, the agents' endpoint and what the platform files by itself; the audit log counts the high-risk
 * commands by these records, so every command of high or critical risk has exactly one.
 */
import type { CommandOrigin } from "@prisma/client";
import { auditTargetNames, commandExcerpt, commandRecordSeverity } from "@/lib/audit/command-record";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { auditSystemAction, auditUserAction } from "@/lib/auth/audit-log";
import { maskSecretsOnly } from "./output-masker";
import { isHighOrCriticalRisk, type CommandRiskLevel } from "./risk-level";
import { readTemplateCommand } from "./template-command";

type FiledCommand = { id: string; title: string; command: string; status: string; riskLevel: string | null; requiresApproval?: boolean };

export async function commandSubmissionDetail(command: FiledCommand, serverIds: readonly string[], submissionMode: string) {
  return {
    commandRequestId: command.id,
    // A title that repeats the command (an API client's first-line default) is not copied: the command is kept
    // below, and a reader who may not read it sees neither (redactHiddenCommandTitles).
    ...(isCommandDerivedTitle(command.title, command.command) ? { titleHidden: true } : { title: command.title }),
    status: command.status,
    riskLevel: command.riskLevel,
    // The command is filed by now: names that cannot be read must not make that look like a failure.
    serverNames: await auditTargetNames(serverIds).catch(() => []),
    // As a person would have typed it, masked like its output.
    command: commandExcerpt(maskSecretsOnly(readTemplateCommand(command.command) ?? command.command) ?? ""),
    targetCount: serverIds.length,
    requiresApproval: Boolean(command.requiresApproval),
    submissionMode,
  };
}

/** Started by the person named as the requester; the platform files the others by itself, in that person's name. */
const STARTED_BY_REQUESTER: ReadonlySet<CommandOrigin> = new Set(["AI_CHAT", "DEPLOYMENT", "DEPLOYMENT_ROLLBACK"]);

/**
 * Records a command that a schedule, a deployment, a playbook or the assistant filed, when it is of high or critical
 * risk. Of an ordinary one the record of its run is enough: a check every five minutes would fill the log twice.
 */
export async function recordPlatformSubmission(
  command: FiledCommand & { riskLevel: CommandRiskLevel },
  filed: { origin: CommandOrigin; requesterId: string; teamId: string | null; serverIds: readonly string[]; submissionMode: string },
): Promise<void> {
  if (!isHighOrCriticalRisk(command.riskLevel)) return;
  const detail = { ...await commandSubmissionDetail(command, filed.serverIds, filed.submissionMode), origin: filed.origin };
  const severity = commandRecordSeverity(command.riskLevel);
  if (STARTED_BY_REQUESTER.has(filed.origin)) await auditUserAction(filed.requesterId, "command.submit", detail, severity, filed.teamId);
  else await auditSystemAction("command.submit", { ...detail, requesterId: filed.requesterId }, severity, filed.teamId);
}
