/**
 * `run_command`, `get_command_result` and `cancel_command`: the website's command path for an outside agent.
 *
 * A command is filed exactly as POST /api/commands files it: the same schema, `createCommandRequest(…, "api")`
 * (approval policy, risk classification, protected paths, customer scope, disabled and unreachable servers), the
 * same `command.submit` audit entry and the same command budget. Two differences only ever hold a command back: a
 * token without `command:execute` files it for approval where the website refuses it, and a command of high or
 * critical risk always waits for a person, because an agent cannot answer for its owner.
 */
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { bearerSessionForOperation, verifiedBearerToken } from "@/lib/auth/bearer-token";
import { commandRecordSeverity } from "@/lib/audit/command-record";
import { COMMAND_REASON_MAX_LENGTH, COMMAND_TITLE_MAX_LENGTH, createCommandSchema } from "@/lib/command/schema";
import { cancelCommandRequest, createCommandRequest, listCommandTargetOptions } from "@/lib/command/service";
import { commandSubmissionDetail } from "@/lib/command/submission-record";
import { NotFoundError, RateLimitError, ValidationError } from "@/lib/errors";
import { zodIssueDetails } from "@/lib/http/parse-search-params";
import { t } from "@/lib/i18n/service-translations";
import { describeCommand, MAX_WAIT_SECONDS, READ_COMMAND_ACCESS, readCommandResult } from "./command-result";
import { defineTool, type McpCallContext } from "./tool-types";

/** Most targets one call may name: well above a fleet one person runs, and far below the website's bulk limit. */
const MAX_TARGETS = 50;
const DEFAULT_RUN_WAIT_SECONDS = 30;

const serverReference = z.string().trim().min(1).max(200);

/** The token a call came with, named as its page shows it: the audit entry must say which agent acted. */
function tokenAuditDetail(session: object): Record<string, string> {
  const token = verifiedBearerToken(session);
  return token ? { tokenId: token.id, tokenName: token.name, tokenPrefix: token.tokenPrefix, tokenSuffix: token.tokenSuffix } : {};
}
const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS);

/**
 * Server ids for the references an agent gave: an id, else an exact name (case-sensitive first), among the targets
 * the website's command picker offers this token. An unreachable match is refused with its reason. Without
 * server:read the picker is closed to the token, and each reference goes to the service as an id, which checks it.
 */
async function resolveTargets(references: string[], context: McpCallContext): Promise<string[]> {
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

const runCommand = defineTool({
  name: "run_command",
  description: [
    "Run a shell command on one or more servers through VControlHub, under its owner's change control. The command is",
    "filed as a command request exactly as the website files one: the owner's approval policy, risk classification,",
    "protected paths and customer scope apply. It runs at once only when this token holds the command:execute scope and",
    "the policy lets the owner run it directly; otherwise it waits for a person to approve it in the website. A command",
    "classified high-risk or critical-risk (hard to undo, cutting off access, reading secrets, or running code nobody has",
    "read) always waits for approval, because only a person can answer for it. Linux servers run the command with the login shell (bash where",
    "present), as an SSH session would. Windows servers run it through the VControlHub Agent with cmd.exe, so wrap",
    "PowerShell as: powershell -NoProfile -Command \"...\", all on one line (statements separated by semicolons), since",
    "nothing after a line break would run there. Returns the request id, status, waitingForApproval,",
    "riskLevel and the request's URL in the website (send the owner there to approve it). With waitSeconds (0-60,",
    "default 30) it waits for the command to finish and includes per target the status, exit code and the newest",
    "16 KiB of stdout and 8 KiB of stderr (stdoutTruncated/stderrTruncated say when the start was cut). A request that",
    "waits for approval returns at once. Later, read it with get_command_result; stop it with cancel_command. At most",
    "5 commands per minute; pass the same idempotencyKey when retrying a call so the command is never filed twice.",
  ].join(" "),
  input: z.object({
    servers: z.array(serverReference).min(1).max(MAX_TARGETS).describe("Target servers: ids or exact names from list_servers."),
    command: z.string().max(10_000).regex(/\S/, "Command is required").describe("The command line to run on every target."),
    title: z.string().trim().min(1).max(COMMAND_TITLE_MAX_LENGTH).optional()
      .describe("Short label for approval lists and notifications. Do not repeat the command or any secret in it."),
    reason: z.string().trim().max(COMMAND_REASON_MAX_LENGTH).optional().describe("Why the command is needed: shown to whoever approves it."),
    idempotencyKey: z.string().trim().min(1).max(300).optional()
      .describe("Any unique string: a retried call with the same key and command returns the first request instead of filing another."),
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the result (0-60, default 30)."),
  }).strict(),
  grantNote: (session) => sessionHasPermission(session, "command:execute")
    ? "This token holds command:execute."
    : "This token does not hold command:execute: every command it files waits for a person.",
  access: { required: ["command:create"], optional: ["command:execute"], readOnly: false },
  annotations: { title: "Run a command", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(input, session, context) {
    // POST /api/commands spends this budget before it reads anything.
    const budget = await context.spendCommandBudget();
    if (!budget.allowed) throw new RateLimitError(t("backend.mcp.commandRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
    const serverIds = await resolveTargets(input.servers, context);
    const parsed = createCommandSchema.safeParse({
      title: input.title ?? t("backend.mcp.defaultTitle"),
      command: input.command,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      serverIds,
      requesterId: session.userId,
      submissionMode: "user",
    });
    if (!parsed.success) throw new ValidationError(zodIssueDetails(parsed.error).summary);
    // Without command:execute the service files it for approval (no_execute_permission); the website refuses instead.
    const command = await createCommandRequest(parsed.data, session, "api", undefined, { viaToken: true, filedByAgent: true });
    await auditUserAction(session.userId, "command.submit", {
      ...await commandSubmissionDetail(command, parsed.data.serverIds, parsed.data.submissionMode), ...tokenAuditDetail(session),
    }, commandRecordSeverity(command.riskLevel), command.teamId ?? session.currentTeamId);

    const reader = bearerSessionForOperation(context.tokenSession, READ_COMMAND_ACCESS);
    const detail = reader
      ? await readCommandResult(reader, command.id, { seconds: input.waitSeconds ?? DEFAULT_RUN_WAIT_SECONDS, untilApproved: false, signal: context.signal })
      : null;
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
  },
});

const getCommandResult = defineTool({
  name: "get_command_result",
  description: [
    "Read one command request by id (as run_command or get_server_status returned it): its status, whether it waits",
    "for approval, its risk level and the URL of the request in the website, and per target the server, status, exit",
    "code, start and finish time and the newest 16 KiB of stdout and 8 KiB of stderr as stored (masked when the owner",
    "masks output; stdoutTruncated/stderrTruncated say when the start was cut). Only requests of this token's customer,",
    "and the text and output only of commands its owner submitted or may approve. With waitSeconds (0-60, default 0)",
    "it waits until the request settles (completed, failed, cancelled or rejected), also while it waits for approval.",
  ].join(" "),
  input: z.object({
    id: z.string().trim().min(1).max(64).describe("The command request id."),
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the request to settle (0-60, default 0)."),
  }).strict(),
  access: READ_COMMAND_ACCESS,
  annotations: { title: "Get a command's result", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    const detail = await readCommandResult(session, input.id, { seconds: input.waitSeconds ?? 0, untilApproved: true, signal: context.signal });
    if (!detail) throw new NotFoundError(t("backend.command.requestNotFound"));
    return describeCommand(detail, session, context.links);
  },
});

const cancelCommand = defineTool({
  name: "cancel_command",
  description: [
    "Cancel a command request by id, with the website's rules: a request waiting for approval or queued is cancelled,",
    "a running one is asked to stop (status CANCELLING until its servers answer). Its submitter may withdraw a request",
    "that waits for approval; stopping one that runs takes the command:execute scope; someone else's request takes an",
    "approver. A finished request cannot be cancelled. Returns the request's new status.",
  ].join(" "),
  input: z.object({
    id: z.string().trim().min(1).max(64).describe("The command request id."),
    reason: z.string().trim().max(500).optional().describe("Why it is cancelled: recorded with the request."),
  }).strict(),
  // PATCH /api/commands: either grant suffices; cancelCommandRequest decides what each may stop.
  access: { required: ["command:execute", "command:create"], optional: ["command:approve"], readOnly: false },
  annotations: { title: "Cancel a command", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, session, context) {
    const budget = await context.spendCommandBudget();
    if (!budget.allowed) throw new RateLimitError(t("backend.mcp.commandRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
    const command = await cancelCommandRequest({ commandRequestId: input.id, actorId: session.userId, reason: input.reason, session });
    await auditUserAction(session.userId, "command.cancel", {
      commandRequestId: command.id,
      status: command.status,
      ...tokenAuditDetail(session),
    }, undefined, session.currentTeamId);
    return { id: command.id, status: command.status, url: context.links.commandRequest(command.id) };
  },
});

export const commandTools = [runCommand, getCommandResult, cancelCommand];
