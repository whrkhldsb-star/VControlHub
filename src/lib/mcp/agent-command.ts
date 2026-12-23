/**
 * The website's command path for an outside agent, shared by every tool that files a command and by
 * `cancel_command`'s budget.
 *
 * A command is filed exactly as POST /api/commands files it: the same schema, `createCommandRequest(…, "api")`
 * (approval policy, risk classification, protected paths, customer scope, disabled and unreachable servers), the
 * same `command.submit` audit entry naming the token, and the same command budget. Two differences only ever hold a
 * command back: a token without `command:execute` files it for approval where the website refuses it, and a command
 * of high or critical risk always waits for a person, because an agent cannot answer for its owner.
 */
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { bearerSessionForOperation, verifiedBearerToken } from "@/lib/auth/bearer-token";
import type { SessionPayload } from "@/lib/auth/session";
import { commandRecordSeverity } from "@/lib/audit/command-record";
import { createCommandSchema } from "@/lib/command/schema";
import { createCommandRequest, listCommandTargetOptions } from "@/lib/command/service";
import { commandSubmissionDetail } from "@/lib/command/submission-record";
import { NotFoundError, RateLimitError, ValidationError } from "@/lib/errors";
import { zodIssueDetails } from "@/lib/http/parse-search-params";
import { t } from "@/lib/i18n/service-translations";
import { describeCommand, MAX_WAIT_SECONDS, READ_COMMAND_ACCESS, readCommandResult } from "./command-result";
import type { McpCallContext } from "./tool-types";

export const DEFAULT_RUN_WAIT_SECONDS = 30;
export const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS);

/** The token a call came with, named as its page shows it: the audit entry must say which agent acted. */
export function tokenAuditDetail(session: object): Record<string, string> {
  const token = verifiedBearerToken(session);
  return token ? { tokenId: token.id, tokenName: token.name, tokenPrefix: token.tokenPrefix, tokenSuffix: token.tokenSuffix } : {};
}

/** Spends one submission of POST /api/commands' budget, which it spends before it reads anything, or says how long to wait. */
export async function spendAgentCommandBudget(context: McpCallContext): Promise<void> {
  const budget = await context.spendCommandBudget();
  if (!budget.allowed) throw new RateLimitError(t("backend.mcp.commandRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
}

/** What a tool that files commands tells a token about itself when the tools are listed. */
export function executeGrantNote(session: SessionPayload): string {
  return sessionHasPermission(session, "command:execute")
    ? "This token holds command:execute."
    : "This token does not hold command:execute: every command it files waits for a person.";
}

/**
 * Server ids for the references an agent gave: an id, else an exact name (case-sensitive first), among the targets
 * the website's command picker offers this token. An unreachable match is refused with its reason. Without
 * server:read the picker is closed to the token, and each reference goes to the service as an id, which checks it.
 */
export async function resolveTargets(references: string[], context: McpCallContext): Promise<string[]> {
  const picker = bearerSessionForOperation(context.tokenSession, { required: ["server:read"], readOnly: true });
  if (!picker) return references;
  const options = await listCommandTargetOptions(picker);
  return references.map((reference) => {
    const byId = options.filter((option) => option.id === reference);
    const exact = byId.length ? byId : options.filter((option) => option.name === reference);
    const matches = exact.length ? exact : options.filter((option) => option.name.toLowerCase() === reference.toLowerCase());
    if (matches.length > 1) {
      throw new ValidationError(t("backend.mcp.serverAmbiguous", { count: matches.length, server: reference, ids: matches.map((option) => option.id).join(", ") }));
    }
    const match = matches[0];
    if (!match) throw new NotFoundError(t("backend.mcp.serverNotFound", { server: reference }));
    if (!match.available) {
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
  const parsed = createCommandSchema.safeParse({
    title: input.title,
    command: input.command,
    reason: input.reason,
    idempotencyKey: input.idempotencyKey,
    serverIds: input.serverIds,
    requesterId: session.userId,
    submissionMode: "user",
    ...(input.mustWait ? { approvalRequired: true } : {}),
  });
  if (!parsed.success) throw new ValidationError(zodIssueDetails(parsed.error).summary);
  // Without command:execute the service files it for approval (no_execute_permission); the website refuses instead.
  const command = await createCommandRequest(parsed.data, session, "api", undefined, { viaToken: true, filedByAgent: true });
  await auditUserAction(session.userId, "command.submit", {
    ...await commandSubmissionDetail(command, parsed.data.serverIds, parsed.data.submissionMode), ...tokenAuditDetail(session),
  }, commandRecordSeverity(command.riskLevel), command.teamId ?? session.currentTeamId);
  return command;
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
