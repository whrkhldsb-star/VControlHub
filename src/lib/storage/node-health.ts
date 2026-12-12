import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";
import { getStorageDriver, isStorageDriverName } from "./drivers";
import type { TeamSession } from "./node-binding";
import { storageRootMatch } from "./node-root";

export type StorageNodeHealthStatus = "UNKNOWN" | "HEALTHY" | "UNHEALTHY";

function sanitizeHealthError(error: unknown) {
  const rawMessage =
    error instanceof Error ? error.message : String(error || "Health check failed");
  return rawMessage
    .replace(/-----BEGIN[\s\S]*?-----END[^\n]+-----/g, "[REDACTED]")
    .replace(/SECRET/gi, "[REDACTED]")
    .slice(0, 500);
}

export function serializeHealthFields(node: {
  healthStatus?: string | null;
  lastHealthCheckAt?: Date | string | null;
  lastHealthError?: string | null;
  lastHealthLatencyMs?: number | null;
}) {
  return {
    healthStatus: (node.healthStatus ?? "UNKNOWN") as StorageNodeHealthStatus,
    lastHealthCheckAt: node.lastHealthCheckAt
      ? typeof node.lastHealthCheckAt === "string"
        ? node.lastHealthCheckAt
        : node.lastHealthCheckAt.toISOString()
      : null,
    lastHealthError: node.lastHealthError ?? null,
    lastHealthLatencyMs: node.lastHealthLatencyMs ?? null,
  };
}

/**
 * What resolveStorageSshCredentials needs, as file operations load it
 * (sftp-node.ts): without the id, management mode and OS an Agent node was
 * probed as if it lacked an SSH key and a Windows node on its RDP port.
 */
const HEALTH_PROBE_SERVER_SELECT = {
  id: true,
  teamId: true,
  // Without these the probe dialled a customer-origin host unpinned, and an Agent-only node's probe
  // was refused as an offline Agent (its expected token hash compared against NULL).
  origin: true,
  agentTokenHash: true,
  host: true,
  port: true,
  username: true,
  connectionType: true,
  managementMode: true,
  operatingSystem: true,
  password: true,
  sshKeyId: true,
  hostKeySha256: true,
  sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
} as const;

export async function checkStorageNodeHealth(
  storageNodeId: string,
  session?: TeamSession | null,
) {
  const node = session
    ? await prisma.storageNode.findFirst({
        where: { id: storageNodeId, ...teamWhere(session) },
        include: {
          server: { select: HEALTH_PROBE_SERVER_SELECT },
        },
      })
    : await prisma.storageNode.findUnique({
        where: { id: storageNodeId },
        include: {
          server: { select: HEALTH_PROBE_SERVER_SELECT },
        },
      });

  const t = await serviceT();
  if (!node) {
    throw new NotFoundError(t("backend.storage.nodeNotFound"));
  }

  const startedAt = Date.now();
  let healthStatus: StorageNodeHealthStatus = "HEALTHY";
  let lastHealthError: string | null = null;
  let transport: "Agent" | "SFTP" | null = null;

  try {
    if (isStorageDriverName(node.driver)) {
      const driver = getStorageDriver(node);
      transport = driver.healthTransport;
      await driver.probe(t);
    } else {
      healthStatus = "UNKNOWN";
    }
  } catch (error) {
    healthStatus = "UNHEALTHY";
    lastHealthError = sanitizeHealthError(error);
  }

  const lastHealthLatencyMs = Math.max(0, Date.now() - startedAt);
  const healthData = {
    healthStatus,
    lastHealthCheckAt: new Date(),
    ...(healthStatus === "HEALTHY" ? { lastHealthyAt: new Date(startedAt), lastHealthyTransport: transport?.toUpperCase() ?? node.driver } : {}),
    lastHealthError,
    lastHealthLatencyMs,
  };
  // The result describes the root that was probed, so it is written only while the node still has that root.
  // The guard used to be `updatedAt`, which every write moves: a rename, a default switch or another probe
  // finishing first made this one answer "node not found" for a node that was right there. Now an edit that
  // keeps the root keeps the result, and a re-rooted node simply keeps the state it has (the next probe
  // checks the new root); only a node that is really gone is "not found".
  await prisma.storageNode.updateMany({
    where: { id: storageNodeId, ...storageRootMatch(node), ...(session ? teamWhere(session) : {}) },
    data: healthData,
  });
  const updated = await prisma.storageNode.findFirst({
    where: { id: storageNodeId, ...(session ? teamWhere(session) : {}) },
  });
  if (!updated) {
    throw new NotFoundError(t("backend.storage.nodeNotFound"));
  }

  return {
    id: updated.id,
    transport,
    ...serializeHealthFields(updated),
  };
}
