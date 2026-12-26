import { sessionHasPermission } from "@/lib/auth/authorization";
import { Prisma } from "@prisma/client";
import { rawActiveCustomerScope, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { ticketTeamFilter } from "./list-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { rollbackCommandKey } from "@/lib/deployment/command-keys";

/** Select shape for the optional related server card (both scoped/unscoped branches). */
export const relatedServerSelect = { id: true, name: true, host: true } satisfies Prisma.ServerSelect;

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
