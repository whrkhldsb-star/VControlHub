import type { Prisma } from "@prisma/client";
import { maskOutputAtRestFor } from "@/lib/command/output-masker-settings";
import { prisma } from "@/lib/db";
import { plainPowerShellErrors } from "@/lib/text/powershell-errors";
import { stripNul } from "@/lib/text/strip-nul";
import { AGENT_JOB_HEARTBEAT_MS, AGENT_OUTPUT_LIMIT } from "./constants";
import { claimCredentialWhere } from "./job-receipts";

type AuthenticatedJob = {
  serverId: string;
  /** Digest of the Agent token that authenticated this poll. */
  agentTokenHash: string;
  jobId: string;
};

// Hold the server row through the job write so rotation or a mode change
// cannot invalidate the poll between the identity check and the mutation.
async function lockAgentIdentity(tx: Prisma.TransactionClient, input: AuthenticatedJob) {
  const identity = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM servers WHERE id = ${input.serverId} AND "agentTokenHash" = ${input.agentTokenHash}
      AND "managementMode" = 'AGENT'
    FOR SHARE`;
  return identity.length > 0;
}

/** Returns whether the credential is current, including for a replayed result. */
export async function completeServerAgentJob(input: AuthenticatedJob & {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}): Promise<boolean> {
  // PostgreSQL refuses U+0000: strip NULs first, make PowerShell's serialized errors text again, then apply at-rest
  // secret masking (`command.maskOutputAtRest`, default true, fail-closed, without truncating).
  const rawStdout = stripNul(input.stdout?.slice(0, AGENT_OUTPUT_LIMIT) ?? "") || null;
  const rawStderr = plainPowerShellErrors(stripNul(input.stderr?.slice(0, AGENT_OUTPUT_LIMIT) ?? "")) || null;
  const masked = await maskOutputAtRestFor({ stdout: rawStdout, stderr: rawStderr });
  const resultData = {
    stdout: masked.stdout,
    stderr: masked.stderr,
    exitCode: Number.isInteger(input.exitCode) ? input.exitCode : 255,
    completedAt: new Date(),
    leaseExpiresAt: null,
  };
  return prisma.$transaction(async (tx) => {
    if (!(await lockAgentIdentity(tx, input))) return false;
    const job = { id: input.jobId, serverId: input.serverId, ...claimCredentialWhere(input.agentTokenHash) };
    await tx.serverAgentJob.updateMany({
      where: { ...job, status: "CLAIMED" },
      data: {
        status: input.exitCode === 0 ? "COMPLETED" : "FAILED",
        ...resultData,
      },
    });
    // CANCELLED + no completedAt is a request, not remote acknowledgement.
    await tx.serverAgentJob.updateMany({
      where: { ...job, status: "CANCELLED", completedAt: null },
      data: { status: input.exitCode === 130 ? "CANCELLED" : input.exitCode === 0 ? "COMPLETED" : "FAILED", ...resultData },
    });
    return true;
  });
}

export async function heartbeatServerAgentJob(input: AuthenticatedJob): Promise<
  { ok: true; cancelled: boolean } | { ok: false; reason: "credential_invalidated" }
> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockAgentIdentity(tx, input))) return { ok: false, reason: "credential_invalidated" };
    const job = { id: input.jobId, serverId: input.serverId, ...claimCredentialWhere(input.agentTokenHash) };
    const updated = await tx.serverAgentJob.updateMany({
      where: { ...job, status: "CLAIMED" },
      data: { leaseExpiresAt: new Date(Date.now() + AGENT_JOB_HEARTBEAT_MS) },
    });
    if (updated.count > 0) return { ok: true, cancelled: false };
    const current = await tx.serverAgentJob.findUnique({ where: job, select: { status: true } });
    return { ok: true, cancelled: current?.status === "CANCELLED" };
  });
}
