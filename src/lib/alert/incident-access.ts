import { Prisma, type AlertIncidentStatus } from "@prisma/client";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, rawActiveCustomerScope, rawServerScope, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { settleNotices } from "@/lib/notification/settled";

/**
 * Whether the account is named on call by a rule of its customer. Such an
 * account is paged for that rule's incidents, so it may open and acknowledge
 * them without `notification:manage` (rule administration stays behind it).
 */
export async function hasAlertOnCallDuty(session: Pick<SessionPayload, "userId" | "currentTeamId">): Promise<boolean> {
  if (!session.currentTeamId) return false;
  const rule = await prisma.alertRule.findFirst({
    where: { teamId: session.currentTeamId, team: { deletedAt: null }, onCallUserIds: { has: session.userId } },
    select: { id: true },
  });
  return Boolean(rule);
}

/**
 * A customer can see a platform rule on its server, but only an administrator can silence it.
 * In the global history a deleted server leaves its incidents behind. An archived one hides them.
 */
function incidentScope(session: TeamSession | undefined, operation: "read" | "act", onCallOnly?: boolean) {
  if (!session) return Prisma.sql`TRUE`;
  const owner = rawActiveCustomerScope(session, Prisma.sql`r."teamId"`);
  const host = rawServerScope(session, "canRead");
  const platformRule = operation === "read" || isGlobalTeamManager(session) ? Prisma.sql` OR r."teamId" IS NULL` : Prisma.empty;
  const teamScope = seesAllCustomers(session)
    ? Prisma.sql`(${owner}) AND NOT EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND NOT (${host}))`
    : Prisma.sql`(((${owner}) AND i."serverId" IS NULL)
      OR ((r."teamId" = ${session.currentTeamId}${platformRule}) AND EXISTS
        (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND ${host})))`;
  return onCallOnly
    ? Prisma.sql`(${teamScope} AND r."teamId" = ${session.currentTeamId} AND ${session.userId} = ANY(r."onCallUserIds"))`
    : teamScope;
}

/** A server's current customer and platform rules only, even in the global view after a transfer. */
export async function recentServerIncidents(
  tx: Prisma.TransactionClient,
  session: TeamSession,
  server: { id: string; teamId: string | null },
  onCallOnly: boolean,
  limit: number,
) {
  if (onCallOnly && !session.currentTeamId) return [];
  return tx.$queryRaw<Array<{ id: string; status: AlertIncidentStatus; metric: string; ruleName: string; createdAt: Date }>>`
    SELECT i.id, i.status, i.metric, r.name AS "ruleName", i."createdAt"
    FROM alert_incidents i JOIN alert_rules r ON r.id = i."ruleId"
    WHERE i."serverId" = ${server.id} AND (r."teamId" IS NULL OR r."teamId" = ${server.teamId})
      AND ${incidentScope(session, "read", onCallOnly)}
    ORDER BY i."createdAt" DESC, i.id DESC LIMIT ${limit}`;
}

export async function acknowledgeAlertIncident(input: {
  incidentId: string;
  userId: string;
  openedAt?: string | Date;
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
  /**
   * The caller holds no `notification:manage`: only incidents of the rules
   * that name it on call are in reach (anything else answers "not found").
   */
  onCallOnly?: boolean;
}) {
  // Platform-owned alert rules (teamId IS NULL) must not be silenced by a tenant ack,
  // which clears nextNotifyAt and would suppress platform on-call paging / escalation.
  // A platform administrator working inside one customer still owns them.
  const scope = incidentScope(input.session, "act", input.onCallOnly);
  type Row = { id: string; status: AlertIncidentStatus; createdAt: Date; teamId: string | null };
  const read = () => prisma.$queryRaw<Row[]>`SELECT i.id, i.status, i."createdAt", r."teamId" FROM alert_incidents i
    JOIN alert_rules r ON r.id = i."ruleId" WHERE i.id = ${input.incidentId} AND ${scope}`;
  const [incident] = await read();
  if (!incident) throw new NotFoundError(t("backend.alert.alertIncidentNotFound"));
  const openedAt = input.openedAt === undefined ? incident.createdAt : new Date(input.openedAt);
  function checkRound(row: Row) {
    if (row.createdAt.getTime() !== openedAt.getTime()) throw new ConflictError(t("backend.alert.ruleChanged"));
    if (row.status === "RESOLVED") throw new ValidationError(t("backend.alert.resolvedIncidentsCannotBeAcknowledged"));
  }
  checkRound(incident);
  if (incident.status === "ACKNOWLEDGED") return incident;
  const [updated] = await prisma.$queryRaw<Row[]>`UPDATE alert_incidents i SET status = 'ACKNOWLEDGED',
    "acknowledgedAt" = (now() AT TIME ZONE 'UTC'), "updatedAt" = (now() AT TIME ZONE 'UTC'), "acknowledgedById" = ${input.userId}, "nextNotifyAt" = NULL,
    "pendingNotifyChannels" = ARRAY[]::text[]
    FROM alert_rules r WHERE r.id = i."ruleId" AND i.id = ${incident.id} AND i.status = 'OPEN'
      AND i."createdAt" = ${openedAt} AND ${scope}
    RETURNING i.id, i.status, i."createdAt", r."teamId"`;
  if (updated) {
    await settleNotices({ incidentId: updated.id });
    return updated;
  }
  const [current] = await read();
  if (!current) throw new NotFoundError(t("backend.alert.alertIncidentNotFound"));
  checkRound(current);
  if (current.status !== "ACKNOWLEDGED") throw new ConflictError(t("backend.alert.ruleChanged"));
  return current;
}

/**
 * Close an incident by hand: the condition was dealt with, or the alert was a false one, and the list
 * kept it open until a later check saw the metric recover. The same reach as acknowledging. Its unsent
 * channels are no longer waited for. Should the condition still hold, the next evaluation opens a new round
 * of the incident and pages again — a resolved incident is not a silence.
 */
export async function resolveAlertIncidentManually(input: {
  incidentId: string;
  userId: string;
  openedAt?: string | Date;
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
  onCallOnly?: boolean;
}) {
  const scope = incidentScope(input.session, "act", input.onCallOnly);
  type Row = { id: string; status: AlertIncidentStatus; createdAt: Date; teamId: string | null };
  const read = () => prisma.$queryRaw<Row[]>`SELECT i.id, i.status, i."createdAt", r."teamId" FROM alert_incidents i
    JOIN alert_rules r ON r.id = i."ruleId" WHERE i.id = ${input.incidentId} AND ${scope}`;
  const [incident] = await read();
  if (!incident) throw new NotFoundError(t("backend.alert.alertIncidentNotFound"));
  const openedAt = input.openedAt === undefined ? incident.createdAt : new Date(input.openedAt);
  // The round the person saw: a newer opening of the same incident is not resolved by an old click.
  const sameRound = (row: Row) => row.createdAt.getTime() === openedAt.getTime();
  if (!sameRound(incident)) throw new ConflictError(t("backend.alert.ruleChanged"));
  if (incident.status === "RESOLVED") return { ...incident, closedByCaller: false };
  const [updated] = await prisma.$queryRaw<Row[]>`UPDATE alert_incidents i SET status = 'RESOLVED',
    "resolvedAt" = (now() AT TIME ZONE 'UTC'), "updatedAt" = (now() AT TIME ZONE 'UTC'), "nextNotifyAt" = NULL,
    "pendingNotifyChannels" = ARRAY[]::text[]
    FROM alert_rules r WHERE r.id = i."ruleId" AND i.id = ${incident.id} AND i.status IN ('OPEN', 'ACKNOWLEDGED')
      AND i."createdAt" = ${openedAt} AND ${scope}
    RETURNING i.id, i.status, i."createdAt", r."teamId"`;
  if (updated) {
    await settleNotices({ incidentId: updated.id });
    return { ...updated, closedByCaller: true };
  }
  const [current] = await read();
  if (!current) throw new NotFoundError(t("backend.alert.alertIncidentNotFound"));
  if (!sameRound(current)) throw new ConflictError(t("backend.alert.ruleChanged"));
  if (current.status !== "RESOLVED") throw new ConflictError(t("backend.alert.ruleChanged"));
  return { ...current, closedByCaller: false };
}

/** Where the incident list continues: the last row of a page, in its order (status, level desc, newest, id). */
export type AlertIncidentCursor = { status: AlertIncidentStatus; level: number; createdAt: Date; id: string };

const INCIDENT_STATUS_ORDER: AlertIncidentStatus[] = ["OPEN", "ACKNOWLEDGED", "RESOLVED"];

export function encodeAlertIncidentCursor(row: AlertIncidentCursor): string {
  return Buffer.from(JSON.stringify([row.status, row.level, row.createdAt.toISOString(), row.id])).toString("base64url");
}

/** The cursor of a page link, or null when it is not one (a client cannot make the list read anything else). */
export function decodeAlertIncidentCursor(value: string | null | undefined): AlertIncidentCursor | null {
  if (!value || value.length > 512) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [status, level, createdAt, id] = parsed as [unknown, unknown, unknown, unknown];
    if (!INCIDENT_STATUS_ORDER.includes(status as AlertIncidentStatus) || typeof level !== "number" || !Number.isInteger(level)
      || typeof createdAt !== "string" || typeof id !== "string" || !id || id.length > 64) return null;
    const date = new Date(createdAt);
    if (Number.isNaN(date.getTime())) return null;
    return { status: status as AlertIncidentStatus, level, createdAt: date, id };
  } catch {
    return null;
  }
}

/** The rows after the cursor, in the list's order: status, level descending, newest first, id. */
function afterIncidentCursor(cursor: AlertIncidentCursor): Prisma.AlertIncidentWhereInput {
  const laterStatuses = INCIDENT_STATUS_ORDER.slice(INCIDENT_STATUS_ORDER.indexOf(cursor.status) + 1);
  return {
    OR: [
      ...(laterStatuses.length ? [{ status: { in: laterStatuses } }] : []),
      { status: cursor.status, level: { lt: cursor.level } },
      { status: cursor.status, level: cursor.level, createdAt: { lt: cursor.createdAt } },
      { status: cursor.status, level: cursor.level, createdAt: cursor.createdAt, id: { gt: cursor.id } },
    ],
  };
}

export async function listAlertIncidents(options?: {
  status?: AlertIncidentStatus | "ACTIVE";
  incidentId?: string;
  take?: number;
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
  /** Only incidents of the rules that name the caller on call (see {@link hasAlertOnCallDuty}). */
  onCallOnly?: boolean;
  /** Continue after this row: the list used to stop at the first 100 incidents. */
  cursor?: AlertIncidentCursor | null;
}) {
  const statuses: AlertIncidentStatus[] | null = options?.status === "ACTIVE"
    ? ["OPEN", "ACKNOWLEDGED"]
    : options?.status ? [options.status] : null;
  const cursor = options?.cursor ?? null;
  const readIncidents = (db: Prisma.TransactionClient, scope: Prisma.AlertIncidentWhereInput = {}) => db.alertIncident.findMany({
    where: {
      ...(statuses ? { status: statuses.length === 1 ? statuses[0] : { in: statuses } } : {}),
      ...(options?.incidentId ? { id: options.incidentId } : {}),
      ...scope,
      ...(cursor ? { AND: [afterIncidentCursor(cursor)] } : {}),
    },
    orderBy: [{ status: "asc" }, { level: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    take: options?.take ?? 100,
    include: {
      rule: { select: {
        id: true, name: true, escalationMinutes: true, onCallUserIds: true, teamId: true,
        team: { select: { name: true } },
      } },
      acknowledgedBy: { select: { id: true, username: true, displayName: true, teamMembership: { select: { teamId: true } } } },
    },
  });
  const session = options?.session;
  if (!session) return readIncidents(prisma);
  if (!session.currentTeamId && !seesAllCustomers(session)) return [];

  // AlertIncident has no server relation. Read both sides on one snapshot so
  // a transfer during listing cannot mix the old fleet with newer incidents.
  return prisma.$transaction(async (tx) => {
    const ids = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT i.id FROM alert_incidents i JOIN alert_rules r ON r.id = i."ruleId"
      WHERE ${incidentScope(session, "read", options?.onCallOnly)}
        ${statuses ? Prisma.sql`AND i.status = ANY(${statuses}::"AlertIncidentStatus"[])` : Prisma.empty}
        ${options?.incidentId ? Prisma.sql`AND i.id = ${options.incidentId}` : Prisma.empty}
        ${cursor ? Prisma.sql`AND (i.status > ${cursor.status}::"AlertIncidentStatus"
          OR (i.status = ${cursor.status}::"AlertIncidentStatus" AND (i.level < ${cursor.level}
            OR (i.level = ${cursor.level} AND (i."createdAt" < ${cursor.createdAt}
              OR (i."createdAt" = ${cursor.createdAt} AND i.id > ${cursor.id}))))))` : Prisma.empty}
      ORDER BY i.status ASC, i.level DESC, i."createdAt" DESC, i.id ASC LIMIT ${options?.take ?? 100}`;
    return readIncidents(tx, { id: { in: ids.map((row) => row.id) } });
  }, { isolationLevel: "RepeatableRead" });
}

/**
 * Only attach the cause to the authorized round. Reopening reuses the incident id.
 *
 * compat(remove by 2027-12-31): manual resolutions recorded before 2026-12-20 name no opening, only the incident, so
 * one counts for the round it does not predate. Audit rows are evidence and are never rewritten; they leave with the
 * audit log, which keeps 365 days by default (`retention.auditLogDays`). Where it keeps them longer, such an incident
 * shows no cause once this arm is gone, never a wrong one.
 */
export async function incidentClosureCauses(incidents: Array<{ id: string; status: string; createdAt: Date }>) {
  const closed = incidents.filter(row => row.status === "RESOLVED");
  if (!closed.length) return new Map<string, string>();
  const rounds = closed.map(row => Prisma.sql`(${row.id}, ${row.createdAt}::timestamp, ${row.createdAt.toISOString()})`);
  const rows = await prisma.$queryRaw<Array<{ id: string; cause: string }>>`
    SELECT DISTINCT ON (r.id) r.id,
      CASE WHEN a.detail->>'manual' = 'true' THEN 'manual' ELSE 'sample' END AS cause
    FROM audit_logs a JOIN (VALUES ${Prisma.join(rounds)}) r(id, opened, iso) ON a.detail->>'incidentId' = r.id
    WHERE a.action = 'alert_incident.resolve'
      AND ((a.detail->>'openedAt' = r.iso AND a.detail->>'manual' IN ('true', 'false'))
        OR (a.detail->>'openedAt' IS NULL AND a.detail->>'manual' = 'true' AND a."createdAt" >= r.opened))
    ORDER BY r.id, a."createdAt" DESC`;
  return new Map(rows.map(row => [row.id, row.cause]));
}

/**
 * Open measurement incidents whose server sends no values any more: its latest sample carried none (the host did not
 * answer, or could not be read), so the incident's value is the last one measured, not a current reading. Each maps
 * to the time of the server's last sample with values, or null when none is kept.
 */
export async function incidentDataStops(incidents: Array<{ id: string; status: string; metric: string; serverId: string | null }>) {
  const open = incidents.filter(row => row.status !== "RESOLVED" && row.serverId && row.metric !== "server_offline");
  if (!open.length) return new Map<string, Date | null>();
  const serverIds = [...new Set(open.map(row => row.serverId!))];
  const rows = await prisma.$queryRaw<Array<{ id: string; last_data_at: Date | null }>>`
    SELECT s.id, (SELECT MAX(m."createdAt") FROM metric_snapshots m WHERE m."serverId" = s.id AND m."isOnline") AS last_data_at
    FROM unnest(${serverIds}::text[]) AS s(id)
    WHERE (SELECT m."isOnline" FROM metric_snapshots m WHERE m."serverId" = s.id ORDER BY m."createdAt" DESC LIMIT 1) = false`;
  const stopped = new Map(rows.map(row => [row.id, row.last_data_at]));
  return new Map(open.filter(row => stopped.has(row.serverId!)).map(row => [row.id, stopped.get(row.serverId!) ?? null]));
}
