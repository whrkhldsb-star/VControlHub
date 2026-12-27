import { sessionHasPermission } from "@/lib/auth/authorization";
import { prisma } from "@/lib/db";
import { canReadCommandBody } from "@/lib/command/visibility";
import { isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import type { Prisma, Server } from "@prisma/client";

export const SERVER_PROFILE_INCLUDE = {
  sshKey: {
    select: {
      id: true,
      name: true,
      fingerprint: true,
      publicKey: true,
      teamId: true,
      privateKey: true,
      passphrase: true,
      createdAt: true,
    },
  },
  storageNode: {
    select: {
      id: true,
      name: true,
      driver: true,
      isDefault: true,
      basePath: true,
      host: true,
      teamId: true,
      hostKeySha256: true,
      port: true,
      username: true,
      directAccessMode: true,
      publicBaseUrl: true,
      healthStatus: true,
      lastHealthyAt: true,
      lastHealthyTransport: true,
    },
  },
  commandTargets: {
    select: {
      id: true,
      status: true,
      executionChannel: true,
      fallbackReason: true,
      outcomeUnknown: true,
      commandRequest: {
        select: {
          id: true,
          title: true,
          command: true, requesterId: true, origin: true, idempotencyKey: true,
          initiatedByType: true,
          status: true,
          createdAt: true,
          teamId: true,
        },
      },
    },
    orderBy: { commandRequest: { createdAt: "desc" } },
    take: 3,
  },
  agentFileShares: { select: { teamId: true, lastReadAt: true, lastWriteAt: true, node: { select: { id: true, name: true, lastHealthyAt: true, teamId: true } } } },
  metricLatest: { select: { metricsAt: true, metricsSource: true } },
  metricSnapshots: {
    select: { isOnline: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 1,
  },
  team: { select: { name: true } },
} as const;

/** Full server record as loaded by SERVER_PROFILE_INCLUDE (sshKey, storageNode, …). */
export type ServerProfileRecord = Prisma.ServerGetPayload<{ include: typeof SERVER_PROFILE_INCLUDE }>;

type ProfileBinding = Pick<Server, "teamId" | "host" | "port" | "username" | "managementMode">;
export function savedProfileBinding(saved: ProfileBinding) {
  return { teamId: saved.teamId, host: saved.host, port: saved.port, username: saved.username, managementMode: saved.managementMode };
}

/** Compare the endpoint and credentials that produced an asynchronous probe. */
type ProbeEndpoint = Pick<Server, "id" | "teamId" | "host" | "port" | "username" | "managementMode" | "operatingSystem" | "hostKeySha256" | "connectionType" | "sshKeyId" | "password">;
export function probeEndpointWhere(server: ProbeEndpoint, enabled: boolean) {
  const { id, operatingSystem, hostKeySha256, connectionType, sshKeyId, password } = server;
  return { ...savedProfileBinding(server), id, operatingSystem, hostKeySha256, connectionType, sshKeyId, password, enabled };
}

/** Hydrate the profile on the pool, outside the transaction that writes it. */
export function findServerProfileForSession(
  serverId: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
  binding?: ProfileBinding,
) {
  const where = { ...binding, id: serverId };
  return session
    ? prisma.server.findFirst({ where: { ...where, AND: serverProfileTeamWhere(session) }, include: SERVER_PROFILE_INCLUDE })
    : prisma.server.findUnique({ where, include: SERVER_PROFILE_INCLUDE });
}

type CommandPreview = Pick<ServerProfileRecord["commandTargets"][number]["commandRequest"], "id" | "title" | "command" | "requesterId" | "origin"> & {
  idempotencyKey?: string | null;
};
type PreviewReader = Pick<SessionPayload, "roles"> & Partial<Pick<SessionPayload, "userId">>;

/** The server card and its timeline share the same rule for titles that repeat a command. */
export async function hiddenServerCommandTitles(
  requests: CommandPreview[],
  session?: PreviewReader | null,
  db: Pick<Prisma.TransactionClient, "deploymentRollbackRun"> = prisma,
) {
  if (!session || sessionHasPermission(session, "command:approve")) return new Set<string>();
  const derived = requests.filter(r => isCommandDerivedTitle(r.title, r.command));
  const owners = await resolveCommandBodyOwners(derived, db);
  return new Set(derived.filter(r => !canReadCommandBody(session.userId ?? "", owners.get(r.id) ?? null, false)).map(r => r.id));
}

/** Count the current customer's full history independently of the three-card preview. */
export async function serverCommandCounts(servers: { id: string; teamId?: string | null; commandTargets?: Array<{ commandRequest: CommandPreview }> }[], session?: PreviewReader | null) {
  const counts = new Map<string, { total: number; pending: number; hiddenTitles: Set<string> }>();
  if (!servers.length || (session && !sessionHasPermission(session, "command:read"))) return counts;
  const hiddenTitles = await hiddenServerCommandTitles(servers.flatMap(server => (server.commandTargets ?? []).map(t => t.commandRequest)), session);
  for (const server of servers) counts.set(server.id, { total: 0, pending: 0, hiddenTitles });
  const teams = Map.groupBy(servers, server => server.teamId ?? null);
  const groups = await prisma.commandTarget.groupBy({
    by: ["serverId", "status"], where: { OR: [...teams].map(([teamId, members]) => ({
      serverId: { in: members.map(server => server.id) }, commandRequest: { teamId },
    })) }, _count: { _all: true },
  });
  for (const group of groups) {
    const count = counts.get(group.serverId)!;
    count.total += group._count._all;
    if (group.status === "PENDING_APPROVAL") count.pending += group._count._all;
  }
  return counts;
}
