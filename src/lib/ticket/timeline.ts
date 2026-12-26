/** Merge ticket history with the lifecycle of its linked command and related tickets. */
import { isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { canReadCommandBody } from "@/lib/command/visibility";
import { fetchTargetOutputTails } from "@/lib/command/target-output";
import { localizeCommandLog } from "@/lib/command";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { ticketTeamFilter } from "./list-scope";
import { lockTicket } from "./transaction";
import { historyPage, historyQuery, type HistoryCursor } from "./history-page";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { actorName } from "@/lib/format/actor-name";
import { relatedServerSelect } from "./link-candidates";

export {
  type TicketLinkCandidate,
  TICKET_LINK_CANDIDATE_LIMIT,
  listTicketLinkCandidates,
} from "./link-candidates";

/**
 * Which tickets the caller may see besides the customer boundary: everyone's with ticket:manage, otherwise only
 * those they created or are assigned (the rule of the ticket list and of a single ticket). The reverse links used
 * the customer boundary alone, so a viewer could read other people's ticket titles through a command.
 */
function ticketParticipantFilter(session?: TeamSession | null): Record<string, unknown> {
  if (!session || sessionHasPermission(session, "ticket:manage")) return {};
  return { OR: [{ createdBy: session.userId }, { assigneeId: session.userId }] };
}

const relatedCommandInclude = {
  requester: { select: { username: true, displayName: true } },
  approvals: {
    include: { approver: { select: { username: true, displayName: true } } },
    orderBy: { createdAt: "asc" },
  },
  executionLogs: { orderBy: { createdAt: "asc" }, take: 50 },
  targets: {
    select: { id: true, serverId: true, status: true, exitCode: true, startedAt: true, finishedAt: true, server: { select: relatedServerSelect } },
    orderBy: { startedAt: "asc" },
  },
} satisfies Prisma.CommandRequestInclude;

/** A target's event shows the end of its output, where an error is: a bounded, masked tail, never the whole output. */
const TIMELINE_OUTPUT_TAIL_CHARS = 200;

export type TimelineEventType =
  | "ticket.created"
  | "ticket.status"
  | "ticket.comment"
  | "ticket.closed"
  | "ticket.linked_command"
  | "ticket.linked_server"
  | "command.created"
  | "command.approval"
  | "command.execution"
  | "command.target"
  | "command.status";

export type TimelineEvent = {
  id: string;
  at: string;
  type: TimelineEventType;
  title: string;
  detail?: string | null;
  actor?: string | null;
  meta?: Record<string, string | number | boolean | null | undefined>;
};

type LinkInput = { ticketId: string; actorId?: string; session?: TeamSession | null };

function updateTicketLink(input: LinkInput, field: "relatedServerId" | "relatedCommandId", next: string | null) {
  return prisma.$transaction(async (tx) => {
    await lockTicket(tx, input.ticketId);
    const where = { id: input.ticketId, ...ticketTeamFilter(input.session) };
    const ticket = await tx.ticket.findUnique({ where });
    if (!ticket) throw new NotFoundError(t("backend.ticket.ticketNotFound"));
    const serverLink = field === "relatedServerId";
    if (input.session) {
      const requiredPermission = serverLink ? "server:read" : "command:read";
      if (!sessionHasPermission(input.session, requiredPermission)) {
        throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: requiredPermission }));
      }
    }
    if (next) {
      if (serverLink) await tx.$queryRaw`SELECT id FROM servers WHERE id = ${next} FOR SHARE`;
      else await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${next} FOR SHARE`;
      const target = serverLink
        ? await tx.server.findFirst({ where: { id: next, ...(input.session ? serverTeamWhere(input.session) : {}), teamId: ticket.teamId }, select: { id: true } })
        : await tx.commandRequest.findFirst({ where: { id: next, ...(input.session ? activeCustomerTeamWhere(input.session) : {}), teamId: ticket.teamId }, select: { id: true } });
      if (!target) throw new ValidationError(serverLink ? t("backend.ticket.serverNotFound") : t("backend.command.requestNotFound"));
    }
    const previous = ticket[field];
    if (previous === next) return ticket;
    const updated = await tx.ticket.update({ where, data: { [field]: next } });
    const label = serverLink ? "server" : "command request";
    const history = [
      ...(previous ? [`Unlinked ${label} ${previous}`] : []),
      ...(next ? [`Linked ${label} ${next}`] : []),
    ];
    await tx.ticketEscalation.createMany({ data: history.map((reason) => ({
      ticketId: ticket.id, fromStatus: ticket.status, toStatus: ticket.status, reason, escalatedBy: input.actorId ?? null,
    })) });
    return updated;
  });
}

export function linkTicketCommand(input: LinkInput & { commandRequestId: string | null }) {
  return updateTicketLink(input, "relatedCommandId", input.commandRequestId);
}

export function linkTicketServer(input: LinkInput & { serverId: string | null }) {
  return updateTicketLink(input, "relatedServerId", input.serverId);
}

type TicketTimeline = {
  nextCursor: string | null;
  ticketId: string;
  events: TimelineEvent[];
  related: {
    server: { id: string; name: string; host: string } | null;
    command: {
      id: string;
      title: string;
      command: string;
      status: string;
      createdAt: string;
    } | null;
    reverseTickets: Array<{ id: string; title: string; status: string }>;
  };
};

export function getTicketTimeline(ticketId: string, session?: TeamSession | null, cursor?: HistoryCursor) {
  return prisma.$transaction((tx) => readTicketTimeline(tx, ticketId, session, cursor), { isolationLevel: "RepeatableRead" });
}

async function appendCommandEvents(
  tx: Prisma.TransactionClient,
  ticket: { relatedCommandId: string | null; teamId: string | null },
  events: TimelineEvent[],
  session: TeamSession | null | undefined,
  canReadServer: boolean,
  canReadCommand: boolean,
) {
  if (!ticket.relatedCommandId || !canReadCommand) return null;
  const cmd = session
    ? await tx.commandRequest.findFirst({
        // Command requests carry the command text, approvals and execution
        // logs — strict scope, so a null-team (quarantined) request is not
        // rendered into another tenant's ticket timeline.
        where: { id: ticket.relatedCommandId, ...activeCustomerTeamWhere(session), teamId: ticket.teamId },
        include: { ...relatedCommandInclude, targets: {
          ...relatedCommandInclude.targets, where: canReadServer ? { server: serverTeamWhere(session) } : { id: { in: [] } },
        } },
      })
    : await tx.commandRequest.findUnique({
        where: { id: ticket.relatedCommandId, teamId: ticket.teamId },
        include: relatedCommandInclude,
      });

  if (!cmd) return null;
  const bodyOwners = session ? await resolveCommandBodyOwners([cmd]) : null;
  const showBody = !session || canReadCommandBody(session.userId, bodyOwners?.get(cmd.id) ?? null, sessionHasPermission(session, "command:approve"));
  const titleHidden = !showBody && isCommandDerivedTitle(cmd.title, cmd.command);
  const relatedCommand = {
    id: cmd.id,
    title: titleHidden ? "" : cmd.title,
    titleHidden,
    command: showBody ? cmd.command : "",
    status: cmd.status,
    createdAt: cmd.createdAt.toISOString(),
  };

  events.push({
    id: `cmd-created-${cmd.id}`,
    at: cmd.createdAt.toISOString(),
    type: "command.created",
    title: titleHidden ? "Command request" : `Command request: ${cmd.title}`,
    detail: showBody ? cmd.command : null,
    actor: actorName(cmd.requester),
    meta: { commandRequestId: cmd.id, status: cmd.status, ...(titleHidden ? { titleHidden: true } : {}) },
  });

  for (const approval of showBody ? cmd.approvals : []) {
    events.push({
      id: `cmd-approval-${approval.id}`,
      at: approval.createdAt.toISOString(),
      type: "command.approval",
      title: approval.approved ? "Command approved" : "Command rejected",
      detail: approval.comment,
      actor: actorName(approval.approver),
      meta: {
        commandRequestId: cmd.id,
        approved: approval.approved,
      },
    });
  }
  const visibleTargets = new Set(cmd.targets.map(target => target.serverId));
  const locale = await getServerLocale();
  for (const log of showBody ? cmd.executionLogs : []) {
    if (session && (!log.serverId || !visibleTargets.has(log.serverId))) continue;
    events.push({
      id: `cmd-log-${log.id}`,
      at: log.createdAt.toISOString(),
      type: "command.execution",
      title: "Execution log",
      detail: localizeCommandLog(log.summary, locale),
      meta: { commandRequestId: cmd.id, serverId: log.serverId },
    });
  }

  const shownTargets = showBody ? cmd.targets : [];
  const tails = session && await fetchTargetOutputTails(shownTargets.map((target) => target.id), session, TIMELINE_OUTPUT_TAIL_CHARS);
  for (const target of shownTargets) {
    const at =
      target.finishedAt ?? target.startedAt ?? cmd.updatedAt ?? cmd.createdAt;
    const tail = tails?.get(target.id);
    events.push({
      id: `cmd-target-${target.id}`,
      at: at.toISOString(),
      type: "command.target",
      title: `Target ${target.server?.name ?? target.serverId}: ${target.status}`,
      detail:
        target.exitCode != null
          ? `exit=${target.exitCode}${tail?.stderr ? ` · ${tail.stderr}` : ""}`
          : tail?.stdout || null,
      meta: {
        commandRequestId: cmd.id,
        serverId: target.serverId,
        serverName: target.server?.name ?? target.serverId,
        status: target.status,
        exitCode: target.exitCode,
      },
    });
  }

  events.push({
    id: `cmd-status-${cmd.id}`,
    at: cmd.updatedAt.toISOString(),
    type: "command.status",
    title: `Command status: ${cmd.status}`,
    meta: { commandRequestId: cmd.id, status: cmd.status },
  });
  return relatedCommand;
}

async function readTicketTimeline(tx: Prisma.TransactionClient, ticketId: string, session?: TeamSession | null, cursor?: HistoryCursor): Promise<TicketTimeline> {
  const teamFilter = ticketTeamFilter(session);
  const ticketInclude = {
    creator: { select: { username: true, displayName: true } },
    assignee: { select: { username: true, displayName: true } },
    comments: {
      include: { author: { select: { username: true, displayName: true } } },
      ...historyQuery("c", cursor),
    },
    escalations: historyQuery("e", cursor),
  };
  const ticket = session
    ? await tx.ticket.findFirst({
        where: { id: ticketId, AND: [teamFilter, ticketParticipantFilter(session)] },
        include: ticketInclude,
      })
    : await tx.ticket.findUnique({
        where: { id: ticketId },
        include: ticketInclude,
      });
  if (!ticket) throw new NotFoundError(t("backend.ticket.ticketNotFound"));
  const history = historyPage(ticket.comments, ticket.escalations);
  ticket.comments = history.comments;
  ticket.escalations = history.escalations;

  // History lines store who acted by user id; show their name.
  const actorIds = [...new Set(ticket.escalations.map((esc) => esc.escalatedBy).filter((id): id is string => Boolean(id)))];
  const actors = new Map(
    actorIds.length
      ? (await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, username: true, displayName: true } }))
          .map((user) => [user.id, actorName(user)] as const)
      : [],
  );

  const events: TimelineEvent[] = [{
    id: `ticket-created-${ticket.id}`,
    at: ticket.createdAt.toISOString(),
    type: "ticket.created",
    title: "Ticket created",
    detail: ticket.title,
    actor: actorName(ticket.creator),
    meta: { priority: ticket.priority, status: ticket.status },
  }];

  const canReadServer = !session || sessionHasPermission(session, "server:read");
  const serverHistoryId = (reason: string | null) => /^(?:Linked|Unlinked) server (.+)$/.exec(reason ?? "")?.[1];
  const serverIds = new Set(ticket.escalations.map((row) => serverHistoryId(row.reason)).filter((id): id is string => Boolean(id)));
  if (ticket.relatedServerId) serverIds.add(ticket.relatedServerId);
  const visibleServers = canReadServer && serverIds.size
    ? await tx.server.findMany({
        where: { id: { in: [...serverIds] }, ...(session ? serverTeamWhere(session) : {}), teamId: ticket.teamId },
        select: relatedServerSelect,
      })
    : [];
  const serversById = new Map(visibleServers.map((server) => [server.id, server]));
  const relatedServer = ticket.relatedServerId ? serversById.get(ticket.relatedServerId) ?? null : null;
  // Before creation started recording the initial link, only subsequent changes had history.
  // Check older pages before assigning a creation time to the currently visible server.
  if (!cursor && relatedServer && !ticket.escalations.some(row => serverHistoryId(row.reason))) {
    const earlier = history.nextCursor && await tx.ticketEscalation.findFirst({
      where: { ticketId, OR: [{ reason: { startsWith: "Linked server " } }, { reason: { startsWith: "Unlinked server " } }] },
      select: { id: true },
    });
    if (!earlier) events.push({
      id: `ticket-server-${ticket.id}`, at: ticket.createdAt.toISOString(), type: "ticket.linked_server",
      title: "Linked server", actor: actorName(ticket.creator),
      meta: { serverId: relatedServer.id, serverName: relatedServer.name },
    });
  }

  const commandHistoryId = (reason: string | null) => /^(?:Linked|Unlinked) command (?:request )?(.+)$/.exec(reason ?? "")?.[1];
  const commandIds = ticket.escalations.flatMap(row => commandHistoryId(row.reason) ?? []);
  const canReadCommand = !session || sessionHasPermission(session, "command:read");
  const visibleCommands = canReadCommand && commandIds.length ? await tx.commandRequest.findMany({
    where: { id: { in: commandIds }, ...(session ? activeCustomerTeamWhere(session) : {}), teamId: ticket.teamId }, select: { id: true },
  }) : [];
  const visibleCommandIds = new Set(visibleCommands.map(command => command.id));
  for (const esc of ticket.escalations) {
    const historicalCommand = commandHistoryId(esc.reason);
    if (historicalCommand && !visibleCommandIds.has(historicalCommand)) continue;
    const historicalServer = serverHistoryId(esc.reason);
    if (historicalServer && !serversById.has(historicalServer)) continue;
    const isLink = historicalServer || historicalCommand;
    events.push({
      id: `esc-${esc.id}`,
      at: esc.createdAt.toISOString(),
      type: historicalServer ? "ticket.linked_server" : historicalCommand ? "ticket.linked_command" : "ticket.status",
      title: isLink
        ? esc.reason ?? "Link updated"
        : `Status ${esc.fromStatus}${esc.toStatus ? ` → ${esc.toStatus}` : ""}`,
      detail: esc.reason,
      actor: esc.escalatedBy ? actors.get(esc.escalatedBy) ?? esc.escalatedBy : null,
      meta: {
        ...(historicalServer && { serverId: historicalServer, serverName: serversById.get(historicalServer)?.name }),
        ...(isLink && { unlinked: esc.reason?.startsWith("Unlinked ") }),
        fromStatus: esc.fromStatus,
        toStatus: esc.toStatus,
        fromPriority: esc.fromPriority,
        toPriority: esc.toPriority,
        fromAssignee: esc.fromAssignee,
        toAssignee: esc.toAssignee,
      },
    });
  }

  for (const c of ticket.comments) {
    events.push({
      id: `comment-${c.id}`,
      at: c.createdAt.toISOString(),
      type: "ticket.comment",
      title: "Comment",
      detail: c.body,
      actor: actorName(c.author),
    });
  }

  if (!cursor && ticket.closedAt && !ticket.escalations.some(esc => esc.toStatus === "CLOSED" && esc.fromStatus !== "CLOSED")) {
    const earlier = history.nextCursor && await tx.ticketEscalation.findFirst({
      where: { ticketId, toStatus: "CLOSED", fromStatus: { not: "CLOSED" } }, select: { id: true },
    });
    if (!earlier) events.push({
      id: `ticket-closed-${ticket.id}`,
      at: ticket.closedAt.toISOString(),
      type: "ticket.closed",
      title: "Ticket closed",
      actor: actorName(ticket.assignee) ?? actorName(ticket.creator),
    });
  }

  const relatedCommand = await appendCommandEvents(tx, ticket, events, session, canReadServer, canReadCommand);

  // Reverse: other tickets that share this command (or tickets linked from same server for context)
  const reverseTickets = relatedCommand && ticket.relatedCommandId
    ? await tx.ticket.findMany({
        where: {
          relatedCommandId: ticket.relatedCommandId,
          NOT: { id: ticket.id },
          AND: [teamFilter, ticketParticipantFilter(session)],
        },
        select: { id: true, title: true, status: true },
        take: 20,
        orderBy: { updatedAt: "desc" },
      })
    : [];

  events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  return {
    ticketId: ticket.id,
    // Context events are included on the initial page only; subsequent pages extend the ticket history.
    events: cursor ? events.filter(event => event.id.startsWith("esc-") || event.id.startsWith("comment-")) : events,
    nextCursor: history.nextCursor,
    related: {
      server: relatedServer,
      command: relatedCommand,
      reverseTickets,
    },
  };
}

/** Tickets linked to a command request (reverse direction). */
export async function listTicketsForCommand(
  commandRequestId: string,
  session?: TeamSession | null,
) {
  const teamFilter = ticketTeamFilter(session);
  return prisma.ticket.findMany({
    where: { relatedCommandId: commandRequestId, AND: [teamFilter, ticketParticipantFilter(session)] },
    select: { id: true, title: true, status: true, priority: true, updatedAt: true },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
}
