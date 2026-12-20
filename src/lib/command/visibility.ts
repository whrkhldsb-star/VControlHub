import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeCommandLog } from "./execution-log-messages";

export const RECENT_COMMAND_LOG_LIMIT = 3;

export function canReadCommandBody(viewerId: string, requesterId: string | null, canApprove: boolean) {
  return canApprove || requesterId === viewerId;
}

/** ExecutionLog stores a serverId without a Server relation. Check its target
 * in the original request's team, independently of the paginated target preview. */
export async function withVisibleCommandLogs<Request extends {
  id: string;
  teamId: string | null;
  executionLogs: { serverId: string | null; summary: string }[];
}>(requests: Request[], session?: TeamSession | null): Promise<Request[]> {
  const candidates = requests.flatMap(({ id, teamId, executionLogs }) => {
    const serverIds = (executionLogs ?? []).flatMap(log => log.serverId ? [log.serverId] : []);
    if (executionLogs?.length === RECENT_COMMAND_LOG_LIMIT) return [{ commandRequestId: id, server: { teamId } }];
    return serverIds.length ? [{ commandRequestId: id, serverId: { in: serverIds }, server: { teamId } }] : [];
  });
  const targets = candidates.length ? await prisma.commandTarget.findMany({
    where: { OR: candidates, ...(session ? { server: serverTeamWhere(session) } : {}) },
    select: { commandRequestId: true, serverId: true },
  }) : [];
  const visibleServers = new Map<string, Set<string>>();
  for (const { commandRequestId, serverId } of targets) {
    const ids = visibleServers.get(commandRequestId) ?? new Set<string>();
    ids.add(serverId);
    visibleServers.set(commandRequestId, ids);
  }

  const allowUnboundLogs = !session || session.roles.includes("admin");
  const locale = await getServerLocale();
  return Promise.all(requests.map(async request => {
    const ids = visibleServers.get(request.id) ?? new Set<string>();
    let preview = (request.executionLogs ?? []).filter(log => log.serverId === null ? allowUnboundLogs : ids.has(log.serverId));
    if (request.executionLogs?.length === RECENT_COMMAND_LOG_LIMIT && preview.length < RECENT_COMMAND_LOG_LIMIT) {
      preview = await prisma.executionLog.findMany({
        where: { commandRequestId: request.id, OR: [
          { serverId: { in: [...ids] } }, ...(allowUnboundLogs ? [{ serverId: null }] : []),
        ] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: RECENT_COMMAND_LOG_LIMIT,
      });
    }
    return { ...request, executionLogs: preview.map(log => ({ ...log, summary: localizeCommandLog(log.summary, locale) })) };
  }));
}
