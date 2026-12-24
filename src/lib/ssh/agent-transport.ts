import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import type { SshEndpointIdentity } from "./server-connection-select";
import { readAgentDispatchDenial } from "./agent-dispatch-denial";

export const AGENT_FRESH_MS = 90_000;

/** Abortable sleep on the global timer (so it follows fake timers in tests). */
export function delayAgentPoll(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type AgentIdentity = {
  teamId: string | null;
  tokenHash: string | null;
  endpoint?: Pick<SshEndpointIdentity, "host" | "port" | "username" | "hostKeySha256">;
};

export type AgentCommand = {
  serverId: string;
  commandTargetId?: string;
  expectedIdentity?: AgentIdentity;
  onUnavailable?: (reason: "AGENT_OFFLINE" | "AGENT_UNCLAIMED") => void;
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Clear `server_agent_jobs.stdout` immediately after reading (used by config preview probes). */
  scrubOutputAfterRead?: boolean;
  /** The command carries a secret or a file's content: its row keeps the text only while an Agent may still take it. */
  redactCommandWhenDone?: boolean;
};

/** What the row of a job says once its text is gone. */
export const REDACTED_AGENT_COMMAND = "[redacted]";

/** A request owner can fence its reservation in the same transaction as enqueue. */
type DispatchOptions = {
  reserveJob?: (tx: Prisma.TransactionClient) => Promise<string>;
  unconfirmedError?: () => Error;
};

/** Only null permits an SSH fallback. A missing receipt after dispatch must fail closed. */
export async function executeAgentCommand(input: AgentCommand, options: DispatchOptions = {}) {
  const unconfirmedError = options.unconfirmedError ?? (() => new Error("Agent command outcome unknown after dispatch"));
  const cancelledBeforeDispatch = () => ({ stdout: "", stderr: "Cancelled before Agent dispatch", exitCode: 130, cancelled: true });
  if (input.signal?.aborted) return cancelledBeforeDispatch();
  // Write the parent in the enqueue transaction. A serializable transfer with an older
  // snapshot must retry if a job was just inserted, even one without a CommandTarget.
  const job = await prisma.$transaction(async (tx) => {
    const jobId = await options.reserveJob?.(tx);
    const live = await tx.$queryRaw<{ id: string }[]>`
      UPDATE servers SET "updatedAt" = ${DB_UTC_NOW}
      WHERE id = ${input.serverId} AND "managementMode" = 'AGENT'
        AND enabled AND "agentTokenHash" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = servers."teamId" AND t."deletedAt" IS NOT NULL)
        ${input.expectedIdentity ? Prisma.sql`AND "agentTokenHash" = ${input.expectedIdentity.tokenHash} AND "teamId" IS NOT DISTINCT FROM ${input.expectedIdentity.teamId}` : Prisma.empty}
        ${input.expectedIdentity?.endpoint ? Prisma.sql`AND host = ${input.expectedIdentity.endpoint.host}
          AND port = ${input.expectedIdentity.endpoint.port} AND username = ${input.expectedIdentity.endpoint.username}
          AND "hostKeySha256" IS NOT DISTINCT FROM ${input.expectedIdentity.endpoint.hostKeySha256}` : Prisma.empty}
        AND "agentLastSeenAt" > ${DB_UTC_NOW} - ${AGENT_FRESH_MS} * interval '1 millisecond'
      RETURNING id`;
    if (!live.length || input.signal?.aborted) return null;
    return tx.serverAgentJob.create({
      data: { ...(jobId && { id: jobId }), serverId: input.serverId, commandTargetId: input.commandTargetId, command: input.command, timeoutMs: input.timeoutMs },
    });
  });
  if (!job) {
    if (input.signal?.aborted) return cancelledBeforeDispatch();
    input.onUnavailable?.("AGENT_OFFLINE");
    return null;
  }
  try {
    const deadline = Date.now() + input.timeoutMs + 10_000;
    // Quick commands still answer within half a second; a long one no longer
    // costs two row reads per second for an hour.
    let pollMs = 250;
    while (Date.now() < deadline) {
      input.signal?.throwIfAborted();
      const current = await prisma.serverAgentJob.findUnique({ where: { id: job.id } });
      if (!current) throw unconfirmedError();
      if (current.status === "COMPLETED" || current.status === "FAILED") {
        if (input.scrubOutputAfterRead && current.stdout !== null) {
          await prisma.serverAgentJob
            .updateMany({ where: { id: job.id }, data: { stdout: null } })
            .catch(() => undefined);
        }
        const stderr = current.stderr ?? "";
        return {
          stdout: current.stdout ?? "",
          stderr,
          exitCode: current.exitCode ?? 255,
          ...(readAgentDispatchDenial(current) ? { authzRevoked: true } : {}),
        };
      }
      if (current.status === "CANCELLED" && current.completedAt) return { stdout: "", stderr: current.stderr ?? "Agent job cancelled", exitCode: current.exitCode ?? 130, cancelled: current.exitCode === 130 };
      // Never sleep past the deadline: the timeout fires when it says, not up to one poll later.
      await delayAgentPoll(Math.max(50, Math.min(pollMs, deadline - Date.now())), input.signal);
      pollMs = Math.min(5_000, Math.round(pollMs * 1.5));
    }
    // Deadline passed. Only a job that provably never left PENDING may fall
    // back to SSH; the PENDING check and the cancel are one atomic update, so an
    // Agent that claims it at this moment makes the update miss instead of the
    // command running twice (once by the Agent, once over SSH).
    const neverDispatched = await prisma.serverAgentJob.updateMany({
      where: { id: job.id, serverId: input.serverId, status: "PENDING" },
      data: { status: "CANCELLED", stderr: "Agent did not pick the job up in time", exitCode: 124, completedAt: new Date(), leaseExpiresAt: null },
    });
    if (neverDispatched.count > 0) {
      input.onUnavailable?.("AGENT_UNCLAIMED");
      return null;
    }
    return awaitAgentCancellation(job.id, input.serverId, unconfirmedError, "Agent command timed out after dispatch; awaiting cancellation acknowledgement");
  } catch (error) {
    if (!input.signal?.aborted) throw error;
    try {
      const pending = await withAgentCancellationDeadline(prisma.serverAgentJob.updateMany({
        where: { id: job.id, serverId: input.serverId, status: "PENDING" },
        data: { status: "CANCELLED", stderr: "Cancelled before Agent dispatch", exitCode: 130, completedAt: new Date(), leaseExpiresAt: null },
      }));
      if (pending.count > 0) return cancelledBeforeDispatch();
    } catch { /* Any control-plane failure leaves cancellation unconfirmed. */ }
    return awaitAgentCancellation(job.id, input.serverId, unconfirmedError, "Awaiting remote Agent cancellation acknowledgement");
  } finally {
    // An Agent receives a job's text only while it is PENDING: done, cancelled, expired or of unknown outcome, the
    // text is no longer needed. A job left pending keeps it, for the Agent that may still run it, until retention.
    if (input.redactCommandWhenDone) {
      await prisma.serverAgentJob
        .updateMany({ where: { id: job.id, status: { not: "PENDING" } }, data: { command: REDACTED_AGENT_COMMAND } })
        .catch(() => undefined);
    }
  }
}

/** Agents heartbeat every 20 seconds and allow five seconds for shutdown. */
const AGENT_CANCEL_ACK_MS = 35_000;

/**
 * Ask the Agent to stop a dispatched job and wait for its own report. A job
 * already finished by the Agent returns its real result. Without a report the
 * remote outcome is unknown. A synthetic failure would invite a retry or an SSH fallback.
 */
async function awaitAgentCancellation(jobId: string, serverId: string, unconfirmedError: () => Error, reason: string) {
  try {
    await withAgentCancellationDeadline(prisma.serverAgentJob.updateMany({
      where: { id: jobId, serverId, status: "CLAIMED" },
      data: { status: "CANCELLED", stderr: reason, exitCode: 130, completedAt: null, leaseExpiresAt: null },
    }));
    const acknowledgementDeadline = Date.now() + AGENT_CANCEL_ACK_MS;
    for (;;) {
      const current = await withAgentCancellationDeadline(prisma.serverAgentJob.findUnique({ where: { id: jobId } }));
      if (!current) break;
      if (current.completedAt && ["COMPLETED", "FAILED", "CANCELLED"].includes(current.status)) {
        return { stdout: current.stdout ?? "", stderr: current.stderr ?? "", exitCode: current.exitCode ?? 255, cancelled: current.status === "CANCELLED" && current.exitCode === 130 };
      }
      if (Date.now() >= acknowledgementDeadline) break;
      await delayAgentPoll(500);
    }
  } catch { /* Any control-plane failure leaves cancellation unconfirmed. */ }
  throw unconfirmedError();
}

async function withAgentCancellationDeadline<T>(query: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([query, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Agent cancellation lookup deadline exceeded")), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}
