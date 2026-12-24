/**
 * `run_command`, `get_command_result` and `cancel_command`: the website's command path for an outside agent
 * (`agent-command.ts`), and the website's reads of a request.
 */
import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import { COMMAND_REASON_MAX_LENGTH, COMMAND_TITLE_MAX_LENGTH } from "@/lib/command/schema";
import { cancelCommandRequest } from "@/lib/command/service";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import {
  agentCommandAnswer, DEFAULT_RUN_WAIT_SECONDS, executeGrantNote, fileAgentCommand, resolveTargets, spendAgentCommandBudget, tokenAuditDetail,
  waitSeconds,
} from "./agent-command";
import { describeCommand, READ_COMMAND_ACCESS, readCommandResult } from "./command-result";
import { defineTool } from "./tool-types";

/** Most targets one call may name: well above a fleet one person runs, and far below the website's bulk limit. */
const MAX_TARGETS = 50;

const serverReference = z.string().trim().min(1).max(200);

const runCommand = defineTool({
  name: "run_command",
  description: [
    "Run a shell command on one or more servers through VControlHub, under its owner's change control. The command is",
    "filed as a command request exactly as the website files one: the owner's approval policy, risk classification,",
    "protected paths and customer scope apply. It runs at once only when this token holds the command:execute scope and",
    "the policy lets the owner run it directly; otherwise it waits for a person to approve it in the website. A command",
    "classified high-risk or critical-risk (hard to undo, cutting off access, reading secrets, or running code nobody has",
    "read) always waits for approval, because only a person can answer for it. Linux servers run the command with the login shell (bash where",
    "present), as an SSH session would. Windows servers run it through the VControlHub Agent: as one line of cmd.exe, or",
    "as a PowerShell script when the command's first line is #!powershell. Write the script below that line as you would",
    "in a .ps1 file, on as many lines as it takes and with no quoting for cmd.exe; it ends with exit code 1 when its last",
    "statement failed, or with the code of exit. For a server's services use list_services, read_service_log and",
    "change_service instead: no command to write. Returns the request id, status, waitingForApproval,",
    "riskLevel and the request's URL in the website (send the owner there to approve it). With waitSeconds (0-60,",
    "default 30) it waits for the command to finish and includes per target the status, exit code and the newest",
    "16 KiB of stdout and 8 KiB of stderr (stdoutTruncated/stderrTruncated say when the start was cut). A request that",
    "waits for approval returns at once. Later, read it with get_command_result; stop it with cancel_command. At most",
    "20 commands per minute; pass the same idempotencyKey when retrying a call so the command is never filed twice.",
  ].join(" "),
  input: z.object({
    servers: z.array(serverReference).min(1).max(MAX_TARGETS).describe("Target servers: ids or exact names from list_servers."),
    command: z.string().max(10_000).regex(/\S/, "Command is required").describe("The command to run on every target: a command line, a shell script on Linux, or on Windows a PowerShell script below the line #!powershell."),
    title: z.string().trim().min(1).max(COMMAND_TITLE_MAX_LENGTH).optional()
      .describe("Short label for approval lists and notifications. Do not repeat the command or any secret in it."),
    reason: z.string().trim().max(COMMAND_REASON_MAX_LENGTH).optional().describe("Why the command is needed: shown to whoever approves it."),
    idempotencyKey: z.string().trim().min(1).max(300).optional()
      .describe("Any unique string: a retried call with the same key and command returns the first request instead of filing another."),
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the result (0-60, default 30)."),
  }).strict(),
  grantNote: executeGrantNote,
  access: { required: ["command:create"], optional: ["command:execute"], readOnly: false },
  annotations: { title: "Run a command", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(input, session, context) {
    await spendAgentCommandBudget(context);
    const serverIds = await resolveTargets(input.servers, context);
    const command = await fileAgentCommand({
      title: input.title ?? t("backend.mcp.defaultTitle"),
      command: input.command,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      serverIds,
    }, session);
    return agentCommandAnswer(command, context, input.waitSeconds ?? DEFAULT_RUN_WAIT_SECONDS);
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

export const commandTools = [runCommand, getCommandResult, cancelCommand];
