import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@prisma/client";
import { liveCustomerRowsWhere, lockLiveCustomer } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function authenticateServerAgent(token: string) {
  const match = /^vca_([^_]+)_([A-Za-z0-9_-]{32,})$/.exec(token);
  if (!match) return null;
  const server = await prisma.server.findUnique({ where: { id: match[1] }, select: { id: true, managementMode: true, operatingSystem: true, agentTokenHash: true } });
  if (!server || server.managementMode !== "AGENT") return null;
  const hash = tokenHash(token);
  if (match[2]!.startsWith("install-") && server.agentTokenHash !== hash)
    return authenticatePendingInstallation(server.id, token);
  if (match[2]!.startsWith("unified-") && server.agentTokenHash !== hash) {
    // Authenticate the bearer before reading the request body. Only a valid
    // unified heartbeat may consume this proof and start receiving work.
    if (!await unifiedProof(prisma, server.id, hash)) return null;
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

export async function stageUnifiedAgentToken(tx: Prisma.TransactionClient, serverId: string, scope: Prisma.ServerWhereInput) {
  await tx.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
  const server = await tx.server.findUnique({ where: { ...scope, id: serverId }, select: installBindingSelect });
  if (!server || server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  if (!server.enabled) throw new BusinessError(t("backend.server.monitor.disabled"));
  if (server.teamId) await lockLiveCustomer(tx, server.teamId);
  const token = `vca_${serverId}_unified-${randomBytes(32).toString("base64url")}`;
  const expires = Date.now() + 15 * 60_000;
  // One install slot per host. Reissuance supersedes every older candidate,
  // including a pending script install, while the live token still works.
  const key = "agent.install." + serverId;
  const value = expires + "." + installProof(server, "unified:" + tokenHash(token), expires) + ".unified";
  await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
  return { token, expiresAt: new Date(expires).toISOString(), teamId: server.teamId, operatingSystem: server.operatingSystem };
}

// Read after acquiring the server lock so a claim waiting behind staging sees
// the committed proof. Older installations share the same untagged slot.
export async function isAgentDraining(tx: Prisma.TransactionClient, serverId: string) {
  const pending = await tx.setting.findUnique({ where: { key: "agent.install." + serverId }, select: { value: true } });
  if (!pending) return false;
  const [timestamp, signature, kind] = pending.value.split(".");
  return kind !== "linux" && Number(timestamp) > Date.now() && /^[a-f0-9]{64}$/.test(signature ?? "");
}

async function unifiedProof(tx: Prisma.TransactionClient, id: string, hash: string) {
  const key = "agent.install." + id;
  const server = await tx.server.findUnique({
    where: { id, managementMode: "AGENT", enabled: true, ...liveCustomerRowsWhere() }, select: installBindingSelect,
  });
  if (!server) return null;
  if (server.agentTokenHash === hash) return { server, pending: null };
  const pending = await tx.setting.findUnique({ where: { key }, select: { key: true, value: true } });
  if (!pending) return null;
  const [timestamp, signature] = pending.value.split(".");
  const expires = Number(timestamp);
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) return null;
  const expected = installProof(server, "unified:" + hash, expires);
  if (!signature || !/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
  return { server, pending };
}

export async function activateUnifiedAgent(id: string, agentTokenHash: string, version: string) {
  if (!/^vch-agent\/\S+$/.test(version)) return false;
  return prisma.$transaction(async tx => {
    // Recheck the owner, endpoint and old credential after the body was parsed.
    // Concurrent first polls serialize here and see the same active identity.
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${id} FOR UPDATE`;
    const proof = await unifiedProof(tx, id, agentTokenHash);
    if (!proof) return false;
    if (!proof.pending) return true;
    if (proof.server.teamId) {
      const live = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM teams WHERE id = ${proof.server.teamId} AND "deletedAt" IS NULL FOR SHARE`;
      if (!live.length) return false;
    }
    const executing = await tx.serverAgentJob.findFirst({
      where: { serverId: id, OR: [{ status: "CLAIMED" }, { status: "CANCELLED", completedAt: null }] },
      select: { id: true },
    });
    if (executing) return "draining" as const;
    if (!(await tx.setting.deleteMany({ where: proof.pending })).count) return false;
    await tx.server.update({
      where: proof.server,
      data: { ...resetAgentForModeChange(), agentTokenHash, agentVersion: version, agentLastSeenAt: new Date() },
      select: { id: true },
    });
    return true;
  });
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
