import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";

export function tokenHash(token: string) {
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

export function installProof(server: InstallBinding, token: string, expires: number) {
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
