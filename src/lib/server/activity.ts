import type { Prisma } from "@prisma/client";

import { recentServerIncidents } from "@/lib/alert/incident-access";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { isOutcomeUnknown } from "@/lib/command/dispatch-evidence";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { hiddenServerCommandTitles, SERVER_PROFILE_INCLUDE } from "./service-profile-includes";

const ACTIVITY_LIMIT = 12;

async function recentCommands(tx: Prisma.TransactionClient, session: TeamSession, server: { id: string; teamId: string | null }) {
  if (!sessionHasPermission(session, "command:read")) return [];
  const targets = await tx.commandTarget.findMany({
    where: { serverId: server.id, commandRequest: { teamId: server.teamId } },
    select: SERVER_PROFILE_INCLUDE.commandTargets.select,
    orderBy: [{ commandRequest: { createdAt: "desc" } }, { id: "desc" }],
    take: ACTIVITY_LIMIT,
  });
  const hidden = await hiddenServerCommandTitles(targets.map(target => target.commandRequest), session, tx);
  return targets.map(target => {
    const request = target.commandRequest;
    return {
      kind: "command" as const, id: request.id, at: request.createdAt.toISOString(),
      title: hidden.has(request.id) ? null : request.title,
      status: target.status, requestStatus: request.status,
      executionChannel: target.executionChannel, fallbackReason: target.fallbackReason,
      outcomeUnknown: isOutcomeUnknown(target),
    };
  });
}

/**
 * A single snapshot covers the grant, customer ownership and all three histories.
 * Each source contributes at most the size of the merged list. Order by when the
 * activity began and show its current state, even when a retry updated it later.
 */
export async function getServerActivity(session: TeamSession, serverId: string, allowOnCall: boolean) {
  return prisma.$transaction(async tx => {
    const server = await tx.server.findFirst({
      where: { id: serverId, ...serverTeamWhere(session) },
      select: { id: true, teamId: true, operatingSystem: true },
    });
    if (!server) throw new NotFoundError(t("backend.server.nodeNotFound"));

    const commands = await recentCommands(tx, session, server);
    const canManageAlerts = sessionHasPermission(session, "notification:manage");
    const incidents = canManageAlerts || allowOnCall
      ? await recentServerIncidents(tx, session, server, !canManageAlerts, ACTIVITY_LIMIT)
      : [];
    const records = server.operatingSystem === "WINDOWS" ? [] : await tx.vpsBackupRecord.findMany({
      where: { serverId },
      select: { id: true, backupType: true, status: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: ACTIVITY_LIMIT,
    });
    return [
      ...commands,
      ...incidents.map(({ createdAt, ...incident }) => ({ kind: "incident" as const, at: createdAt.toISOString(), ...incident })),
      ...records.map(({ createdAt, ...record }) => ({ kind: "backup" as const, at: createdAt.toISOString(), ...record })),
    ].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, ACTIVITY_LIMIT);
  }, { isolationLevel: "RepeatableRead" });
}

export type ServerActivityItem = Awaited<ReturnType<typeof getServerActivity>>[number];
