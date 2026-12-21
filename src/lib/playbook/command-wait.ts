/** How a command step waits for its request, and whether a failed attempt may be followed by a new one. */

import { prisma } from "@/lib/db";
import { cancelCommandRequest } from "@/lib/command/service";
import { CommandOutcomeUnknownError, NonRetryableStepError, coded } from "./step-errors";

const COMMAND_POLL_MS = 1_000;
export const COMMAND_TERMINAL = new Set(["COMPLETED", "FAILED", "REJECTED", "CANCELLED"]);
const TIMEOUT_ACTOR_ID = "system:playbook-timeout";

/** How long a cancelled command may take to reach a terminal state. */
const CANCEL_ACK_GRACE_MS = 60_000;

type CommandWait = {
  signal?: AbortSignal;
  checkLease?: () => Promise<void>;
  onProgress?: (progress: string) => Promise<unknown>;
};

function waitForPoll(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Poll until the request is terminal or the deadline passes (null). */
async function pollUntilTerminal(
  commandRequestId: string,
  deadline: number,
  control: CommandWait,
): Promise<string | null> {
  let lastHeartbeat = 0;
  while (Date.now() < deadline) {
    control.signal?.throwIfAborted();
    await control.checkLease?.();
    const request = await prisma.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: { status: true },
    });
    if (!request) throw new Error(`command request disappeared: ${commandRequestId}`);
    if (COMMAND_TERMINAL.has(request.status)) return request.status;
    const now = Date.now();
    // Keep durable playbook job lease alive during long SSH waits.
    if (control.onProgress && now - lastHeartbeat >= 15_000) {
      lastHeartbeat = now;
      await control.onProgress(`waiting command ${commandRequestId} (${request.status})`);
    }
    await waitForPoll(Math.max(1, Math.min(COMMAND_POLL_MS, deadline - Date.now())), control.signal);
  }
  return null;
}

/**
 * FAILED/CANCELLED is also how a lost executor or an Agent that never
 * confirmed a stop is recorded; such a target may still be running remotely.
 * Every non-COMPLETED terminal state goes through this before any further
 * attempt may be created — after a plain wait, after a timeout's cancellation
 * wait, and when a reclaimed run finds its previous request already terminal.
 */
async function assertFailedCommandCanRetry(commandRequestId: string, status: string): Promise<void> {
  const targets = await prisma.commandTarget.findMany({
    where: { commandRequestId }, select: { status: true, outcomeUnknown: true },
  });
  if (targets.some((target) => target.outcomeUnknown || !COMMAND_TERMINAL.has(target.status))) {
    throw new CommandOutcomeUnknownError(
      `command request ${commandRequestId} ended with ${status}, but a target could not confirm the remote process stopped; not retrying`,
    );
  }
  if (targets.some((target) => target.status === "COMPLETED")) {
    throw coded(new NonRetryableStepError(`command request ${commandRequestId} already completed on a target; not retrying the batch`), "command_failed");
  }
  if (status === "REJECTED" || targets.some((target) => target.status === "REJECTED")) {
    throw coded(new NonRetryableStepError(`command request ${commandRequestId} was rejected; not retrying`), "command_rejected");
  }
  if (status === "CANCELLED" || targets.some((target) => target.status === "CANCELLED")) {
    // Only the caller that wins cancelCommandRequest's CAS records this log.
    // A timeout can race an operator's cancel, and a reclaimed worker has no
    // in-memory record of which one actually initiated the cancellation.
    const timeout = await prisma.executionLog.findFirst({
      where: { commandRequestId, serverId: null, summary: { startsWith: `Command cancellation requested by ${TIMEOUT_ACTOR_ID};` } },
      select: { id: true },
    });
    if (!timeout) throw coded(new NonRetryableStepError(`command request ${commandRequestId} was cancelled; not retrying`), "command_cancelled");
  }
}

/**
 * Gate before a run_command step may retry after ANY error — including a
 * database read that failed while waiting, or a progress write that failed
 * right after the command was created. A retry creates a new command, so it
 * is only safe when every command of the failed attempt is known to have
 * ended without completing and without an unconfirmed target. A command that
 * is still running, one that completed (the step failed afterwards), or a
 * state that cannot be read now, stops the step instead.
 */
export async function assertCommandRetryable(commandRequestIds: string[], cause: unknown): Promise<void> {
  const reason = cause instanceof Error ? cause.message : String(cause);
  for (const commandRequestId of commandRequestIds) {
    let status: string | undefined;
    try {
      status = (await prisma.commandRequest.findUnique({ where: { id: commandRequestId }, select: { status: true } }))?.status;
      if (status && COMMAND_TERMINAL.has(status) && status !== "COMPLETED") {
        await assertFailedCommandCanRetry(commandRequestId, status);
      }
    } catch (lookupError) {
      if (lookupError instanceof NonRetryableStepError) throw lookupError;
      throw new CommandOutcomeUnknownError(
        `step failed (${reason}) and the state of command request ${commandRequestId} could not be read (${lookupError instanceof Error ? lookupError.message : String(lookupError)}); not retrying while it may still be running`,
      );
    }
    if (!status || !COMMAND_TERMINAL.has(status)) {
      throw new CommandOutcomeUnknownError(
        `step failed (${reason}) while command request ${commandRequestId} is ${status ?? "missing"}; not retrying while it may still be running`,
      );
    }
    if (status === "COMPLETED") {
      throw new CommandOutcomeUnknownError(
        `step failed (${reason}) after command request ${commandRequestId} completed; not running the command again`,
      );
    }
  }
}

export async function terminalOutcome(commandRequestId: string, status: string): Promise<string> {
  if (status === "COMPLETED") return `command request ${commandRequestId} completed`;
  await assertFailedCommandCanRetry(commandRequestId, status);
  throw coded(new Error(`command request ${commandRequestId} ended with ${status}`), status === "CANCELLED" ? "command_cancelled" : "command_failed");
}

export async function waitForCommand(
  commandRequestId: string,
  timeoutSec: number,
  deadline: number,
  control: CommandWait,
): Promise<string> {
  const status = await pollUntilTerminal(commandRequestId, deadline, control);
  if (status) return terminalOutcome(commandRequestId, status);
  // Timeout: cancel the still-running request (kills the remote SSH subprocess)
  // BEFORE the step retries. Otherwise a step-level retry would create a second
  // CommandRequest and run the same (possibly destructive) command concurrently
  // with the first, which is still executing on the target.
  control.signal?.throwIfAborted();
  await control.checkLease?.();
  control.signal?.throwIfAborted();
  try {
    await cancelCommandRequest({
      commandRequestId,
      actorId: TIMEOUT_ACTOR_ID,
      reason: `Playbook step timed out after ${timeoutSec}s`,
    });
  } catch {
    // Best-effort: the request may already be terminal. Whatever happened, the
    // barrier below decides from the request's actual state.
  }
  // Cancelling a RUNNING request only moves it to CANCELLING; the target keeps
  // running until its executor acknowledges. Wait for a terminal state before
  // the step may retry, and refuse to retry at all if it never arrives.
  const settled = await pollUntilTerminal(commandRequestId, Date.now() + CANCEL_ACK_GRACE_MS, control);
  if (!settled) {
    throw new CommandOutcomeUnknownError(
      `command request ${commandRequestId} timed out after ${timeoutSec}s and its cancellation was not confirmed within ${CANCEL_ACK_GRACE_MS / 1000}s; outcome unknown, not retrying while it may still be running`,
    );
  }
  // It finished on its own while being cancelled: that is the real result.
  if (settled === "COMPLETED") return terminalOutcome(commandRequestId, settled);
  // The cancellation may have ended as FAILED/CANCELLED with a target whose
  // stop was never confirmed (e.g. an Agent that did not acknowledge): that
  // is not a clean timeout a retry may follow.
  await assertFailedCommandCanRetry(commandRequestId, settled);
  throw coded(new Error(`command request ${commandRequestId} timed out after ${timeoutSec}s (${settled})`), "command_timed_out");
}
