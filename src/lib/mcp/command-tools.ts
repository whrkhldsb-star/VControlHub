/**
 * `run_command`, `get_command_result` and `cancel_command`: the website's command path for an outside agent
 * (`agent-command.ts`), and the website's reads of a request.
 */
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { tokenAuditDetail } from "@/lib/auth/bearer-token";
import { previewCommandSubmission } from "@/lib/command/preview";
import { submitPersonCommand } from "@/lib/command/person-submission";
import { createCommandSchema, COMMAND_TITLE_MAX_LENGTH, MAX_ROLLOUT_CONCURRENCY, MIN_ROLLOUT_CONCURRENCY } from "@/lib/command/schema";
import { cancelCommandRequest } from "@/lib/command/service";
import { NotFoundError } from "@/lib/errors";
import { bearerAccess, commandCancel, commandPreview, commandSubmit } from "@/lib/operations/access";
import { commandResultInput, serverReference } from "@/lib/operations/inputs";
import { t } from "@/lib/i18n/service-translations";
import {
  agentCommandAnswer, DEFAULT_RUN_WAIT_SECONDS, executeGrantNote, resolveTargets, spendAgentCommandBudget,
  waitSeconds,
} from "./agent-command";
import { describeCommand, READ_COMMAND_ACCESS, readCommandResult } from "./command-result";
import { defineTool } from "./tool-types";

/** Most targets one call may name: well above a fleet one person runs, and far below the website's bulk limit. */
const MAX_TARGETS = 50;

const planInput = z.strictObject({
  servers: z.array(serverReference).min(1).max(MAX_TARGETS).describe("Target servers, in rollout order. Use ids or exact names from servers (list)."),
  command: z.string().max(10_000).regex(/\S/, "Command is required").describe("The command to run on every target."),
  approvalRequired: z.boolean().optional().describe("Request a human review even when the policy allows direct execution."),
  canaryFirst: z.boolean().optional().describe("Run the first target before the remaining batches."),
  maxConcurrency: z.number().int().min(MIN_ROLLOUT_CONCURRENCY).max(MAX_ROLLOUT_CONCURRENCY).optional(),
  stopOnFailure: z.boolean().optional().describe("Do not start further batches after a target fails."),
});

const previewCommand = defineTool({
  name: "preview_command",
  description: "Check target acceptance, risk, effective policy, requiresApproval and rollout before submission. Creates no request. Run rechecks the current policy.",
  input: planInput,
  grantNote: executeGrantNote,
  access: bearerAccess(commandPreview, false),
  annotations: { title: "Preview a command", readOnlyHint: true, openWorldHint: false },
  async run({ servers, ...plan }, session, context) {
    const serverIds = await resolveTargets(servers, context);
    return previewCommandSubmission({ ...plan, serverIds }, session);
  },
});

const runCommand = defineTool({
  name: "run_command",
  description: [
    "Submit a shell command to one or more servers. Linux uses its login shell. Windows accepts one cmd.exe line",
    "or a script beginning with #!powershell on a separate line. Prefer services for service changes.",
    "If waitingForApproval is true, give the owner the URL. Otherwise check status and use result with the request id.",
    "Re-use idempotencyKey on retry. Limit 20 submissions per minute.",
  ].join(" "),
  input: planInput.extend({
    title: z.string().trim().min(1).max(COMMAND_TITLE_MAX_LENGTH).optional()
      .describe("Short label for approval lists and notifications. Do not repeat the command or any secret in it."),
    reason: createCommandSchema.shape.reason.describe("Why the command is needed: shown to whoever approves it."),
    idempotencyKey: createCommandSchema.shape.idempotencyKey
      .describe("Any unique string: a retried call with the same key and command returns the first request instead of filing another."),
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the result (0-60, default 30)."),
  }),
  grantNote: executeGrantNote,
  access: bearerAccess(commandSubmit, false),
  annotations: { title: "Run a command", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run({ servers, waitSeconds, ...input }, session, context) {
    await spendAgentCommandBudget(context);
    const serverIds = await resolveTargets(servers, context, input.idempotencyKey);
    const command = await submitPersonCommand(session, {
      ...input,
      title: input.title ?? t("backend.mcp.defaultTitle"),
      serverIds,
    });
    return agentCommandAnswer(command, context, waitSeconds ?? DEFAULT_RUN_WAIT_SECONDS);
  },
});

const getCommandResult = defineTool({
  name: "get_command_result",
  description: [
    "Check status, approval, URL, target exit codes and visible output by request id. Output keeps the latest",
    "16,384 stdout and 8,192 stderr characters per target. Truncation flags indicate omitted text.",
  ].join(" "),
  input: commandResultInput.extend({
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the request to settle (0-60, default 0)."),
  }),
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
    "Withdraw your pending request by id. Stopping queued or running work requires command:execute.",
    "CANCELLING means a stop was requested and is awaiting the servers.",
  ].join(" "),
  input: commandResultInput.extend({
    reason: z.string().trim().max(500).optional().describe("Why it is cancelled: recorded with the request."),
  }),
  // PATCH /api/commands: either grant suffices; cancelCommandRequest decides what each may stop.
  access: bearerAccess(commandCancel, false),
  annotations: { title: "Cancel a command", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, session, context) {
    await spendAgentCommandBudget(context);
    const command = await cancelCommandRequest({ commandRequestId: input.id, actorId: session.userId, reason: input.reason, session });
    await auditUserAction(session.userId, "command.cancel", {
      commandRequestId: command.id,
      status: command.status,
      ...tokenAuditDetail(session),
    }, undefined, session.currentTeamId);
    return { id: command.id, status: command.status, url: context.links.commandRequest(command.id) };
  },
});

export const commandTools = [previewCommand, runCommand, getCommandResult, cancelCommand];
