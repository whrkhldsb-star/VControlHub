import { sessionHasPermission } from "@/lib/auth/authorization";
import { seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { disclosablePinnedServerIds, pinnedAutomationCeiling } from "./service-crud";

/** A deep link outside the picker still needs both read and connect access. */
export async function listPinnableServers(session: TeamSession, requestedId: string | null) {
  if (!sessionHasPermission(session, "server:read")) return [];
  const where = { enabled: true, AND: [serverTeamWhere(session), serverTeamWhere(session, "connect")] };
  const select = { id: true, name: true, host: true } as const;
  const servers = await prisma.server.findMany({
    where,
    select,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: 500,
  });
  if (requestedId && !servers.some((server) => server.id === requestedId)) {
    const linked = await prisma.server.findFirst({ where: { ...where, id: requestedId }, select });
    if (linked) return [...servers, linked];
  }
  return servers;
}

/** A linked conversation may be older than the bounded sidebar list. */
export async function getLinkedConversation(session: TeamSession, id: string) {
  const conversation = await prisma.aiConversation.findFirst({
    where: { id, createdBy: session.userId, teamId: session.currentTeamId ?? null },
    include: { provider: { select: { id: true, name: true, type: true } } },
  });
  if (!conversation) return null;
  // The stored pins constrain automation even when the viewer can no longer see them.
  const pins = conversation.pinnedServerIds ?? [];
  return {
    ...conversation,
    automationCeiling: await pinnedAutomationCeiling(pins),
    pinnedServerIds: await disclosablePinnedServerIds(pins, session),
  };
}

export async function listKnowledgeCustomers(session: TeamSession) {
  if (!sessionHasPermission(session, "ai:manage") || !seesAllCustomers(session)) return [];
  return prisma.team.findMany({
    where: { deletedAt: null },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true },
    take: 500,
  });
}
