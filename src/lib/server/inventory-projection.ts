import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { rawServerScope, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { SERVER_PROFILE_INCLUDE } from "./service-profile-includes";

// Inventory cards never need agent payloads, access tokens, passwords or private keys.
const inventorySelect = {
  id: true, teamId: true, origin: true, name: true, host: true, port: true, username: true, sshKeyId: true,
  description: true, tags: true, policyTags: true, enabled: true, connectionType: true, managementMode: true,
  operatingSystem: true, rdpDomain: true, rdpIgnoreCertificate: true, rdpCertificateSha256: true, hostKeySha256: true,
  agentLastSeenAt: true, capabilitySince: true, lastCommandSuccessAt: true, lastCommandChannel: true,
  agentMetricsAt: true, agentVersion: true, agentCapabilities: true, agentLastError: true, createdAt: true, updatedAt: true,
  publicUrl: true, fileProxyPort: true, directGatewayKeyVersion: true, directGatewayDesiredEnabled: true,
  osDialect: true, osInfo: true, syncTargetAuth: true, onboardingStatus: true, onboardingLastError: true,
  costAutoSync: true, costMonthlyAmount: true, costCurrency: true, costProvider: true, costLastSyncedAt: true,
  expiresAt: true, trafficQuotaBytes: true, trafficQuotaMode: true,
  sshKey: { select: { id: true, name: true, fingerprint: true, publicKey: true, createdAt: true } },
  storageNode: SERVER_PROFILE_INCLUDE.storageNode, agentFileShares: SERVER_PROFILE_INCLUDE.agentFileShares,
  metricLatest: SERVER_PROFILE_INCLUDE.metricLatest, team: SERVER_PROFILE_INCLUDE.team,
} satisfies Prisma.ServerSelect;

async function recentTargets(ids: string[]) {
  // Rank before visibility filtering: a transfer must not promote a fourth, older request into the preview.
  const ranked = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM (
    SELECT t.id, t."serverId", row_number() OVER (PARTITION BY t."serverId" ORDER BY r."createdAt" DESC, t.id ASC) AS rank
    FROM command_targets t JOIN command_requests r ON r.id = t."commandRequestId"
    WHERE t."serverId" IN (${Prisma.join(ids)})
  ) ranked WHERE rank <= 3 ORDER BY "serverId", rank`;
  const targets = ranked.length ? await prisma.commandTarget.findMany({
    where: { id: { in: ranked.map(t => t.id) } }, select: { serverId: true, ...SERVER_PROFILE_INCLUDE.commandTargets.select },
  }) : [];
  const byId = new Map(targets.map(t => [t.id, t]));
  return Map.groupBy(ranked.flatMap(({ id }) => byId.get(id) ?? []), t => t.serverId);
}

export async function inventoryRows(ids: string[], session: TeamSession) {
  if (!ids.length) return [];
  const rows = await prisma.server.findMany({
    where: { AND: [serverTeamWhere(session), { id: { in: ids } }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: inventorySelect,
  });
  if (!rows.length) return [];
  const pageIds = rows.map(row => row.id);
  type Latest = { id: string; teamId: string | null; sshKeyId: string | null; hasPassword: boolean; hasPrivateKey: boolean;
    isOnline: boolean | null; createdAt: Date | null };
  const [latest, commands] = await Promise.all([
    prisma.$queryRaw<Latest[]>`SELECT s.id, s."teamId", s."sshKeyId", coalesce(s.password <> '', false) AS "hasPassword",
      coalesce(k."privateKey" <> '', false) AS "hasPrivateKey", m."isOnline", m."createdAt"
      FROM unnest(ARRAY[${Prisma.join(pageIds)}]::text[]) page(id) JOIN servers s ON s.id = page.id
      LEFT JOIN "SshKey" k ON k.id = s."sshKeyId"
      LEFT JOIN LATERAL (SELECT "isOnline", "createdAt" FROM metric_snapshots WHERE "serverId" = page.id
        ORDER BY "createdAt" DESC, id ASC LIMIT 1) m ON true WHERE ${rawServerScope(session, "canRead")}`,
    sessionHasPermission(session, "command:read") ? recentTargets(pageIds) : undefined,
  ]);
  const byServer = new Map(latest.map(row => [row.id, row]));
  return rows.flatMap(row => {
    const info = byServer.get(row.id);
    if (!info || info.teamId !== row.teamId || info.sshKeyId !== row.sshKeyId) return [];
    return [{ ...row, hasPassword: info.hasPassword, sshKey: row.sshKey && { ...row.sshKey, hasPrivateKey: info.hasPrivateKey },
      commandTargets: commands?.get(row.id) ?? [],
      metricSnapshots: info.createdAt && info.isOnline !== null ? [{ createdAt: info.createdAt, isOnline: info.isOnline }] : [],
    }];
  });
}
