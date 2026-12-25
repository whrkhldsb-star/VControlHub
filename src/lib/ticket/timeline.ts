/** Merge ticket history with the lifecycle of its linked command and related tickets. */
import { isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { canReadCommandBody } from "@/lib/command/visibility";
import { fetchTargetOutputTails } from "@/lib/command/target-output";
import { localizeCommandLog } from "@/lib/command";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, rawActiveCustomerScope, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { ticketTeamFilter } from "./list-scope";
import { lockTicket } from "./transaction";
import { historyPage, historyQuery, type HistoryCursor } from "./history-page";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { actorName } from "@/lib/format/actor-name";
import { rollbackCommandKey } from "@/lib/deployment/command-keys";

/**
 * Which tickets the caller may see besides the customer boundary: everyone's with ticket:manage, otherwise only
 * those they created or are assigned (the rule of the ticket list and of a single ticket). The reverse links used
 * the customer boundary alone, so a viewer could read other people's ticket titles through a command.
 */
function ticketParticipantFilter(session?: TeamSession | null): Record<string, unknown> {
  if (!session || sessionHasPermission(session, "ticket:manage")) return {};
  return { OR: [{ createdBy: session.userId }, { assigneeId: session.userId }] };
}

/** Select shape for the optional related server card (both scoped/unscoped branches). */
const relatedServerSelect = { id: true, name: true, host: true } satisfies Prisma.ServerSelect;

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

export type TicketLinkCandidate = {
  id: string;
  /** The server's name, or the command request's title ("" when the title is the hidden command text). */
  label: string;
  /** The server's host, or the command request's status. */
  detail: string | null;
  createdAt?: string;
  titleHidden?: boolean;
};

/** How many candidates one search lists. */
export const TICKET_LINK_CANDIDATE_LIMIT = 20;

/** SQL equivalents of resolveCommandBodyOwners and isCommandDerivedTitle for the link picker. */
function hiddenPickerTitle(session: TeamSession) {
  if (sessionHasPermission(session, "command:approve")) return Prisma.sql`FALSE`;
  const prefix = rollbackCommandKey("");
  // Prefer the run named by the key, including before its commandRequestId is linked. An untraceable rollback has no owner.
  const keyedRun = Prisma.sql`CASE WHEN starts_with(c."idempotencyKey", ${prefix}) THEN substr(c."idempotencyKey", ${prefix.length + 1}::int) END`;
  const owner = Prisma.sql`CASE WHEN c.origin = 'DEPLOYMENT_ROLLBACK' THEN (
    SELECT COALESCE(snapshot."createdBy", source."createdBy") FROM deployment_rollback_runs rb
    JOIN deployment_snapshots snapshot ON snapshot.id = rb."snapshotId"
    JOIN deployment_runs source ON source.id = rb."sourceRunId"
    WHERE rb.id = ${keyedRun} OR rb."commandRequestId" = c.id
    ORDER BY (rb.id = ${keyedRun}) DESC NULLS LAST, rb.id LIMIT 1
  ) ELSE c."requesterId" END`;
  // btrim/ltrim default to ASCII space; the body policy uses ECMAScript trim/trimStart on every line.
  const whitespace = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  const label = Prisma.sql`btrim(c.title, ${whitespace})`;
  return Prisma.sql`(${owner} IS DISTINCT FROM ${session.userId} AND ${label} <> '' AND EXISTS (
    SELECT 1 FROM string_to_table(c.command, chr(10)) AS lines(line) WHERE starts_with(ltrim(line, ${whitespace}), ${label})
  ))`;
}

/**
 * What a ticket can be linked to: the servers, and the most recent command requests, of the ticket's
 * customer that the caller may read — the same rule linkTicketServer and linkTicketCommand enforce, so every
 * candidate can be linked. The page used to ask for their internal ids typed by hand. `q` matches a name,
 * host or title, or an id pasted whole.
 */
export async function listTicketLinkCandidates(input: {
  ticketId: string;
  kind: "server" | "command";
  q?: string;
  session: TeamSession;
}): Promise<TicketLinkCandidate[]> {
  const ticket = await prisma.ticket.findFirst({ where: { id: input.ticketId, ...ticketTeamFilter(input.session) }, select: { id: true, teamId: true } });
  if (!ticket) throw new NotFoundError(t("backend.ticket.ticketNotFound"));
  const q = input.q?.trim().slice(0, 200) || "";
  const contains = q ? { contains: escapeLikeLiteral(q), mode: "insensitive" as const } : null;
  if (input.kind === "server") {
    if (!sessionHasPermission(input.session, "server:read")) {
      throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: "server:read" }));
    }
    const servers = await prisma.server.findMany({
      where: { AND: [serverTeamWhere(input.session), { teamId: ticket.teamId }, ...(contains ? [{ OR: [{ name: contains }, { host: contains }, { id: q }] }] : [])] },
      select: relatedServerSelect,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: TICKET_LINK_CANDIDATE_LIMIT,
    });
    return servers.map((server) => ({ id: server.id, label: server.name, detail: server.host }));
  }
  if (!sessionHasPermission(input.session, "command:read")) {
    throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: "command:read" }));
  }
  // A blank search lists recent requests (even a hidden title); a pasted ID may find one with a blank label.
  // For text searches, only a visible label can match, before the page limit and in the same database snapshot.
  const commands = await prisma.$queryRaw<{ id: string; label: string; detail: string; createdAt: Date; titleHidden: boolean }[]>`
    SELECT c.id, CASE WHEN v.hidden THEN '' ELSE c.title END AS label, c.status::text AS detail, c."createdAt", v.hidden AS "titleHidden"
    FROM command_requests c CROSS JOIN LATERAL (SELECT ${hiddenPickerTitle(input.session)} AS hidden) v
    WHERE ${rawActiveCustomerScope(input.session, Prisma.sql`c."teamId"`)} AND c."teamId" IS NOT DISTINCT FROM ${ticket.teamId}
      ${contains ? Prisma.sql`AND (c.id = ${q} OR (c.title ILIKE ${`%${contains.contains}%`} AND NOT v.hidden))` : Prisma.empty}
    ORDER BY c."createdAt" DESC, c.id DESC LIMIT ${TICKET_LINK_CANDIDATE_LIMIT}`;
  return commands.map(({ id, label, detail, createdAt, titleHidden }) => ({ id, label, detail, createdAt: createdAt.toISOString(), ...(titleHidden && { titleHidden }) }));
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

  let relatedCommand: {
    id: string;
    title: string;
    titleHidden?: boolean;
    command: string;
    status: string;
    createdAt: string;
  } | null = null;

  if (ticket.relatedCommandId && canReadCommand) {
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

    if (cmd) {
      const bodyOwners = session ? await resolveCommandBodyOwners([cmd]) : null;
      const showBody = !session || canReadCommandBody(session.userId, bodyOwners?.get(cmd.id) ?? null, sessionHasPermission(session, "command:approve"));
      const titleHidden = !showBody && isCommandDerivedTitle(cmd.title, cmd.command);
      relatedCommand = {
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
    }
  }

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
