/**
 * The unread count is what needs somebody. Good news (a command that succeeded, an alert that is over) is stored read:
 * it stands in the list and is told to an open page, and adds nothing to the count. And a matter that is settled takes
 * the notices that called for somebody with it, for everybody they went to: an alert that closed or that a person took
 * over, a request that was decided, an approved one that ended. Of an open alert only the newest notice counts, because an
 * escalation says all the ones before it said. A failure stays unread until somebody reads it.
 *
 * Notices of a request from before they named it cannot be told settled: after a month they call for nobody.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { pushUnreadCount } from "./publisher";

const logger = createLogger("notification:settled");

const GOOD_NEWS = ["command_completed", "alert_resolved"] as const;

export const isGoodNews = (type: string) => (GOOD_NEWS as readonly string[]).includes(type);

/** Every notice of an incident links to it. */
export const incidentUrl = (incidentId: string) => `/alert-rules?incident=${incidentId}`;
const INCIDENT_LINK = incidentUrl("");

/** The request a command's notice is about; a row without the parameter names it in its link. One that names none is left alone. */
const REQUEST_ID = Prisma.sql`COALESCE(n."messageParams"->>'requestId', substring(n."actionUrl" FROM 'requestId=([^&#]+)'))`;

const ALERT_SETTLED = Prisma.sql`(n.type = 'server_alert' AND starts_with(COALESCE(n."actionUrl", ''), ${INCIDENT_LINK})
  AND (NOT EXISTS (SELECT 1 FROM alert_incidents i WHERE i.id = substr(n."actionUrl", ${INCIDENT_LINK.length + 1}::int) AND i.status = 'OPEN')
    OR EXISTS (SELECT 1 FROM notifications later WHERE later."userId" = n."userId" AND later.type = 'server_alert'
      AND later."actionUrl" = n."actionUrl" AND (later."createdAt", later.id) > (n."createdAt", n.id))))`;
const REQUEST_SETTLED = Prisma.sql`(${REQUEST_ID} IS NOT NULL AND ((n.type = 'command_pending' AND NOT EXISTS (SELECT 1 FROM command_requests c WHERE c.id = ${REQUEST_ID} AND c.status = 'PENDING_APPROVAL'))
  OR (n.type = 'command_approved' AND NOT EXISTS (SELECT 1 FROM command_requests c WHERE c.id = ${REQUEST_ID} AND c.status IN ('PENDING_APPROVAL', 'APPROVED', 'RUNNING', 'CANCELLING')))))`;

const NAMELESS_REQUEST_DAYS = 30;
const namelessRequestSettled = () => Prisma.sql`(n.type IN ('command_pending', 'command_approved') AND ${REQUEST_ID} IS NULL
  AND n."createdAt" < ${new Date(Date.now() - NAMELESS_REQUEST_DAYS * 86_400_000)})`;

async function markSettled(settled: Prisma.Sql): Promise<number> {
  const rows = await prisma.$queryRaw<{ userId: string }[]>`UPDATE notifications n SET "isRead" = true WHERE NOT n."isRead" AND ${settled} RETURNING n."userId"`;
  for (const userId of new Set(rows.map((row) => row.userId))) pushUnreadCount(userId);
  return rows.length;
}

/** Right after an incident closed, escalated or was taken over, or a request was decided or ended. A failure here holds nothing up. */
export async function settleNotices(about: { incidentId: string } | { commandRequestId: string }): Promise<void> {
  try {
    await markSettled("incidentId" in about
      ? Prisma.sql`n."actionUrl" = ${incidentUrl(about.incidentId)} AND ${ALERT_SETTLED}`
      : Prisma.sql`n.type IN ('command_pending', 'command_approved') AND ${REQUEST_ID} = ${about.commandRequestId} AND ${REQUEST_SETTLED}`);
  } catch (error) {
    logger.warn("could not settle the notices of a closed matter; the maintenance does", { ...about, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Whatever was settled without passing by here (a deleted rule, a process that ended), and rows of earlier releases. */
export function settleAllNotices(): Promise<number> {
  return markSettled(Prisma.sql`(n.type IN (${Prisma.join([...GOOD_NEWS])}) OR ${ALERT_SETTLED} OR ${REQUEST_SETTLED} OR ${namelessRequestSettled()})`);
}
