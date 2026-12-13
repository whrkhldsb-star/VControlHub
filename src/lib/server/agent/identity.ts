import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@prisma/client";
import { liveCustomerRowsWhere, lockLiveCustomer } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { AGENT_FRESH_MS, delayAgentPoll } from "@/lib/ssh/agent-transport";
import { hasRunningFileWrite } from "@/lib/storage/agent-file-queue";
import { isScriptAgentVersion } from "../agent-version";
import { AGENT_DRAIN_BUDGET_MS } from "./constants";
import { consumeInstallSlot, findInstallSlot, hasLiveInstallSlot, stageInstallSlot, type InstallSlotKind } from "./install-slots";
import { awaitingReceiptWhere, receiptCredential } from "./job-receipts";

export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** A pending credential's token names its installer; the server's platform tells a script install apart. */
function candidateKind(secret: string, operatingSystem: string): InstallSlotKind | null {
  if (secret.startsWith("unified-")) return "unified";
  if (secret.startsWith("install-")) return operatingSystem === "WINDOWS" ? "windows" : "linux";
  return null;
}

export async function authenticateServerAgent(token: string) {
  const match = /^vca_([^_]+)_([A-Za-z0-9_-]{32,})$/.exec(token);
  if (!match) return null;
  const server = await prisma.server.findUnique({ where: { id: match[1] }, select: { id: true, managementMode: true, operatingSystem: true, agentTokenHash: true } });
  if (!server || server.managementMode !== "AGENT") return null;
  const hash = tokenHash(token);
  const kind = candidateKind(match[2]!, server.operatingSystem);
  if (kind && server.agentTokenHash !== hash) {
    // Authenticate the bearer before reading the request body. Only a valid heartbeat
    // of the candidate consumes this proof and starts receiving work.
    const proof = await pendingProof(prisma, server.id, hash);
    if (!proof || (proof.pending && proof.pending.kind !== kind)) return null;
    return { id: server.id, operatingSystem: server.operatingSystem, agentTokenHash: hash };
  }
  if (!server.agentTokenHash) return null;
  const actual = Buffer.from(hash, "hex");
  const expected = Buffer.from(server.agentTokenHash, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return { id: server.id, operatingSystem: server.operatingSystem, agentTokenHash: server.agentTokenHash };
}

const installBindingSelect = {
  id: true, teamId: true, host: true, port: true, username: true, managementMode: true, operatingSystem: true,
  hostKeySha256: true, agentTokenHash: true, enabled: true,
} as const;
type InstallBinding = Prisma.ServerGetPayload<{ select: typeof installBindingSelect }>;

export function installProof(server: InstallBinding, token: string, expires: number) {
  const fields = Object.keys(installBindingSelect) as Array<keyof InstallBinding>;
  return createHmac("sha256", config.auth.secret).update(JSON.stringify(["linux-agent-install", expires, token, ...fields.map(field => server[field])])).digest("hex");
}

/** Stages `token` as the host's pending control credential, bound to its installer and the server as it is now. */
export function stagePendingAgentToken(db: Prisma.TransactionClient, server: InstallBinding, kind: InstallSlotKind, token: string, expires: number) {
  return stageInstallSlot(db, server.id, kind, installProof(server, kind + ":" + tokenHash(token), expires), new Date(expires));
}

/** Stages a script install over SSH under the server row lock, so a claim racing it sees the drain. */
export function stageLinuxAgentToken(server: InstallBinding, token: string, expires: number) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${server.id} FOR UPDATE`;
    return stagePendingAgentToken(tx, server, "linux", token, expires);
  });
}

/** Locks the server and stages a candidate credential for a manual installation on the host. */
async function stageCandidateToken(
  tx: Prisma.TransactionClient, serverId: string, scope: Prisma.ServerWhereInput, kind: "unified" | "windows", ttlMs: number,
) {
  await tx.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
  const server = await tx.server.findUnique({ where: { ...scope, id: serverId }, select: installBindingSelect });
  if (!server) return null;
  if (kind === "windows" && server.operatingSystem !== "WINDOWS") throw new BusinessError(t("backend.server.agentManualInstall"));
  if (server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  if (!server.enabled) throw new BusinessError(t("backend.server.monitor.disabled"));
  if (server.teamId) await lockLiveCustomer(tx, server.teamId);
  const token = `vca_${serverId}_${kind === "unified" ? "unified" : "install"}-${randomBytes(32).toString("base64url")}`;
  const expires = Date.now() + ttlMs;
  // One install slot per host. Reissuance supersedes every older candidate,
  // including a pending script install, while the live token still works.
  await stagePendingAgentToken(tx, server, kind, token, expires);
  return { token, expiresAt: new Date(expires).toISOString(), teamId: server.teamId, operatingSystem: server.operatingSystem };
}

export async function stageUnifiedAgentToken(tx: Prisma.TransactionClient, serverId: string, scope: Prisma.ServerWhereInput) {
  const staged = await stageCandidateToken(tx, serverId, scope, "unified", 15 * 60_000);
  if (!staged) throw new BusinessError(t("backend.server.agentModeRequired"));
  return staged;
}

/**
 * The operator runs the Windows installer afterwards: the live Agent keeps its credential until the new one
 * connects. Like a unified handover the slot drains it meanwhile, so the window stays as short.
 */
export function stageWindowsAgentToken(tx: Prisma.TransactionClient, serverId: string, scope: Prisma.ServerWhereInput) {
  return stageCandidateToken(tx, serverId, scope, "windows", 15 * 60_000);
}

// Read after acquiring the server lock so a claim waiting behind staging sees
// the committed proof. Every installer drains the current Agent, script installs included.
export function isAgentDraining(tx: Prisma.TransactionClient, serverId: string) {
  return hasLiveInstallSlot(tx, serverId);
}

/**
 * A replayed Windows installer already holds the live credential. Pause claims under the same
 * server lock they take, including between the final drain response and Stop-ScheduledTask.
 * The pause outlasts a 30 s HTTP round trip and the 10 s task stop, and expires if setup exits.
 */
export function drainWindowsAgentForRestart(serverId: string, agentTokenHash: string) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
    const server = await tx.server.findUnique({
      where: { id: serverId, agentTokenHash, operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, ...liveCustomerRowsWhere() },
      select: installBindingSelect,
    });
    if (!server) return null;
    const slot = await findInstallSlot(tx, serverId);
    const now = Date.now();
    const restartProof = (expires: number) => installProof(server, "windows-restart:" + agentTokenHash, expires);
    // Only renew this restart's pause. A newer installation owns its own slot.
    if (slot && slot.expiresAt.getTime() > now && slot.proof !== restartProof(slot.expiresAt.getTime())) return null;
    const expires = now + 45_000;
    await stageInstallSlot(tx, serverId, "windows", restartProof(expires), new Date(expires));
    const running = await tx.serverAgentJob.findFirst({ where: awaitingReceiptWhere(serverId, agentTokenHash), select: { id: true } });
    return !running;
  });
}

async function pendingProof(tx: Prisma.TransactionClient, id: string, hash: string) {
  // Read the slot first: activation consumes it in the transaction that switches the credential,
  // so a reader that finds it gone also finds the candidate already active.
  const pending = await findInstallSlot(tx, id);
  const server = await tx.server.findUnique({
    where: { id, managementMode: "AGENT", enabled: true, ...liveCustomerRowsWhere() }, select: installBindingSelect,
  });
  if (!server) return null;
  if (server.agentTokenHash === hash) return { server, pending: null };
  if (!pending || pending.expiresAt.getTime() <= Date.now()) return null;
  const expected = installProof(server, pending.kind + ":" + hash, pending.expiresAt.getTime());
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(pending.proof))) return null;
  return { server, pending };
}

/**
 * Whether the current Agent still owes a receipt it can deliver: a job it claimed, or an unacknowledged
 * cancellation of one, while it keeps polling, or a file write claimed through a pairing of its identity, whose
 * receipt can arrive only over that pairing. One silent for the freshness window was stopped by its installer
 * or lost: its jobs keep an unknown outcome and its writes their fences. Jobs claimed under an earlier
 * credential can never be reported and do not count.
 */
export async function previousAgentBusy(db: Prisma.TransactionClient, serverId: string) {
  const freshSince = Date.now() - AGENT_FRESH_MS;
  const server = await db.server.findUnique({
    where: { id: serverId }, select: { agentLastSeenAt: true, managementMode: true, agentTokenHash: true },
  });
  const credential = server && receiptCredential(server);
  if (credential && server.agentLastSeenAt && server.agentLastSeenAt.getTime() > freshSince) {
    const executing = await db.serverAgentJob.findFirst({ where: awaitingReceiptWhere(serverId, credential), select: { id: true } });
    if (executing) return true;
  }
  return hasRunningFileWrite(db, serverId, new Date(freshSince));
}

/**
 * Waits until the current Agent owes no receipt it can still deliver, and refuses once `until` has passed:
 * revoking its credential earlier would leave that work with an unknown outcome.
 */
export async function awaitPreviousAgentIdle(serverId: string, until = Date.now() + AGENT_DRAIN_BUDGET_MS) {
  while (await previousAgentBusy(prisma, serverId)) {
    if (Date.now() >= until) throw new ConflictError(t("backend.concurrency.lockBusy"));
    await delayAgentPoll(500);
  }
}

/** Switches to the candidate on its first valid heartbeat, once the previous Agent has drained. */
export async function activatePendingAgent(id: string, agentTokenHash: string, version: string) {
  return prisma.$transaction(async tx => {
    // Recheck the owner, endpoint and old credential after the body was parsed.
    // Concurrent first polls serialize here and see the same active identity.
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${id} FOR UPDATE`;
    const proof = await pendingProof(tx, id, agentTokenHash);
    if (!proof) return false;
    if (!proof.pending) return true;
    const unified = /^vch-agent\/\S+$/.test(version);
    if (proof.pending.kind === "unified" ? !unified : !isScriptAgentVersion(version)) return false;
    if (proof.server.teamId) {
      const live = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM teams WHERE id = ${proof.server.teamId} AND "deletedAt" IS NULL FOR SHARE`;
      if (!live.length) return false;
    }
    if (await previousAgentBusy(tx, id)) return "draining" as const;
    if (!await consumeInstallSlot(tx, id, proof.pending)) return false;
    await tx.server.update({
      where: proof.server,
      data: { ...resetAgentForModeChange(), agentTokenHash, agentVersion: version, agentLastSeenAt: new Date() },
      select: { id: true },
    });
    return true;
  });
}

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
