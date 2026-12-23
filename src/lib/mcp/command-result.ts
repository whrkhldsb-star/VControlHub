/**
 * Reading a command request for an agent: the website's detail read (customer scope, who may see the command text and
 * its output, masking), with longer output tails, and waiting for the request to settle.
 */
import type { BearerOperation } from "@/lib/auth/bearer-token";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { getCommandRequestDetailForViewer, getCommandRequestForViewer } from "@/lib/command/service";
import { typedCommand } from "@/lib/command/template-command";
import type { McpCallContext } from "./tool-types";

/** GET /api/commands/[id]: what reading a request takes from a token, and what it may add. */
export const READ_COMMAND_ACCESS: BearerOperation = { required: ["command:read"], optional: ["server:read", "command:approve"], readOnly: true };

/** The newest characters of each stream an agent gets per target (16 KiB and 8 KiB of ASCII). */
export const AGENT_OUTPUT_LIMITS = { stdout: 16_384, stderr: 8_192 };

export const MAX_WAIT_SECONDS = 60;
const POLL_INTERVAL_MS = 1_500;
/** A request in one of these has nothing left to wait for. */
const SETTLED_STATUSES = new Set(["COMPLETED", "FAILED", "CANCELLED", "REJECTED"]);

type CommandDetail = NonNullable<Awaited<ReturnType<typeof getCommandRequestDetailForViewer>>>;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The request once it has settled, or as it stands when `seconds` run out or the agent hangs up. A request waiting
 * for approval is waited on only when `untilApproved` says so: run_command does not hold an agent for a person.
 */
export async function readCommandResult(
  session: SessionPayload,
  id: string,
  options: { seconds: number; untilApproved: boolean; signal: AbortSignal },
): Promise<CommandDetail | null> {
  const deadline = Date.now() + options.seconds * 1_000;
  const settled = (status: string) => SETTLED_STATUSES.has(status) || (status === "PENDING_APPROVAL" && !options.untilApproved);
  // Polls read the request without its output; the output is read once, at the end.
  let current = await getCommandRequestForViewer(session, id);
  while (current && !settled(current.status) && Date.now() < deadline && !options.signal.aborted) {
    await pause(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())), options.signal);
    current = await getCommandRequestForViewer(session, id);
  }
  return current ? getCommandRequestDetailForViewer(session, id, AGENT_OUTPUT_LIMITS) : null;
}

/** What an agent is told about a request: its state, the link to it, and per visible target its outcome and output. */
export function describeCommand(detail: CommandDetail, session: SessionPayload, links: McpCallContext["links"]) {
  return {
    id: detail.id,
    title: detail.title,
    status: detail.status,
    waitingForApproval: detail.status === "PENDING_APPROVAL",
    finished: SETTLED_STATUSES.has(detail.status),
    riskLevel: detail.riskLevel,
    riskReasons: detail.riskReasons,
    approvalReason: detail.approvalReason,
    origin: detail.origin,
    haltReason: detail.haltReason,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    url: links.commandRequest(detail.id),
    // The text and output belong to whoever submitted it and to approvers (GET /api/commands/[id]).
    ...(detail.commandHidden ? { commandHidden: true } : { command: typedCommand(detail.command) }),
    // Targets, and so their output, are shown only with server:read, as on the website.
    ...(sessionHasPermission(session, "server:read") ? {} : { targetsHidden: true }),
    targets: detail.targets.map((target) => ({
      serverId: target.server?.id ?? null,
      server: target.server?.name ?? null,
      status: target.status,
      exitCode: target.exitCode,
      outcomeUnknown: target.outcomeUnknown,
      skipReason: target.skipReason,
      startedAt: target.startedAt,
      finishedAt: target.finishedAt ?? null,
      stdout: target.stdout,
      stderr: target.stderr,
      ...(target.stdoutTruncated ? { stdoutTruncated: true } : {}),
      ...(target.stderrTruncated ? { stderrTruncated: true } : {}),
    })),
  };
}
