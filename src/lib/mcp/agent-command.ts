/**
 * The website's command path for an outside agent, shared by every tool that files a command and by
 * `cancel_command`'s budget.
 *
 * The command domain handles schema validation, the verified token's policy and the audit record for both transports.
 */
import { z } from "zod";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { bearerSessionForOperation, verifiedBearerToken } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { listCommandTargetOptions } from "@/lib/command/service";
import { RateLimitError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { bearerAccess, serverRead } from "@/lib/operations/access";
import { describeCommand, MAX_WAIT_SECONDS, READ_COMMAND_ACCESS, readCommandResult } from "./command-result";
import { pickNamedServer } from "./server-tools";
import type { McpCallContext } from "./tool-types";

export const DEFAULT_RUN_WAIT_SECONDS = 30;
export const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS);

/** Spends one submission of POST /api/commands' budget, which it spends before it reads anything, or says how long to wait. */
export async function spendAgentCommandBudget(context: McpCallContext): Promise<void> {
  const budget = await context.spendCommandBudget();
  if (!budget.allowed) throw new RateLimitError(t("backend.mcp.commandRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
}

/** What a tool that files commands tells a token about itself when the tools are listed. */
export function executeGrantNote(session: SessionPayload): string {
  if (!sessionHasPermission(session, "command:execute")) {
    return "This token does not hold command:execute: every command it files waits for a person.";
  }
  const mode = verifiedBearerToken(session)?.approvalMode;
  if (mode === "always") return "This token requires approval for every command.";
  if (mode === "never") return "This token holds command:execute and requires no additional approval beyond the target policy.";
  return "This token holds command:execute. High and critical risk commands wait for approval.";
}

/**
 * Server ids for the references an agent gave: an id, else an exact name (case-sensitive first), among the targets
 * the website's command picker offers this token. For keyed submissions, let the command domain look up the
 * receipt before requiring an available target. Without server:read the service checks each reference as an id.
 */
export async function resolveTargets(references: string[], context: McpCallContext, idempotencyKey?: string): Promise<string[]> {
  const picker = bearerSessionForOperation(context.tokenSession, bearerAccess(serverRead, true));
  if (!picker) return references;
  const options = await listCommandTargetOptions(picker);
  return references.map((reference) => {
    const match = options.find((option) => option.id === reference) ?? pickNamedServer(options, reference);
    if (!match.available && !idempotencyKey) {
      throw new ValidationError(t("backend.mcp.serverUnavailable", { server: match.name, reason: t(`backend.mcp.targetReason.${match.reason ?? "disabled"}`) }));
    }
    return match.id;
  });
}

export type AgentCommand = {
  title: string;
  command: string;
  reason?: string;
  idempotencyKey?: string;
  serverIds: string[];
  /** A person decides, whatever the token holds and the policy says. */
  mustWait?: boolean;
};

/** Files the command and writes its `command.submit` entry, naming the token. */
export async function fileAgentCommand(input: AgentCommand, session: SessionPayload) {
  const { mustWait, ...command } = input;
  return submitPersonCommand(session, mustWait ? { ...command, approvalRequired: true } : command);
}

/**
 * What a tool that filed a command answers: the request once it settled within `waitSeconds` (a request waiting for
 * approval returns at once), or as it stands, read as get_command_result reads it.
 */
export async function agentCommandAnswer(
  command: { id: string; status: string; riskLevel: string | null },
  context: McpCallContext,
  waitSeconds: number,
) {
  const reader = bearerSessionForOperation(context.tokenSession, READ_COMMAND_ACCESS);
  const detail = reader ? await readCommandResult(reader, command.id, { seconds: waitSeconds, untilApproved: false, signal: context.signal }) : null;
  if (reader && detail) return describeCommand(detail, reader, context.links);
  // Without command:read the token may file a command but not read one back: the receipt is all it gets.
  return {
    id: command.id,
    status: command.status,
    waitingForApproval: command.status === "PENDING_APPROVAL",
    riskLevel: command.riskLevel,
    url: context.links.commandRequest(command.id),
    resultHidden: true,
  };
}
