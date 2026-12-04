import { withServerLifecycleLock } from "./lifecycle-lock";
import { agentAttemptEpoch, agentAttemptId } from "@/lib/command/agent-attempt";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { guardedLinuxAgentRemoval, linuxAgentSelfRemoval, windowsAgentSelfRemoval, withLinuxAgentInstallLock, withWindowsAgentInstallLock } from "./agent-lifecycle-scripts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import { MONITOR_SCRIPT, isUsableMonitorOutput, parseMonitorScriptOutput } from "./monitor";
import { normalizeServerMetrics } from "@/lib/public-status/normalize";
import { writeLatestMetrics } from "@/lib/public-status/latest-writer";
import { createLogger } from "@/lib/logging";
import { assertRequesterMayExecuteCommand } from "@/lib/auth/command-execution-authz";
import { CommandCancellationUnconfirmedError } from "@/lib/command/cancellation-error";
import { AGENT_VERSION, WINDOWS_AGENT_VERSION } from "./agent-version";
import { stripNul } from "@/lib/text/strip-nul";
import { maskOutputAtRestFor } from "@/lib/command/output-masker-settings";

export const AGENT_FRESH_MS = 90_000;
export const AGENT_JOB_HEARTBEAT_MS = 30_000;
/** Both Agent scripts send a metric report at most once per this many seconds. */
export const AGENT_METRICS_INTERVAL_SECONDS = 60;
const logger = createLogger("server-agent");
const AGENT_LEGACY_CLAIMED_STALE_MS = AGENT_FRESH_MS;
/** How long past its own timeout a PENDING job may still be claimed (the caller's own grace is 10 s). */
const AGENT_PENDING_GRACE_MS = 60_000;
/** An unchanged idle heartbeat touches the servers row at most this often. */
const AGENT_HEARTBEAT_WRITE_INTERVAL_MS = 30_000;
/** Expired jobs retired per claim, so one claim never has to sweep a long backlog. */
const AGENT_STALE_PENDING_SWEEP = 20;
const AGENT_OUTPUT_LIMIT = 8 * 1_048_576;
/** Capabilities actually implemented by both the Linux (Python) and Windows (PowerShell) agents. */
const AGENT_CAPABILITIES = ["metrics", "command"] as const;
/** The Linux Agent also installs the hub's build itself (see agentSelfUpdateFor). */
const LINUX_AGENT_CAPABILITIES = [...AGENT_CAPABILITIES, "self-update"] as const;
export const AGENT_WINDOWS_TASK_NAME = "VControlHubAgent";
/**
 * Removal over SSH, for when the Agent cannot remove itself: synchronous (the
 * Agent is not the one running it), so the exit code says whether it worked.
 */
export const AGENT_SSH_CLEANUP_SCRIPT = [
  "set -e",
  "if [ -e /etc/systemd/system/vcontrolhub-agent.service ] || systemctl is-active --quiet vcontrolhub-agent.service; then systemctl disable --now vcontrolhub-agent.service; fi",
  "rm -f /etc/systemd/system/vcontrolhub-agent.service",
  "rm -rf /opt/vcontrolhub-agent",
  "systemctl daemon-reload",
].join("\n");

/**
 * .NET before 4.7 (Windows Server 2016) offers only TLS 1.0/1.1 by default,
 * which the hub's edge refuses. Adds TLS 1.2 there; SystemDefault (0) on newer
 * systems is left alone so they keep TLS 1.3.
 */
const POWERSHELL_ENABLE_TLS12 = "$tlsProtocols = [int][Net.ServicePointManager]::SecurityProtocol; if ($tlsProtocols -ne 0) { [Net.ServicePointManager]::SecurityProtocol = $tlsProtocols -bor 3072 }";

/** `script` as root: directly for a root login, else through passwordless sudo (cloud images log in as ubuntu, opc, ec2-user…). */
function asRoot(script: string) {
  const quoted = shellQuote(script);
  return `if [ "$(id -u)" -eq 0 ]; then sh -c ${quoted}; elif command -v sudo >/dev/null 2>&1; then sudo -n sh -c ${quoted}; else echo "The Agent needs a root login or passwordless sudo" >&2; exit 1; fi`;
}

/** Abortable sleep on the global timer (so it follows fake timers in tests). */
function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function authenticateServerAgent(token: string) {
  const match = /^vca_([^_]+)_([A-Za-z0-9_-]{32,})$/.exec(token);
  if (!match) return null;
  const server = await prisma.server.findUnique({ where: { id: match[1] }, select: { id: true, managementMode: true, operatingSystem: true, agentTokenHash: true } });
  if (!server || server.managementMode !== "AGENT") return null;
  if (match[2]!.startsWith("install-") && server.agentTokenHash !== tokenHash(token))
    return authenticatePendingInstallation(server.id, token);
  if (!server.agentTokenHash) return null;
  const actual = Buffer.from(tokenHash(token), "hex");
  const expected = Buffer.from(server.agentTokenHash, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { id: server.id, operatingSystem: server.operatingSystem, agentTokenHash: server.agentTokenHash };
}

const installBindingSelect = {
  id: true, teamId: true, host: true, port: true, username: true, managementMode: true, operatingSystem: true,
  hostKeySha256: true, agentTokenHash: true, enabled: true,
} as const;
type InstallBinding = Prisma.ServerGetPayload<{ select: typeof installBindingSelect }>;

function installProof(server: InstallBinding, token: string, expires: number) {
  const fields = Object.keys(installBindingSelect) as Array<keyof InstallBinding>;
  return createHmac("sha256", config.auth.secret).update(JSON.stringify(["linux-agent-install", expires, token, ...fields.map(field => server[field])])).digest("hex");
}

// The running candidate proves possession over HTTPS. The pending proof is
// single-use, short-lived and bound to the old owner, endpoint and identity.
async function authenticatePendingInstallation(id: string, token: string) {
  const key = "agent.install." + id;
  return prisma.$transaction(async tx => {
    const server = await tx.server.findUnique({ where: { id, managementMode: "AGENT", operatingSystem: "LINUX" }, select: installBindingSelect });
    const pending = await tx.setting.findUnique({ where: { key } });
    if (!server) return null;
    const agentTokenHash = tokenHash(token);
    const activated = async () => {
      const row = await tx.server.findUnique({ where: { id, managementMode: "AGENT", agentTokenHash }, select: { id: true, operatingSystem: true } });
      return row && { ...row, agentTokenHash };
    };
    if (!pending) return activated();
    const [timestamp, signature] = pending.value.split(".");
    const expires = Number(timestamp);
    if (!Number.isSafeInteger(expires) || expires <= Date.now() || signature !== installProof(server, token, expires)) return null;
    if (!(await tx.setting.deleteMany({ where: { key, value: pending.value } })).count) return activated();
    await tx.server.update({ where: server, data: { ...resetAgentForModeChange(), agentTokenHash }, select: { id: true, operatingSystem: true, agentTokenHash: true } });
    return { id: server.id, operatingSystem: server.operatingSystem, agentTokenHash };
  });
}

export { withServerLifecycleLock } from "./lifecycle-lock";

export function resetAgentForModeChange() {
  const cancelled = { status: "CANCELLED" as const, exitCode: 130, leaseExpiresAt: null };
  return {
    agentTokenHash: null, agentLastSeenAt: null, agentVersion: null, agentCapabilities: [],
    agentLastError: null, agentMetricsAt: null, agentMetricsRaw: null,
    agentJobs: { updateMany: [
      { where: { status: "PENDING" }, data: { ...cancelled, completedAt: new Date(), stderr: "Management mode changed before dispatch" } },
      { where: { status: "CLAIMED" }, data: { ...cancelled, completedAt: null, stderr: "Management mode changed after dispatch; remote outcome unknown" } },
    ] },
  } satisfies Prisma.ServerUpdateInput;
}

function generateServerAgentToken(serverId: string) {
  return `vca_${serverId}_${randomBytes(32).toString("base64url")}`;
}

function activateServerAgentToken(where: Prisma.ServerWhereUniqueInput, token: string) {
  return prisma.server.update({
    where: { ...where, managementMode: "AGENT" },
    data: { ...resetAgentForModeChange(), agentTokenHash: tokenHash(token) },
  });
}

export async function issueServerAgentToken(serverId: string, scope: Prisma.ServerWhereInput = {}) {
  const token = generateServerAgentToken(serverId);
  await activateServerAgentToken({ ...scope, id: serverId }, token);
  return token;
}

export async function updateServerAgentHeartbeat(input: {
  serverId: string;
  agentTokenHash: string;
  version?: string;
  capabilities?: string[];
  metricsRaw?: string;
  error?: string | null;
}) {
  const now = new Date();
  const version = input.version?.slice(0, 64);
  const lastError = input.error?.slice(0, 1000) || null;
  // An idle Agent polls every 5 s; rewriting the wide servers row (credential
  // columns included) on each poll bloated the table (A2-04). Only a changed
  // fact, a metrics report, or a 30 s old heartbeat touches the row.
  const identity = { id: input.serverId, managementMode: "AGENT" as const, agentTokenHash: input.agentTokenHash };
  const current = await prisma.server.findUnique({
    where: identity,
    select: { agentLastSeenAt: true, agentVersion: true, agentCapabilities: true, agentLastError: true },
  });
  if (!current) return false;
  // Preserve previously reported capabilities when a lightweight job heartbeat omits them
  // so Windows or feature-scoped agents are not overwritten with the Linux default set.
  const capabilities = (
    input.capabilities ?? (current.agentCapabilities.length > 0 ? current.agentCapabilities : [...AGENT_CAPABILITIES])
  ).slice(0, 20);
  const heartbeatFresh = current.agentLastSeenAt ? now.getTime() - current.agentLastSeenAt.getTime() < AGENT_HEARTBEAT_WRITE_INTERVAL_MS : false;
  const unchanged = heartbeatFresh
    && (version === undefined || current.agentVersion === version)
    && current.agentLastError === lastError
    && current.agentCapabilities.length === capabilities.length
    && current.agentCapabilities.every((item, index) => item === capabilities[index]);
  if (!unchanged || input.metricsRaw) {
    const written = await prisma.server.updateMany({
      where: identity,
      data: {
        agentLastSeenAt: now,
        agentVersion: version,
        agentCapabilities: capabilities,
        agentLastError: lastError,
        ...(input.metricsRaw
          ? { agentMetricsRaw: input.metricsRaw.slice(0, 64_000), agentMetricsAt: now }
          : {}),
      },
    });
    if (!written.count) return false;
  }
  // A Windows node is created "needs attention" until its Agent is in place
  // (there is no SSH check to run). Its first heartbeat is that proof; the
  // node stayed unselectable as a command target without it.
  await prisma.server.updateMany({
    where: { ...identity, operatingSystem: "WINDOWS", onboardingStatus: "NEEDS_ATTENTION" },
    data: { onboardingStatus: "READY", onboardingLastError: null },
  });
  if (input.metricsRaw) await recordAgentLatestMetrics(input.serverId, input.metricsRaw.slice(0, 64_000), now);
  return true;
}

/**
 * Normalised copy of an Agent report for the status board. An unusable
 * report is recorded as a collection failure, not as zeros; a failed write
 * only logs, the heartbeat itself has already been stored.
 */
async function recordAgentLatestMetrics(serverId: string, raw: string, at: Date) {
  try {
    const metrics = parseMonitorScriptOutput(raw);
    const usable = isUsableMonitorOutput(raw, metrics);
    await writeLatestMetrics([
      usable
        ? {
            serverId,
            checkedAt: at,
            online: true,
            intervalSeconds: AGENT_METRICS_INTERVAL_SECONDS,
            metrics: { sampledAt: at, source: "agent", values: normalizeServerMetrics(metrics) },
          }
        : { serverId, checkedAt: at, online: false, offlineReason: "collect_failed", intervalSeconds: AGENT_METRICS_INTERVAL_SECONDS },
    ]);
  } catch (error) {
    logger.warn("agent latest metric upsert failed", { serverId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Store an Agent's result for one of its jobs.
 *
 * The result is fenced on the credential that delivered it: the server row must
 * still be in Agent mode with this exact token digest, read `FOR SHARE` in the
 * same transaction as the writes. A poll authenticated just before the token was
 * rotated, or before the node was switched back to SSH (which cancels every job
 * through resetAgentForModeChange), would otherwise land a stale result on a job
 * the new identity owns. Returns whether the fence held.
 */
export async function completeServerAgentJob(input: {
  serverId: string;
  /** Digest of the Agent token that authenticated this poll. */
  agentTokenHash: string;
  jobId: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}): Promise<boolean> {
  // PostgreSQL refuses U+0000: strip NULs first, then apply at-rest secret masking
  // (`command.maskOutputAtRest`, default true, fail-closed, without truncating).
  const rawStdout = stripNul(input.stdout?.slice(0, AGENT_OUTPUT_LIMIT) ?? "") || null;
  const rawStderr = stripNul(input.stderr?.slice(0, AGENT_OUTPUT_LIMIT) ?? "") || null;
  const masked = await maskOutputAtRestFor({ stdout: rawStdout, stderr: rawStderr });
  const resultData = {
    stdout: masked.stdout,
    stderr: masked.stderr,
    exitCode: Number.isInteger(input.exitCode) ? input.exitCode : 255,
    completedAt: new Date(),
    leaseExpiresAt: null,
  };
  return prisma.$transaction(async (tx) => {
    const identity = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM servers WHERE id = ${input.serverId} AND "agentTokenHash" = ${input.agentTokenHash}
        AND "managementMode" = 'AGENT'
      FOR SHARE`;
    if (!identity.length) return false;
    await tx.serverAgentJob.updateMany({
      where: { id: input.jobId, serverId: input.serverId, status: "CLAIMED" },
      data: {
        status: input.exitCode === 0 ? "COMPLETED" : "FAILED",
        ...resultData,
      },
    });
    // CANCELLED + no completedAt is a request, not remote acknowledgement.
    await tx.serverAgentJob.updateMany({
      where: { id: input.jobId, serverId: input.serverId, status: "CANCELLED", completedAt: null },
      data: { status: input.exitCode === 130 ? "CANCELLED" : input.exitCode === 0 ? "COMPLETED" : "FAILED", ...resultData },
    });
    return true;
  });
}

export async function heartbeatServerAgentJob(input: {
  serverId: string;
  jobId: string;
}): Promise<boolean> {
  const leaseExpiresAt = new Date(Date.now() + AGENT_JOB_HEARTBEAT_MS);
  const updated = await prisma.serverAgentJob.updateMany({
    where: { id: input.jobId, serverId: input.serverId, status: "CLAIMED" },
    data: { leaseExpiresAt },
  });
  if (updated.count > 0) return false;
  const current = await prisma.serverAgentJob.findUnique({
    where: { id: input.jobId },
    select: { serverId: true, status: true },
  });
  return current?.serverId === input.serverId && current.status === "CANCELLED";
}

/**
 * The oldest PENDING job of a server that an Agent may still run: created less
 * than its own timeout and the grace ago.
 *
 * The columns hold UTC wall time, so the clock they are compared with is UTC
 * wall time too. A bare `now()` is a timestamptz, and PostgreSQL then reads
 * "createdAt" in the session's zone — hours off on a database not set to UTC:
 * in Asia/Shanghai every job with less than eight hours to live counted as
 * expired, so behind a backlog of expired jobs a fresh one waited until the
 * whole backlog was swept; west of UTC an expired job counted as live.
 */
export async function findLivePendingAgentJobId(
  tx: { $queryRaw: typeof prisma.$queryRaw },
  serverId: string,
): Promise<string | undefined> {
  const live = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "server_agent_jobs"
    WHERE "serverId" = ${serverId} AND status = 'PENDING'
      AND "createdAt" + ("timeoutMs" + ${AGENT_PENDING_GRACE_MS}) * interval '1 millisecond' > ${DB_UTC_NOW}
    ORDER BY "createdAt" ASC
    LIMIT 1`;
  return live[0]?.id;
}

export async function claimNextServerAgentJob(serverId: string, authenticatedHash: string) {
  return prisma.$transaction(async (tx) => {
    const identity = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM servers WHERE id = ${serverId} AND "managementMode" = 'AGENT'
        AND enabled AND "agentTokenHash" = ${authenticatedHash}
        AND NOT EXISTS (SELECT 1 FROM teams WHERE id = servers."teamId" AND "deletedAt" IS NOT NULL)
      FOR SHARE`;
    if (!identity.length) return null;
    const now = new Date();
    await tx.serverAgentJob.updateMany({
      where: {
        serverId,
        status: "CLAIMED",
        OR: [
          { leaseExpiresAt: { lt: now } },
          {
            leaseExpiresAt: null,
            claimedAt: { lt: new Date(now.getTime() - AGENT_LEGACY_CLAIMED_STALE_MS) },
          },
        ],
      },
      // An expired lease means the control plane lost contact, not that the
      // remote process stopped (an Agent blocked on a slow request keeps
      // running its command). Record a cancellation REQUEST — no completedAt —
      // so a live Agent stops the process and acknowledges via its next
      // heartbeat, and nobody reads this as a finished job and runs it again.
      data: {
        status: "CANCELLED",
        stderr: "Agent job lease expired; awaiting Agent cancellation acknowledgement",
        exitCode: 124,
        completedAt: null,
        leaseExpiresAt: null,
      },
    });
    // The caller waits for its job for the job's own timeout and a little grace, then cancels it; a PENDING job older
    // than that outlived a caller that could not (the hub restarted, the database was away). An Agent back from a
    // long outage must not run such a job hours later with nobody waiting for the result.
    let next = await tx.serverAgentJob.findFirst({
      where: { serverId, status: "PENDING" },
      orderBy: { createdAt: "asc" },
    });
    for (let skipped = 0; next && now.getTime() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS && skipped < AGENT_STALE_PENDING_SWEEP; skipped += 1) {
      await tx.serverAgentJob.updateMany({
        where: { id: next.id, status: "PENDING" },
        data: { status: "CANCELLED", stderr: "Agent job expired before an Agent claimed it", exitCode: 124, completedAt: now, leaseExpiresAt: null },
      });
      next = await tx.serverAgentJob.findFirst({
        where: { serverId, status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
    }
    // A bounded sweep may leave another expired row at its head. Never claim
    // it merely because the sweep budget ran out — but do not make a fresh job
    // wait one poll per stale row either: skip past the backlog to the first
    // job that can still run; the next polls keep sweeping the rest.
    if (next && Date.now() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS) {
      const liveId = await findLivePendingAgentJobId(tx, serverId);
      next = liveId ? await tx.serverAgentJob.findFirst({ where: { id: liveId, status: "PENDING" } }) : null;
    }
    if (!next || Date.now() - next.createdAt.getTime() > next.timeoutMs + AGENT_PENDING_GRACE_MS) return null;
    if (next.commandTargetId) {
      const target = await tx.commandTarget.findUnique({
        where: { id: next.commandTargetId, serverId, status: "RUNNING", commandRequest: { status: "RUNNING", executionEpoch: agentAttemptEpoch(next.id) } },
        select: { commandRequest: { select: {
          requesterId: true, teamId: true,
          approvals: { where: { approved: true }, select: { id: true }, take: 1 },
        } } },
      });
      // A fresh Agent poll can arrive long after the executor originally
      // authorized the command. Resolve the creator against this customer's
      // current grants, on the same connection that will commit the claim.
      const request = target?.commandRequest;
      const authorization = request && await assertRequesterMayExecuteCommand(request.requesterId, request.teamId, serverId, {
        requireExecutePermission: request.approvals.length === 0, db: tx,
      });
      if (!authorization?.ok) {
        const stderr = authorization ? `Command dispatch denied: ${authorization.reason}` : "Command target is no longer runnable";
        await tx.serverAgentJob.updateMany({
          where: { id: next.id, status: "PENDING" },
          data: { status: request ? "FAILED" : "CANCELLED", exitCode: request ? 255 : 130, stderr, completedAt: now },
        });
        return null;
      }
    }
    const claimed = await tx.serverAgentJob.updateMany({
      where: { id: next.id, status: "PENDING", createdAt: { gte: new Date(Date.now() - next.timeoutMs - AGENT_PENDING_GRACE_MS) }, timeoutMs: next.timeoutMs },
      data: {
        status: "CLAIMED",
        claimedAt: now,
        leaseExpiresAt: new Date(now.getTime() + AGENT_JOB_HEARTBEAT_MS),
      },
    });
    if (claimed.count !== 1) return null;
    if (next.commandTargetId) {
      const dispatched = await tx.commandTarget.updateMany({
        where: { id: next.commandTargetId, serverId, status: "RUNNING", commandRequest: { status: "RUNNING", executionEpoch: agentAttemptEpoch(next.id) } },
        data: { executionChannel: "AGENT", outcomeUnknown: true },
      });
      if (!dispatched.count) {
        await tx.serverAgentJob.update({
          where: { id: next.id },
          data: { status: "CANCELLED", exitCode: 130, stderr: "Cancelled before Agent dispatch", completedAt: now, leaseExpiresAt: null },
        });
        return null;
      }
    }
    return next;
  });
}

export async function executeCommandWithAgent(input: {
  serverId: string;
  commandTargetId?: string;
  reservation?: { commandRequestId: string; epoch: number; workerId: string; startedAt: Date | null };
  expectedIdentity?: Pick<NonNullable<import("@/lib/ssh/client").SshConnectionParams["expectedIdentity"]>, "tokenHash" | "teamId" | "endpoint">;
  onUnavailable?: (reason: "AGENT_OFFLINE" | "AGENT_UNCLAIMED") => void;
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Clear `server_agent_jobs.stdout` immediately after reading (used by config preview probes). */
  scrubOutputAfterRead?: boolean;
}) {
  const cancelledBeforeDispatch = () => ({ stdout: "", stderr: "Cancelled before Agent dispatch", exitCode: 130, cancelled: true });
  if (input.signal?.aborted) return cancelledBeforeDispatch();
  // Write the parent in the enqueue transaction. A serializable transfer with an older
  // snapshot must retry if a job was just inserted, even one without a CommandTarget.
  const job = await prisma.$transaction(async (tx) => {
    const attempt = input.reservation;
    if (attempt) {
      await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${attempt.commandRequestId} FOR SHARE`;
      const owned = input.commandTargetId && await tx.commandTarget.findFirst({ where: { id: input.commandTargetId, commandRequestId: attempt.commandRequestId, serverId: input.serverId, status: "RUNNING", startedAt: attempt.startedAt, commandRequest: { status: "RUNNING", executionEpoch: attempt.epoch, workerId: attempt.workerId } }, select: { id: true } });
      if (!owned) throw new LeaseLostError(attempt.commandRequestId);
    }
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
      data: { ...(attempt && input.commandTargetId && { id: agentAttemptId(attempt.epoch, input.commandTargetId) }), serverId: input.serverId, commandTargetId: input.commandTargetId, command: input.command, timeoutMs: input.timeoutMs },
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
  // costs two row reads per second for an hour (A2-04).
  let pollMs = 250;
  while (Date.now() < deadline) {
    input.signal?.throwIfAborted();
    const current = await prisma.serverAgentJob.findUnique({ where: { id: job.id } });
    if (!current) throw new CommandCancellationUnconfirmedError();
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
        ...(current.status === "FAILED" && current.claimedAt == null && stderr.startsWith("Command dispatch denied:")
          ? { authzRevoked: true }
          : {}),
      };
    }
    if (current.status === "CANCELLED" && current.completedAt) return { stdout: "", stderr: current.stderr ?? "Agent job cancelled", exitCode: current.exitCode ?? 130, cancelled: current.exitCode === 130 };
    // Never sleep past the deadline: the timeout fires when it says, not up to one poll later.
    await delay(Math.max(50, Math.min(pollMs, deadline - Date.now())), input.signal);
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
  return awaitAgentCancellation(job.id, input.serverId, "Agent command timed out after dispatch; awaiting cancellation acknowledgement");
  } catch (error) {
    if (!input.signal?.aborted) throw error;
    try {
    const pending = await withAgentCancellationDeadline(prisma.serverAgentJob.updateMany({
      where: { id: job.id, serverId: input.serverId, status: "PENDING" },
      data: { status: "CANCELLED", stderr: "Cancelled before Agent dispatch", exitCode: 130, completedAt: new Date(), leaseExpiresAt: null },
    }));
    if (pending.count > 0) return { stdout: "", stderr: "Cancelled before Agent dispatch", exitCode: 130, cancelled: true };
    } catch { /* Any control-plane failure leaves cancellation unconfirmed. */ }
    return awaitAgentCancellation(job.id, input.serverId, "Awaiting remote Agent cancellation acknowledgement");
  }
}

/** Agents heartbeat every 20 seconds and allow five seconds for shutdown. */
const AGENT_CANCEL_ACK_MS = 35_000;

/**
 * Ask the Agent to stop a dispatched job and wait for its own report. A job
 * already finished by the Agent returns its real result. Without a report the
 * remote outcome is unknown: CommandCancellationUnconfirmedError — never a
 * synthetic failure that would invite a retry or an SSH fallback.
 */
async function awaitAgentCancellation(jobId: string, serverId: string, reason: string) {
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
      await delay(500);
    }
  } catch { /* Any control-plane failure leaves cancellation unconfirmed. */ }
  throw new CommandCancellationUnconfirmedError();
}

async function withAgentCancellationDeadline<T>(query: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([query, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Agent cancellation lookup deadline exceeded")), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}

export function buildAgentPython(hubUrl: string, token: string, recoveryScript?: string) {
  const endpoint = new URL("/api/agent/v1/poll", hubUrl).toString();
  return `#!/usr/bin/env python3
import base64, hashlib, tempfile, http.client, json, os, pwd, signal, subprocess, sys, threading, time, urllib.parse
ENDPOINT=${JSON.stringify(endpoint)}
TOKEN=${JSON.stringify(token)}
MONITOR=${JSON.stringify(MONITOR_SCRIPT)}
VERSION=${JSON.stringify(AGENT_VERSION)}
CAPABILITIES=${JSON.stringify([...LINUX_AGENT_CAPABILITIES])}
HEARTBEAT_SECONDS=20
OUTPUT_LIMIT=8388608
ERROR_LIMIT=1048576
# After the shell ends, how long a process it left in the background may keep
# the output pipes before the job is reported without waiting for it.
OUTPUT_GRACE_SECONDS=10
UPDATE_RETRY_SECONDS=600
REJECTED="Agent result rejected by the hub"
# Split so that the only line holding the joined text is a template's TOKEN line.
PLACEHOLDER="__VCH_"+"AGENT_TOKEN__"
SCRIPT=os.path.realpath(sys.argv[0])
# Jobs run in bash where there is one, as they do over SSH (root's login shell
# on most systems): through /bin/sh (dash on Debian/Ubuntu) "set -o pipefail"
# failed outright and bash syntax ({1..3}, [[ ]]) gave other results.
SHELL="/bin/bash" if os.access("/bin/bash", os.X_OK) else "/bin/sh"
def job_environment():
    # A login's environment and directory, as SSH gives a command: systemd
    # starts a root service with no HOME, so "$HOME/.ssh" (the key install
    # template) was "/.ssh", and jobs ran in / instead of the home directory.
    env=dict(os.environ)
    try:
        account=pwd.getpwuid(os.getuid())
        for key, value in (("HOME", account.pw_dir), ("USER", account.pw_name), ("LOGNAME", account.pw_name)):
            if not env.get(key): env[key]=value
    except KeyError: pass
    if not env.get("SHELL"): env["SHELL"]=SHELL
    return env, (env["HOME"] if os.path.isdir(env.get("HOME") or "") else "/")
JOB_ENV, JOB_DIR = job_environment()
receipt_dir=os.path.dirname(SCRIPT)
receipt_path=os.path.join(receipt_dir,"receipt-"+hashlib.sha256(TOKEN.encode()).hexdigest()+".json")
def save_receipt(value):
    if value is None:
        try: os.unlink(receipt_path)
        except FileNotFoundError: pass
    else:
        fd,name=tempfile.mkstemp(dir=receipt_dir,prefix=".receipt-")
        try:
            with os.fdopen(fd,"w") as f:
                json.dump(value,f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(name,receipt_path)
        finally:
            if os.path.exists(name): os.unlink(name)
    directory=os.open(receipt_dir,os.O_DIRECTORY)
    try: os.fsync(directory)
    finally: os.close(directory)
try:
    with open(receipt_path) as f: pending=json.load(f)
except FileNotFoundError: pending=None
receipt_saved=True
authenticated=False
last_metrics=None
metrics_error=None
update_error=None
update_failed={}
stopping=False
# Above zero while a command is being started or its result is put together.
defer_stop=0
parts=urllib.parse.urlsplit(ENDPOINT)
conn=None
class HubStatus(Exception):
    def __init__(self, status):
        Exception.__init__(self, "hub returned %s" % status)
        self.status=status
class AgentStop(BaseException):
    pass
def on_stop(signum, frame):
    # systemd stops or restarts the service: stop the job, report it, leave.
    global stopping
    if stopping: return
    stopping=True
    # Raised between starting a command and watching it, the stop left run()
    # with the command still running and no result: nobody ended it and the
    # hub waited out its lease. There it is only noted; run() acts on it.
    if defer_stop: return
    raise AgentStop()
def connect(timeout=35):
    cls=http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    return cls(parts.hostname, parts.port, timeout=timeout)
def text(value):
    if value is None: return ""
    return value.decode(errors="replace") if isinstance(value, bytes) else value
def post(payload, timeout=35):
    global conn
    body=json.dumps(payload).encode()
    if conn is None: conn=connect(timeout)
    try:
        # Named explicitly: edge networks block some library defaults (Python-urllib).
        conn.request("POST", parts.path, body, {"Authorization":"Bearer "+TOKEN,"Content-Type":"application/json","Content-Length":str(len(body)),"User-Agent":"VControlHub-Agent/"+VERSION+" (linux)"})
        response=conn.getresponse(); data=response.read()
    except BaseException:
        # http.client resets itself only on ConnectionError: after a read
        # timeout every later request raised CannotSendRequest, and a job's
        # heartbeats (cancellation, metrics) failed until the job ended.
        try: conn.close()
        except Exception: pass
        conn=None
        raise
    if response.status != 200: raise HubStatus(response.status)
    return json.loads(text(data) or "{}")
def fit(value, limit):
    # The hub caps the JSON body, where escapes grow non-ASCII and control
    # characters up to six bytes each: cut by the encoded size.
    value=text(value)[:limit]
    while value and len(json.dumps(value)) > limit+2: value=value[:len(value)*4//5]
    return value
def metrics_due():
    return last_metrics is None or time.monotonic()-last_metrics >= 60
def collect_metrics():
    # A slow or failing collection must not cost the heartbeat.
    global metrics_error
    try:
        result=subprocess.run(["/bin/sh","-c",MONITOR],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15)
        metrics_error=None
        return text(result.stdout)[:64000]
    except Exception as exc:
        metrics_error=("metrics collection failed: %s" % exc)[:1000]
        return None
class Capture(object):
    # One pipe read on its own thread, keeping at most \`limit\` bytes: a command
    # that floods its output cannot exhaust the agent's memory.
    def __init__(self, stream, limit):
        self.limit=limit
        self.data=bytearray()
        self.thread=threading.Thread(target=self.pump, args=(stream,))
        self.thread.daemon=True
        self.thread.start()
    def pump(self, stream):
        try:
            while True:
                chunk=stream.read1(65536)
                if not chunk: break
                room=self.limit-len(self.data)
                if room > 0: self.data+=chunk[:room]
        except Exception: pass
        finally:
            try: stream.close()
            except Exception: pass
    def wait(self, seconds):
        self.thread.join(max(0, seconds))
        return not self.thread.is_alive()
    def release(self):
        # Reported: keep draining a pipe a background process still holds, store nothing.
        self.limit=0
        self.data=bytearray()
def terminate(proc, captures, force=False):
    # The whole group: the shell may have exited while children still own its pipes.
    for sig in ((signal.SIGKILL,) if force else (signal.SIGTERM, signal.SIGKILL)):
        try: os.killpg(proc.pid, sig)
        except OSError: pass
        end=time.monotonic()+5
        try: proc.wait(timeout=5)
        except subprocess.TimeoutExpired: continue
        if all(capture.wait(end-time.monotonic()) for capture in captures): return
def job_heartbeat(job):
    # A long job keeps the hub's metrics fresh too: without them the node read
    # as offline (metrics older than 3 minutes) while its heartbeat arrived.
    global last_metrics
    payload={"version":VERSION,"capabilities":CAPABILITIES,"heartbeatJobId":job["id"]}
    if metrics_due():
        last_metrics=time.monotonic()
        raw=collect_metrics()
        if raw is not None: payload["metricsRaw"]=raw
    return payload
def run(job):
    global defer_stop
    timeout_seconds=max(1,min(int(job.get("timeoutMs",60000))/1000,3600))
    defer_stop+=1
    try:
        proc=subprocess.Popen([SHELL,"-c",job["command"]],env=JOB_ENV,cwd=JOB_DIR,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    except OSError as exc:
        # A command that cannot start (one argument over 128 KiB: E2BIG) is
        # reported as failed. Unreported, the hub waited out the job's timeout.
        defer_stop-=1
        return {"jobId":job["id"],"stdout":"","stderr":fit("Agent could not start the command: %s" % exc,ERROR_LIMIT),"exitCode":126}
    out=Capture(proc.stdout,OUTPUT_LIMIT)
    err=Capture(proc.stderr,ERROR_LIMIT)
    # Monotonic: a clock step during the job must not stretch or cut its time.
    deadline=time.monotonic()+timeout_seconds
    outcome=None
    held=False
    try:
        defer_stop-=1
        # A stop that arrived while the command was being started.
        if stopping: raise AgentStop()
        while True:
            remaining=deadline-time.monotonic()
            if remaining <= 0:
                outcome="timed out"
                break
            try:
                proc.wait(timeout=min(HEARTBEAT_SECONDS,remaining))
                break
            except subprocess.TimeoutExpired:
                pass
            if time.monotonic() >= deadline:
                outcome="timed out"
                break
            try:
                heartbeat=post(job_heartbeat(job))
            except HubStatus as exc:
                # Only 401 proves the hub revoked the agent token; 403 may come from
                # a transient WAF/CDN challenge and must be retried instead of exiting.
                if exc.status == 401:
                    terminate(proc,(out,err),force=True)
                    sys.exit(0)
                heartbeat={}
            except Exception:
                heartbeat={}
            if heartbeat.get("cancelled"):
                outcome="cancelled"
                break
        if outcome is None:
            # The shell has ended. A process it left in the background may hold
            # the output pipes for as long as it runs: reading to their end
            # waited for it, until the job's timeout killed it.
            grace_end=time.monotonic()+min(OUTPUT_GRACE_SECONDS,max(0,deadline-time.monotonic()))
            held=not (out.wait(grace_end-time.monotonic()) and err.wait(grace_end-time.monotonic()))
        # From here the result is put together: a stop now is noted, and the
        # caller hands the result in before it leaves.
        defer_stop+=1
    except AgentStop:
        outcome="stopped"
        defer_stop+=1
    if outcome is not None: terminate(proc,(out,err))
    code=proc.poll()
    # A signal shows as a negative code; the hub takes 0-255, as a shell reports it.
    if code is None: code=137
    elif code < 0: code=min(255,128-code)
    result={"jobId":job["id"],"stdout":fit(bytes(out.data),OUTPUT_LIMIT),"stderr":fit(bytes(err.data),ERROR_LIMIT),"exitCode":code}
    if outcome == "cancelled": result.update(stderr="Agent command cancelled",exitCode=130)
    elif outcome == "timed out": result.update(stderr="Agent command timed out",exitCode=124)
    elif outcome == "stopped": result.update(stderr="Agent stopped (service stop or restart) while the command ran",exitCode=143)
    elif held: result["stderr"]=fit(result["stderr"]+("\\n" if result["stderr"] else "")+"[agent] output written after the command ended was not collected: a process it left in the background kept the output open",ERROR_LIMIT)
    out.release()
    err.release()
    defer_stop-=1
    return result
def apply_update(update):
    # The hub's build with this agent's own token, swapped in place: the
    # process restarts itself (same PID), so the service is not restarted and
    # processes that jobs left running are not killed with it.
    global update_error
    version=str(update.get("version") or "")
    if not version or version == VERSION: return
    if time.monotonic()-update_failed.get(version,-UPDATE_RETRY_SECONDS) < UPDATE_RETRY_SECONDS: return
    temp=SCRIPT+".new"
    try:
        lines=base64.b64decode(update["script"]).decode("utf-8").split("\\n")
        marks=[i for i, line in enumerate(lines) if line.startswith("TOKEN=")]
        if len(marks) != 1 or lines[marks[0]] != "TOKEN="+json.dumps(PLACEHOLDER): raise ValueError("no token placeholder")
        if "VERSION="+json.dumps(version) not in lines: raise ValueError("version mismatch")
        lines[marks[0]]="TOKEN="+json.dumps(TOKEN)
        source="\\n".join(lines)
        compile(source, SCRIPT, "exec")
        fd=os.open(temp, os.O_WRONLY|os.O_CREAT|os.O_TRUNC, 0o700)
        with os.fdopen(fd, "w") as handle:
            handle.write(source)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, 0o700)
        os.replace(temp, SCRIPT)
    except Exception as exc:
        update_error=("self-update to %s failed: %s" % (version, exc))[:1000]
        update_failed[version]=time.monotonic()
        try: os.unlink(temp)
        except OSError: pass
        return
    try:
        if conn: conn.close()
    except Exception: pass
    try:
        os.execv(sys.executable, [sys.executable, SCRIPT])
    except OSError as exc:
        update_error=("self-update to %s installed; restart failed: %s" % (version, exc))[:1000]
        update_failed[version]=time.monotonic()
def shutdown():
    # Hand in a finished job's result without taking a new job, then leave.
    global conn
    if pending is not None:
        try:
            conn=None
            if not receipt_saved: save_receipt(pending)
            post({"version":VERSION,"capabilities":CAPABILITIES,"result":pending,"stopping":True}, timeout=10)
            save_receipt(None)
        except BaseException: pass
    sys.exit(0)
try: signal.signal(signal.SIGTERM, on_stop)
except ValueError: pass
while True:
    try:
        try:
            payload={"version":VERSION,"capabilities":CAPABILITIES}
            if pending is not None:
                if not receipt_saved:
                    save_receipt(pending)
                    receipt_saved=True
                payload["result"]=pending
            if metrics_due():
                last_metrics=time.monotonic()
                raw=collect_metrics()
                if raw is not None: payload["metricsRaw"]=raw
            problems=[problem for problem in (metrics_error, update_error) if problem]
            if problems: payload["error"]="; ".join(problems)[:1000]
            recent=[version for version, at in update_failed.items() if time.monotonic()-at < UPDATE_RETRY_SECONDS]
            if recent: payload["updateFailed"]=recent[-1]
            try:
                message=post(payload)
                ${recoveryScript ? `if not authenticated:
                    try: os.remove(${JSON.stringify(recoveryScript)})
                    except OSError: pass
                ` : ""}authenticated=True
            except HubStatus as exc:
                if exc.status == 400 and pending is not None:
                    # Send a bounded failure receipt if the hub rejects the original payload.
                    receipt_saved=False
                    pending={"jobId":pending["jobId"],"stdout":"","stderr":REJECTED,"exitCode":1}
                raise
            if pending is not None: save_receipt(None)
            pending=None
            job=message.get("job")
            if job:
                pending=run(job)
                receipt_saved=False
                save_receipt(pending)
                receipt_saved=True
            elif message.get("update"): apply_update(message["update"])
            else: time.sleep(max(1,min(int(message.get("pollAfterMs",5000))/1000,30)))
            if stopping: shutdown()
        except Exception as exc:
            try:
                if conn: conn.close()
            except Exception: pass
            conn=None
            status=getattr(exc,"status",None)
            # A new install starts before SSH confirms it and the hub activates
            # its token. systemd retries a first failure, but leaves a revoked
            # installation stopped after its first authenticated poll. Only 401
            # indicates token revocation; 403 (e.g. Cloudflare/WAF) backs off.
            if status == 401:${recoveryScript ? `
                if not authenticated and os.path.isfile(${JSON.stringify(recoveryScript)}):
                    subprocess.call(["systemd-run","--quiet","/bin/sh",${JSON.stringify(recoveryScript)}])` : ""}
                sys.exit(0 if authenticated else 1)
            time.sleep(30 if status in (403, 429) else 5)
    except AgentStop:
        shutdown()
`;
}

/** Stands in for the token in a self-update template; the Agent puts its own back. */
export const AGENT_TOKEN_PLACEHOLDER = "__VCH_AGENT_TOKEN__";

/**
 * The hub's Linux Agent build for an Agent that runs another one and can
 * install it (1.5.0 on), or null. Offered only on an idle poll, so no job is
 * running, and only when the Agent reached this hub at the address the build
 * would point it to: a changed hub address must not move every Agent at once
 * to an address their networks may not reach. An Agent that failed to install
 * this version says so and is left alone until it asks again.
 */
export function agentSelfUpdateFor(report: {
  version?: string;
  capabilities?: string[];
  updateFailed?: string;
  requestHost?: string | null;
}): { version: string; script: string } | null {
  if (!report.capabilities?.includes("self-update")) return null;
  if (!report.version || report.version === AGENT_VERSION || report.updateFailed === AGENT_VERSION) return null;
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) return null;
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return null;
  const requestHostname = report.requestHost?.split(",")[0]?.trim().toLowerCase().replace(/:\d+$/, "");
  if (!requestHostname || requestHostname !== parsed.hostname.toLowerCase()) return null;
  return {
    version: AGENT_VERSION,
    script: Buffer.from(buildAgentPython(hubUrl, AGENT_TOKEN_PLACEHOLDER)).toString("base64"),
  };
}

/**
 * PowerShell 5.1 agent for Windows nodes (Windows 10 / Server 2016+). It speaks
 * the exact same poll protocol as the Linux Python agent: polls
 * /api/agent/v1/poll with a Bearer token, executes jobs through
 * `cmd /c` (with `chcp 65001` so UTF-8 output round-trips), heartbeats long
 * jobs every ~20s, and reports metrics in the shared ===SECTION=== format the
 * hub-side monitor parser already understands (see src/lib/server/monitor.ts).
 */
export function buildAgentPowerShell(hubUrl: string, token: string) {
  const endpoint = new URL("/api/agent/v1/poll", hubUrl).toString();
  return [
    "# VControlHub Windows Agent",
    "$ErrorActionPreference = 'Continue'",
    POWERSHELL_ENABLE_TLS12,
    "Add-Type -AssemblyName System.Net.Http | Out-Null",
    `$ENDPOINT = ${JSON.stringify(endpoint)}`,
    `$TOKEN = ${JSON.stringify(token)}`,
    `$VERSION = ${JSON.stringify(WINDOWS_AGENT_VERSION)}`,
    "$HEARTBEAT_SECONDS = 20",
    "$OUTPUT_LIMIT = 8388608",
    "$ERROR_LIMIT = 1048576",
    "$REJECTED = 'Agent result rejected by the hub'",
    "$script:LastStatus = 0",
    "",
    "$script:Client = New-Object System.Net.Http.HttpClient",
    "$script:Client.Timeout = [TimeSpan]::FromSeconds(35)",
    "# Named explicitly: edge networks block some library defaults.",
    "$null = $script:Client.DefaultRequestHeaders.TryAddWithoutValidation('User-Agent', 'VControlHub-Agent/' + $VERSION + ' (windows)')",
    "",
    "function Invoke-AgentPost {",
    "  param([string]$Json)",
    "  $script:LastStatus = 0",
    "  $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, $ENDPOINT)",
    "  $null = $request.Headers.TryAddWithoutValidation('Authorization', 'Bearer ' + $TOKEN)",
    "  $request.Content = New-Object System.Net.Http.StringContent($Json, [System.Text.Encoding]::UTF8, 'application/json')",
    "  $response = $script:Client.SendAsync($request).GetAwaiter().GetResult()",
    "  try {",
    "    $script:LastStatus = [int]$response.StatusCode",
    "    $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()",
    "    if (-not $response.IsSuccessStatusCode) { throw ('hub returned ' + $script:LastStatus) }",
    "    if ([string]::IsNullOrWhiteSpace($body)) { return $null }",
    "    return ($body | ConvertFrom-Json)",
    "  } finally {",
    "    $request.Dispose()",
    "    $response.Dispose()",
    "  }",
    "}",
    "",
    "function Limit-Text {",
    "  param([string]$Value, [int]$Limit)",
    "  if ($null -eq $Value) { return '' }",
    "  if ($Value.Length -gt $Limit) { $Value = $Value.Substring(0, $Limit) }",
    "  # The hub caps the JSON body: cut by the encoded size, not the character count.",
    "  while ($Value.Length -gt 0 -and [System.Text.Encoding]::UTF8.GetByteCount((ConvertTo-Json $Value -Compress)) -gt $Limit + 2) {",
    "    $Value = $Value.Substring(0, [int][Math]::Floor($Value.Length * 0.8))",
    "  }",
    "  return $Value",
    "}",
    "",
    "# systemd-detect-virt's names for the hypervisors Windows reports by maker and model.",
    "function Get-AgentVirtualization {",
    "  param($System)",
    "  if (-not $System) { return '' }",
    "  $signature = ([string]$System.Manufacturer + ' ' + [string]$System.Model).ToLowerInvariant()",
    "  if ($signature -match 'kvm|qemu|standard pc') { return 'kvm' }",
    "  if ($signature -match 'vmware') { return 'vmware' }",
    "  if ($signature -match 'virtualbox') { return 'oracle' }",
    "  if ($signature -match 'xen') { return 'xen' }",
    "  if ($signature -match 'amazon ec2') { return 'amazon' }",
    "  if ($signature -match 'google') { return 'google' }",
    "  if ($signature -match 'microsoft corporation virtual machine') { return 'microsoft' }",
    "  if ($System.HypervisorPresent) { return '' }",
    "  return 'none'",
    "}",
    "",
    "function Get-AgentMetrics {",
    "  $lines = New-Object System.Collections.Generic.List[string]",
    "  $osInfo = Get-CimInstance Win32_OperatingSystem",
    "  $cpuTotal = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\" -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  $usage = 0.0",
    "  if ($cpuTotal -and $null -ne $cpuTotal.PercentProcessorTime) { $usage = [double]$cpuTotal.PercentProcessorTime }",
    "  if ($usage -lt 0) { $usage = 0 }",
    "  if ($usage -gt 100) { $usage = 100 }",
    "  $lines.Add('===CPU===')",
    "  $lines.Add([string][Environment]::ProcessorCount)",
    "  $lines.Add('0 0 0')",
    "  # Hub parser derives usage from idle/total ticks; emit 100-usage of 100.",
    "  $lines.Add(([string][Math]::Round(100 - $usage, 1)) + ' 100')",
    "  $lines.Add('===MEM===')",
    "  $totalMb = [int][Math]::Round($osInfo.TotalVisibleMemorySize / 1024)",
    "  $freeMb = [int][Math]::Round($osInfo.FreePhysicalMemory / 1024)",
    "  $lines.Add(($totalMb.ToString() + ' ' + ($totalMb - $freeMb).ToString() + ' ' + $freeMb.ToString()))",
    "  $lines.Add('===SWAP===')",
    "  $lines.Add('0 0')",
    "  $lines.Add('===DISK===')",
    "  Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue | ForEach-Object {",
    "    if ($_.Size -gt 0) {",
    "      $total = [Math]::Round($_.Size / 1GB, 1)",
    "      $used = [Math]::Round(($_.Size - $_.FreeSpace) / 1GB, 1)",
    "      $pct = [int][Math]::Round(100 * ($_.Size - $_.FreeSpace) / $_.Size)",
    "      # Mount point is the LAST field — same shape as `df -h --output` rows.",
    "      $lines.Add(('{0}G {1}G {2} {3}' -f $total, $used, $pct, $_.DeviceID))",
    "    }",
    "  }",
    "  $lines.Add('===LOAD===')",
    "  $up = (Get-Date) - $osInfo.LastBootUpTime",
    "  $lines.Add(('up {0} days, {1}:{2}' -f [int][Math]::Floor($up.TotalDays), $up.Hours, $up.Minutes.ToString('00')))",
    "  $lines.Add('===NET===')",
    "  Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Select-Object -First 5 | ForEach-Object {",
    "    $lines.Add(('{0} {1} {2}' -f $_.Name, [long]$_.ReceivedBytes, [long]$_.SentBytes))",
    "  }",
    "  # Host facts, as the Linux script reports them (see host-facts.ts).",
    "  $lines.Add('===SYS===')",
    "  $arch = [string]$env:PROCESSOR_ARCHITECTURE",
    "  if ($arch -eq 'AMD64') { $arch = 'x86_64' } elseif ($arch -eq 'ARM64') { $arch = 'aarch64' } elseif ($arch -eq 'x86') { $arch = 'i686' }",
    "  $lines.Add('arch=' + $arch)",
    "  $lines.Add('kernel=' + [string]$osInfo.Version)",
    "  $lines.Add('os=' + [string]$osInfo.Caption)",
    "  $cpu = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if ($cpu) { $lines.Add('cpu=' + ([string]$cpu.Name).Trim()) }",
    "  $lines.Add('virt=' + (Get-AgentVirtualization (Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue)))",
    "  $lines.Add('procs=' + [string](@(Get-Process -ErrorAction SilentlyContinue)).Count)",
    "  $lines.Add('tcp=' + [string](@(Get-NetTCPConnection -ErrorAction SilentlyContinue)).Count)",
    "  $lines.Add('udp=' + [string](@(Get-NetUDPEndpoint -ErrorAction SilentlyContinue)).Count)",
    "  return ($lines -join [string][char]10)",
    "}",
    "",
    // PowerShell callbacks on pool threads have no runspace. Drain both pipes in
    // .NET, retaining a bounded prefix and continuing to consume excess output.
    `Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
public static class AgentOutput {
    public static async Task<string> Drain(StreamReader reader, int limit) {
        var buffer = new char[4096];
        var prefix = new StringBuilder();
        int count;
        while ((count = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0) {
            prefix.Append(buffer, 0, Math.Min(count, limit - prefix.Length));
        }
        return prefix.ToString();
    }
}
'@`,
    "function Invoke-AgentJob {",
    "  param($Job)",
    "  $timeoutSeconds = [int][Math]::Max(1, [Math]::Min([int]([double]$Job.timeoutMs / 1000), 3600))",
    "  $startInfo = New-Object System.Diagnostics.ProcessStartInfo",
    "  $startInfo.FileName = $env:ComSpec",
    "  $startInfo.Arguments = '/c chcp 65001 >nul & ' + [string]$Job.command",
    "  $startInfo.UseShellExecute = $false",
    "  $startInfo.RedirectStandardOutput = $true",
    "  $startInfo.RedirectStandardError = $true",
    "  $startInfo.CreateNoWindow = $true",
    "  $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8",
    "  $startInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8",
    "  $process = [System.Diagnostics.Process]::Start($startInfo)",
    "  $stdoutTask = [AgentOutput]::Drain($process.StandardOutput, $OUTPUT_LIMIT)",
    "  $stderrTask = [AgentOutput]::Drain($process.StandardError, $ERROR_LIMIT)",
    "  $deadline = [DateTime]::UtcNow.AddSeconds($timeoutSeconds)",
    "  $lastHeartbeat = [DateTime]::UtcNow",
    "  $cancelled = $false",
    "  while (-not $process.HasExited) {",
    "    if ([DateTime]::UtcNow -ge $deadline) { break }",
    "    if (([DateTime]::UtcNow - $lastHeartbeat).TotalSeconds -ge $HEARTBEAT_SECONDS) {",
    "      try {",
    "        $beatPayload = @{ version = $VERSION; capabilities = @('metrics', 'command'); heartbeatJobId = [string]$Job.id }",
    "        # A long job keeps the hub's metrics fresh too (they expire after 3 minutes).",
    "        if (([DateTime]::UtcNow - $script:lastMetrics).TotalSeconds -ge 60) {",
    "          $script:lastMetrics = [DateTime]::UtcNow",
    "          try { $raw = Get-AgentMetrics; if ($raw) { $beatPayload['metricsRaw'] = $raw.Substring(0, [Math]::Min(64000, $raw.Length)) } } catch { }",
    "        }",
    "        $beat = Invoke-AgentPost (($beatPayload | ConvertTo-Json -Compress))",
    "        if ($beat -and $beat.cancelled) { $cancelled = $true; break }",
    "      } catch {",
    "        if ($script:LastStatus -eq 401) { $cancelled = $true; break }",
    "      }",
    "      $lastHeartbeat = [DateTime]::UtcNow",
    "    }",
    "    Start-Sleep -Milliseconds 500",
    "  }",
    "  $timedOut = $false",
    "  if (-not $process.HasExited) {",
    "    $timedOut = -not $cancelled",
    "    $null = & $env:ComSpec /c ('taskkill /PID ' + $process.Id + ' /T /F >nul 2>&1')",
    "    try { $process.Kill() } catch { }",
    "    try { $process.WaitForExit(5000) | Out-Null } catch { }",
    "  }",
    "  $stdout = ''",
    "  $stderr = ''",
    "  # A process the command left in the background holds the output pipes as long",
    "  # as it runs, and reading to their end waited for it (forever for a server).",
    "  # One 10 s budget for both: such a process usually holds stdout and stderr.",
    "  $held = $false",
    "  try { $held = -not [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask), 10000) } catch { }",
    "  if ($stdoutTask.IsCompleted) { try { $stdout = $stdoutTask.Result } catch { } }",
    "  if ($stderrTask.IsCompleted) { try { $stderr = $stderrTask.Result } catch { } }",
    "  # Hub protocol caps exitCode at 255; Windows exit codes are 32-bit.",
    "  $exitCode = $process.ExitCode",
    "  if ($cancelled) { $exitCode = 130; $stderr = 'Agent command cancelled' }",
    "  elseif ($timedOut) { $exitCode = 124; $stderr = 'Agent command timed out' }",
    "  elseif ($exitCode -lt 0 -or $exitCode -gt 255) { $exitCode = 1 }",
    "  if ($held -and -not $cancelled -and -not $timedOut) {",
    "    if ($stderr) { $stderr = $stderr + [string][char]10 }",
    "    $stderr = $stderr + '[agent] the output was not collected: a process the command left in the background kept it open'",
    "  }",
    "  $process.StandardOutput.Close()",
    "  $process.StandardError.Close()",
    "  $process.Dispose()",
    "  if ($script:LastStatus -eq 401) { throw 'Agent authorization revoked' }",
    "  return [ordered]@{ jobId = [string]$Job.id; stdout = (Limit-Text $stdout $OUTPUT_LIMIT); stderr = (Limit-Text $stderr $ERROR_LIMIT); exitCode = $exitCode }",
    "}",
    "",
    "$hash = [Security.Cryptography.SHA256]::Create()",
    "try { $pair = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($TOKEN))).Replace('-', '') } finally { $hash.Dispose() }",
    "$receiptPath = Join-Path $PSScriptRoot ('receipt-' + $pair + '.json')",
    "function Save-Receipt($value) {",
    "  $temp = $receiptPath + '.tmp'",
    "  $bytes = [Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Depth 4 -Compress))",
    "  $file = [IO.File]::Open($temp, 'Create', 'Write', 'None')",
    "  try { $file.Write($bytes,0,$bytes.Length); $file.Flush($true) } finally { $file.Dispose() }",
    "  if ([IO.File]::Exists($receiptPath)) { [IO.File]::Replace($temp,$receiptPath,[NullString]::Value) } else { [IO.File]::Move($temp,$receiptPath) }",
    "}",
    "$pending = if ([IO.File]::Exists($receiptPath)) { [IO.File]::ReadAllText($receiptPath) | ConvertFrom-Json }",
    "$receiptSaved = $true",
    "$lastMetrics = [DateTime]::MinValue",
    "$metricsError = $null",
    "while ($true) {",
    "  $sleepMilliseconds = 5000",
    "  try {",
    `    $payload = [ordered]@{ version = $VERSION; capabilities = @(${[...AGENT_CAPABILITIES].map((c) => `'${c}'`).join(", ")}) }`,
    "    if ($null -ne $pending) { if (!$receiptSaved) { Save-Receipt $pending; $receiptSaved = $true }; $payload['result'] = $pending }",
    "    $now = [DateTime]::UtcNow",
    "    if (($now - $lastMetrics).TotalSeconds -ge 60) {",
    "      $lastMetrics = $now",
    "      try {",
    "        $raw = Get-AgentMetrics",
    "        if ($raw) { $payload['metricsRaw'] = $raw.Substring(0, [Math]::Min(64000, $raw.Length)) }",
    "        $metricsError = $null",
    "      } catch {",
    "        $metricsError = 'metrics collection failed: ' + $_.Exception.Message",
    "      }",
    "    }",
    "    if ($metricsError) { $payload['error'] = $metricsError.Substring(0, [Math]::Min(1000, $metricsError.Length)) }",
    "    try {",
    "      $message = Invoke-AgentPost ($payload | ConvertTo-Json -Depth 6 -Compress)",
    "    } catch {",
    "      if ($script:LastStatus -eq 400 -and $null -ne $pending) {",
    "        # Send a bounded failure receipt if the hub rejects the original payload.",
    "        $receiptSaved = $false",
    "        $pending = [ordered]@{ jobId = $pending.jobId; stdout = ''; stderr = $REJECTED; exitCode = 1 }",
    "      }",
    "      throw",
    "    }",
    "    if ($null -ne $pending) { [IO.File]::Delete($receiptPath) }",
    "    $pending = $null",
    "    if ($message -and $message.job) {",
    "      $pending = Invoke-AgentJob $message.job",
    "      $receiptSaved = $false",
    "      Save-Receipt $pending",
    "      $receiptSaved = $true",
    "      $sleepMilliseconds = 1000",
    "    } elseif ($message -and $message.pollAfterMs) {",
    "      try { $sleepMilliseconds = [Math]::Max(1000, [Math]::Min([int]$message.pollAfterMs, 30000)) } catch { }",
    "    }",
    "  } catch {",
    "    if ($script:LastStatus -eq 401) { break }",
    "    if ($script:LastStatus -in 403,429) { $sleepMilliseconds = 30000 }",
    "    else { $sleepMilliseconds = 5000 }",
    "  }",
    "  Start-Sleep -Milliseconds $sleepMilliseconds",
    "}",
  ].join("\n");
}

/**
 * Installer script served by GET /api/agent/v1/bootstrap. The user runs the
 * one-liner from prepareWindowsAgentInstall in an elevated PowerShell on the
 * Windows machine; it writes the agent (with embedded token) to
 * %ProgramData%\VControlHub\agent.ps1, registers a SYSTEM scheduled task that
 * starts at boot and restarts on failure, and starts it immediately.
 */
export function buildWindowsAgentInstaller(hubUrl: string, token: string) {
  const agentBase64 = Buffer.from(buildAgentPowerShell(hubUrl, token), "utf8").toString("base64");
  return withWindowsAgentInstallLock([
    "# VControlHub Windows agent installer - run in an elevated PowerShell.",
    "$ErrorActionPreference = 'Stop'",
    "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    "if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {",
    "  Write-Error 'VControlHub agent setup requires an elevated (Administrator) PowerShell.'",
    "  exit 1",
    "}",
    `$taskName = ${JSON.stringify(AGENT_WINDOWS_TASK_NAME)}`,
    "# An installed Agent keeps its old token in memory, and Start-ScheduledTask",
    "# ignores a task that is still running: stop it, and let it end, before replacing it.",
    "try {",
    "  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
    "  for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 500 }",
    "} catch { }",
    "$agentDir = Join-Path $env:ProgramData 'VControlHub'",
    "New-Item -ItemType Directory -Path $agentDir -Force | Out-Null",
    `function Protect-AgentPath($Path, [bool]$Directory) {
  $item = Get-Item -Force -LiteralPath $Path
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected Agent installation reparse point' }
  $trusted = @('S-1-5-18', 'S-1-5-32-544')
  $rights = if ($Directory) { '(OI)(CI)F' } else { 'F' }
  & icacls.exe $Path /setowner '*S-1-5-32-544' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot secure Agent installation owner' }
  & icacls.exe $Path /inheritance:r /grant:r ("*S-1-5-18:" + $rights) ("*S-1-5-32-544:" + $rights) | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot secure Agent installation permissions' }
  $sidType = [Security.Principal.SecurityIdentifier]
  $acl = if ($Directory) { [IO.Directory]::GetAccessControl($Path) } else { [IO.File]::GetAccessControl($Path) }
  foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) {
    if ($rule.IdentityReference.Value -notin $trusted) {
      & icacls.exe $Path /remove ('*' + $rule.IdentityReference.Value) | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Cannot remove old Agent installation permissions' }
    }
  }
  $acl = if ($Directory) { [IO.Directory]::GetAccessControl($Path) } else { [IO.File]::GetAccessControl($Path) }
  $rules = @($acl.GetAccessRules($true, $true, $sidType))
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne 'S-1-5-32-544' -or $rules.Count -ne 2) { throw 'Unexpected Agent installation ACL' }
  foreach ($sid in $trusted) {
    $allowed = @($rules | Where-Object { $_.IdentityReference.Value -eq $sid -and $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' -and !$_.IsInherited -and $_.PropagationFlags -eq 'None' })
    if ($allowed.Count -ne 1 -or ($Directory -and [int]$allowed[0].InheritanceFlags -ne 3)) { throw 'Agent installation ACL verification failed' }
  }
}`,
    "Protect-AgentPath $agentDir $true",
    "$agentPath = Join-Path $agentDir 'agent.ps1'",
    // Replace legacy files so an old read handle or hard link cannot see the new token.
    "if (Test-Path -LiteralPath $agentPath) { Remove-Item -LiteralPath $agentPath -Force }",
    "[IO.File]::Open($agentPath, [IO.FileMode]::CreateNew).Dispose()",
    "Protect-AgentPath $agentPath $false",
    `[System.IO.File]::WriteAllBytes($agentPath, [Convert]::FromBase64String(${JSON.stringify(agentBase64)}))`,
    "$stamp = Join-Path $agentDir 'install-id'",
    "if (Test-Path -LiteralPath $stamp) { Remove-Item -LiteralPath $stamp -Force }",
    `[System.IO.File]::WriteAllText($stamp, '${tokenHash(token)}')`,
    "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $agentPath + '\"')",
    "$trigger = New-ScheduledTaskTrigger -AtStartup",
    "# A zero execution time limit means none: the Agent runs as long as the machine does.",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
    "Start-ScheduledTask -TaskName $taskName",
    "Write-Output 'VControlHub agent installed and started.'",
  ].join("\n"));
}

export function installServerAgent(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  return withServerLifecycleLock(serverId, () => installServerAgentUnderLock(serverId, teamId, scope));
}

export async function installServerAgentUnderLock(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  const server = await prisma.server.findUnique({
    where: { ...scope, id: serverId, teamId },
    include: { sshKey: { select: { teamId: true, privateKey: true, passphrase: true } } },
  });
  if (!server) throw new Error("Server not found");
  // Windows nodes have no SSH channel; the agent is installed manually through
  // prepareWindowsAgentInstall + the bootstrap endpoint instead.
  if (server.operatingSystem === "WINDOWS") throw new BusinessError(t("backend.server.agentManualInstall"));
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) throw new Error("The hub address is not configured: set DOMAIN or APP_BASE_URL to install Agent mode");
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("Agent hub URL must use HTTPS");
  }
  if (server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  // The install script must travel over SSH, including when replacing a live Agent.
  const hasSshCredential = server.connectionType === "SSH_KEY"
    ? Boolean(server.sshKeyId && server.sshKey?.privateKey)
    : Boolean(server.password);
  if (!hasSshCredential) throw new BusinessError(t("backend.server.agentInstallNeedsSsh"));
  // The first authenticated candidate poll commits the new identity and revokes old pairings.
  const token = `vca_${serverId}_install-${randomBytes(32).toString("base64url")}`;
  const stamp = tokenHash(token);
  const identity = { ...scope, id: server.id, teamId: server.teamId, managementMode: "AGENT" as const, agentTokenHash: server.agentTokenHash };
  const recovery = "/opt/vcontrolhub-agent/.install-" + stamp + "/restore.sh";
  // Deliver agent.py (containing the bearer token) over SSH stdin rather than
  // command argv so local users cannot read the token from /proc/<pid>/cmdline.
  const pythonSource = buildAgentPython(hubUrl, token, recovery);
  const unit = `[Unit]\nDescription=VControlHub Agent\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/python3 /opt/vcontrolhub-agent/agent.py\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=true\n\n[Install]\nWantedBy=multi-user.target\n`;
  const ssh = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
  const run = async (script: string, tokenHash = server.agentTokenHash, stdin?: string) => {
    // Once activation succeeds the previous agent identity is obsolete. The
    // cleanup still uses the original pinned SSH connection under the host lock.
    const result = await execRemoteCommand({ ...ssh,
      expectedIdentity: ssh.expectedIdentity && { ...ssh.expectedIdentity, tokenHash },
      command: asRoot(withLinuxAgentInstallLock(script)),
      ...(stdin !== undefined ? { stdin } : {}),
      timeout: 60_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || "Agent installation failed");
  };
  const paths = `dir=/opt/vcontrolhub-agent
unit=/etc/systemd/system/vcontrolhub-agent.service
candidate="$dir/.install-${stamp}"`;
  const restore = `if [ -f "$candidate/prepared" ]; then
  [ "$(cat "$dir/install-id" 2>/dev/null || true)" = ${stamp} ] || exit 0
  systemctl stop vcontrolhub-agent.service || true
  for name in agent.py install-id; do
    if [ -f "$candidate/old-$name" ]; then cp -p "$candidate/old-$name" "$dir/$name"; else rm -f "$dir/$name"; fi
  done
  if [ -f "$candidate/old-unit" ]; then cp -p "$candidate/old-unit" "$unit"; else rm -f "$unit"; fi
  systemctl daemon-reload
  if [ -f "$candidate/enabled" ]; then systemctl enable vcontrolhub-agent.service; else systemctl disable vcontrolhub-agent.service || true; fi
  if [ -f "$candidate/active" ]; then systemctl start vcontrolhub-agent.service; fi
fi
rm -rf "$candidate"`;
  const script = [
    "set -eu", "umask 077", paths,
    'command -v python3 >/dev/null || { echo "The Agent needs python3" >&2; exit 1; }',
    'command -v systemctl >/dev/null && command -v systemd-run >/dev/null || { echo "The Agent needs systemd" >&2; exit 1; }',
    'install -d -m 700 "$dir" "$candidate"',
    'cat > "$candidate/agent.py"',
    'test -s "$candidate/agent.py" || { echo "Agent payload missing on stdin" >&2; exit 1; }',
    'python3 -m py_compile "$candidate/agent.py"',
    `printf %s ${shellQuote(stamp)} > "$candidate/install-id"`,
    `printf %s ${shellQuote(unit)} > "$candidate/unit"`,
    'for name in agent.py install-id; do if [ -f "$dir/$name" ]; then cp -p "$dir/$name" "$candidate/old-$name"; fi; done',
    'if [ -f "$unit" ]; then cp -p "$unit" "$candidate/old-unit"; fi',
    'if systemctl is-enabled --quiet vcontrolhub-agent.service; then touch "$candidate/enabled"; fi',
    'if systemctl is-active --quiet vcontrolhub-agent.service; then touch "$candidate/active"; fi',
    `printf %s ${shellQuote(withLinuxAgentInstallLock(["set -eu", paths, restore].join("\n")))} > "$candidate/restore.sh"`,
    'touch "$candidate/prepared"',
    'mv "$candidate/install-id" "$dir/install-id"; mv "$candidate/agent.py" "$dir/agent.py"',
    'install -m 0644 "$candidate/unit" "$unit"',
    "systemctl daemon-reload", "systemctl enable vcontrolhub-agent.service >/dev/null",
    "systemctl restart vcontrolhub-agent.service",
  ].join("\n");
  const key = "agent.install." + serverId;
  const expires = Date.now() + 100_000;
  const value = expires + "." + installProof(server, token, expires);
  await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
  try {
    await run(script, server.agentTokenHash, pythonSource);
    while (Date.now() < expires) {
      if (await prisma.server.findUnique({ where: { id: serverId, agentTokenHash: stamp }, select: { id: true } })) break;
      await delay(500);
    }
    if (Date.now() >= expires) throw new Error("Agent installation authentication timed out");
  } catch (error) {
    // Deleting the proof serializes with the first poll. A lost SSH reply
    // after successful activation must never restore obsolete credentials.
    await prisma.setting.deleteMany({ where: { key, value } });
    if (!(await prisma.server.findUnique({ where: { id: serverId, agentTokenHash: stamp }, select: { id: true } }))) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        await run(["set -eu", paths, restore].join("\n"));
      } finally {
        await prisma.server.updateMany({ where: identity, data: { agentLastError: reason.slice(0, 1000) } });
      }
      throw error;
    }
  }
  // A dropped cleanup connection after activation cannot undo the new identity.
  await run([paths, 'rm -rf "$candidate"'].join("\n"), stamp).catch(() => undefined);
  return { installed: true };
}

/**
 * Windows nodes cannot be pushed an agent over SSH (they only have an RDP
 * channel). Instead we issue a token and hand the operator a single
 * PowerShell one-liner that downloads the installer from the authenticated
 * bootstrap endpoint and runs it on the Windows machine.
 */
export function prepareWindowsAgentInstall(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  return withServerLifecycleLock(serverId, () => prepareWindowsAgentInstallUnderLock(serverId, teamId, scope));
}

async function prepareWindowsAgentInstallUnderLock(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) throw new Error("The hub address is not configured: set DOMAIN or APP_BASE_URL to install Agent mode");
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("Agent hub URL must use HTTPS");
  }
  const server = await prisma.server.findUnique({
    where: { ...scope, id: serverId, teamId },
    select: { operatingSystem: true, managementMode: true },
  });
  if (!server) throw new Error("Server not found");
  if (server.operatingSystem !== "WINDOWS") throw new BusinessError(t("backend.server.agentManualInstall"));
  if (server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  const token = await issueServerAgentToken(serverId, { ...scope, teamId, operatingSystem: "WINDOWS" });
  const bootstrapUrl = new URL("/api/agent/v1/bootstrap", hubUrl).toString();
  const installCommand = `${POWERSHELL_ENABLE_TLS12}; & ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing -Uri '${bootstrapUrl}' -Headers @{ Authorization = 'Bearer ${token}' })))`;
  return { installCommand, bootstrapUrl };
}

/** Called under the server lifecycle lock. A mode change revokes access in the profile write. */
function loadAgentForRemoval(serverId: string) {
  return prisma.server.findUnique({
    where: { id: serverId },
    include: { sshKey: { select: { teamId: true, privateKey: true, passphrase: true } } },
  });
}

type RemovalServer = NonNullable<Awaited<ReturnType<typeof loadAgentForRemoval>>>;

export function removeDeletedServerAgent(server: RemovalServer) {
  return removeAgentInstallation(server, undefined, false);
}

export async function removeAgentFromHost(serverId: string, verifiedSsh?: Awaited<ReturnType<typeof buildSshParamsFromServer>>) {
  return removeAgentInstallation(await loadAgentForRemoval(serverId), verifiedSsh, true);
}

async function removeAgentInstallation(server: RemovalServer | null, verifiedSsh: Awaited<ReturnType<typeof buildSshParamsFromServer>> | undefined, allowAgent: boolean) {
  if (!server || server.managementMode !== "AGENT") return { removed: false };
  const windows = server.operatingSystem === "WINDOWS";
  // Prefer a newly verified SSH connection to the original host. Synchronous
  // removal cannot later tear down a replacement Agent during a rapid switch.
  const hasStoredSsh = server.connectionType === "SSH_KEY"
    ? Boolean(server.sshKeyId && server.sshKey?.privateKey) : Boolean(server.password);
  if (!windows && (verifiedSsh || hasStoredSsh)) {
    try {
      // Post-delete cleanup holds the original host reservation and authenticates the saved pin.
      const ssh = verifiedSsh ?? await buildSshParamsFromServer(server, server.sshKey, allowAgent ? server.teamId : undefined);
      const result = await execRemoteCommand({ ...ssh, command: asRoot(guardedLinuxAgentRemoval(server.agentTokenHash, AGENT_SSH_CLEANUP_SCRIPT)), timeout: 30_000 });
      if (result.exitCode === 0) return { removed: true };
    } catch { /* The Agent may still be reachable on its outbound connection. */ }
  }
  if (allowAgent && server.agentTokenHash && server.agentLastSeenAt && Date.now() - server.agentLastSeenAt.getTime() < AGENT_FRESH_MS) {
    const command = windows ? windowsAgentSelfRemoval(AGENT_WINDOWS_TASK_NAME, server.agentTokenHash) : linuxAgentSelfRemoval(server.agentTokenHash);
    const result = await executeCommandWithAgent({
      serverId: server.id, command, timeoutMs: 15_000,
      expectedIdentity: { teamId: server.teamId, tokenHash: server.agentTokenHash, endpoint: server },
    }).catch(() => null);
    // The Agent acknowledged starting its cleanup helper, before that helper removes it.
    return result?.exitCode === 0 ? { removed: false, requested: true } : { removed: false };
  }
  return { removed: false };
}

export async function uninstallServerAgent(serverId: string) {
  const cleanup = await removeAgentFromHost(serverId);
  await prisma.server.updateMany({ where: { id: serverId, managementMode: "AGENT" }, data: { agentTokenHash: null } });
  return cleanup;
}
