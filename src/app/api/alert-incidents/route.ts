import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/alert-incidents — list open/ack/resolved incidents, a page at a time (`?cursor=` from `nextCursor`)
 * POST /api/alert-incidents — acknowledge an incident { incidentId, openedAt }, or resolve it by hand
 *      { incidentId, openedAt, action: "resolve" }
 *
 * Both are for `notification:manage`, and for the accounts a rule names on call: they are paged for its
 * incidents, so they may read and acknowledge those (and only those) without managing alert rules.
 */
import { z } from "zod";

import {
  acknowledgeAlertIncident,
  decodeAlertIncidentCursor,
  encodeAlertIncidentCursor,
  hasAlertOnCallDuty,
  listAlertIncidents,
  resolveAlertIncidentManually,
} from "@/lib/alert/incidents";
import { canSeeIncidentDelivery, incidentOwnership } from "@/lib/alert/incident-visibility";
import { incidentClosureCauses, incidentDataStops } from "@/lib/alert/incident-access";
import { openingsWithinDay } from "@/lib/alert/repeat-openings";
import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { jsonResponse } from "@/lib/http/json-response";
import { remediationJobs } from "@/lib/operation-task/service";

const listQuerySchema = z.object({
  status: z.enum(["OPEN", "ACKNOWLEDGED", "RESOLVED", "ACTIVE"]).optional(),
  focus: z.string().trim().min(1).max(128).optional(),
  cursor: z.string().trim().min(1).max(512).optional(),
});

/** Incidents per page; the list used to stop at the first 100 with no way past them. */
const INCIDENT_PAGE_SIZE = 100;

const ackSchema = z.object({
  incidentId: z.string().trim().min(1),
  openedAt: z.iso.datetime(),
  /** "acknowledge" when absent, as before; "resolve" closes the incident by hand. */
  action: z.enum(["acknowledge", "resolve"]).optional(),
});

/**
 * An API token needs the `notification:manage` scope, as before. A browser session is admitted signed in and
 * the handler decides: alert managers see everything in their scope, an on-call account its own rules' incidents.
 */
const tokenPermissions = tokenRoutePermissions["/api/alert-incidents"];

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      tokenPermissions,
      optionalTokenPermissions: ["server:read", "playbook:read", "task:read", "team:manage"],
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.list.alert.incidents.ec5a7436"),
    },
    async ({ session }) => {
      const { status: requestedStatus, focus, cursor: cursorParam } = parseSearchParams(request, listQuerySchema);
      const canManage = sessionHasPermission(session, "notification:manage");
      if (!canManage && !(await hasAlertOnCallDuty(session))) {
        throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: "notification:manage" }), {
          permission: "notification:manage",
        });
      }
      const cursor = cursorParam ? decodeAlertIncidentCursor(cursorParam) : null;
      if (cursorParam && !cursor) throw new ValidationError(apiCopy("apiCopy.alertIncident.invalidCursor"));
      const scope = { session, onCallOnly: !canManage };
      const linked = focus && !cursor && !requestedStatus
        ? (await listAlertIncidents({ ...scope, incidentId: focus, take: 1 }))[0] : undefined;
      const status = requestedStatus ?? (focus ? linked?.status === "RESOLVED" ? "RESOLVED" : "ACTIVE" : undefined);
      const rows = await listAlertIncidents({ status, ...scope, cursor, take: INCIDENT_PAGE_SIZE + 1 });
      const incidents = rows.slice(0, INCIDENT_PAGE_SIZE);
      const last = incidents.at(-1);
      // A pinned row outside the page must not move its cursor.
      if (linked && !incidents.some(row => row.id === linked.id)) incidents.unshift(linked);
      const [causes, dataStops, jobs] = await Promise.all([
        incidentClosureCauses(incidents), incidentDataStops(incidents), remediationJobs(incidents, session),
      ]);
      const now = new Date();
      return jsonResponse({
        nextCursor: rows.length > INCIDENT_PAGE_SIZE && last ? encodeAlertIncidentCursor(last) : null,
        incidents: incidents.map((i) => {
          // Once a person has taken it on, "retries stopped, check the channels" is no longer news about it. A recovery is
          // owed to its channels like the alert was.
          const awaitingDelivery = i.status !== "ACKNOWLEDGED";
          // Delivery state of a platform rule (its mail/bot errors, on-call admins) is the owner's, not the customer's.
          const delivery = canSeeIncidentDelivery(session, i.rule);
          return {
            ...incidentOwnership(session, i.rule),
            id: i.id,
            ...(jobs.has(i.id) && { remediationJobs: jobs.get(i.id) }),
            fingerprint: i.fingerprint,
            ruleId: i.ruleId,
            ruleName: i.rule?.name ?? null,
            ruleTeamName: delivery ? i.rule?.team?.name ?? null : null,
            serverId: i.serverId,
            serverName: i.serverName,
            metric: i.metric,
            operator: i.operator,
            threshold: i.threshold,
            value: i.value,
            status: i.status,
            level: i.level,
            title: i.title,
            message: i.message,
            acknowledgedAt: i.acknowledgedAt?.toISOString() ?? null,
            acknowledgedBy: i.acknowledgedBy && delivery && (
              isGlobalTeamManager(session)
              || !("teamMembership" in i.acknowledgedBy)
              || i.acknowledgedBy.id === session.userId
              || (i.acknowledgedBy as { teamMembership?: { teamId?: string | null } | null }).teamMembership?.teamId === session.currentTeamId
            )
              ? {
                  id: i.acknowledgedBy.id,
                  username: i.acknowledgedBy.username,
                  displayName: i.acknowledgedBy.displayName,
                }
              : null,
            escalatedAt: i.escalatedAt?.toISOString() ?? null,
            lastNotifiedAt: i.lastNotifiedAt?.toISOString() ?? null,
            pendingNotifyChannels: delivery && awaitingDelivery ? i.pendingNotifyChannels ?? [] : [],
            nextNotifyAt: delivery && awaitingDelivery ? i.nextNotifyAt?.toISOString() ?? null : null,
            lastNotifyError: delivery ? i.lastNotifyError ?? null : null,
            resolvedAt: i.resolvedAt?.toISOString() ?? null,
            closureCause: causes.get(i.id),
            dataStopped: dataStops.has(i.id) ? { since: dataStops.get(i.id)?.toISOString() ?? null } : null,
            openingsInDay: openingsWithinDay(i.recentOpenings, now),
            pushesHeld: delivery && i.pushesHeld,
            createdAt: i.createdAt.toISOString(),
            escalationMinutes: i.rule?.escalationMinutes ?? 30,
            onCallUserIds: delivery ? i.rule?.onCallUserIds ?? [] : [],
          };
        }),
      });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      tokenPermissions,
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: ackSchema,
      errorMessage: apiCopy("apiCopy.failed.to.acknowledge.alert.incident.fc342151"),
    },
    async ({ session, body }) => {
      const input = {
        incidentId: body.incidentId,
        openedAt: body.openedAt,
        userId: session.userId,
        session,
        // Without the permission the acknowledgement reaches the caller's on-call incidents only; any other
        // id answers "not found", so it cannot be used to probe which incidents exist.
        onCallOnly: !sessionHasPermission(session, "notification:manage"),
      };
      if (body.action === "resolve") {
        const { closedByCaller, ...result } = await resolveAlertIncidentManually(input);
        if (closedByCaller) await auditUserAction(session.userId, "alert_incident.resolve", {
          incidentId: result.id,
          openedAt: result.createdAt.toISOString(),
          status: result.status,
          manual: true,
        }, undefined, result.teamId);
        return jsonResponse({ success: true, incident: result });
      }
      const result = await acknowledgeAlertIncident(input);
      await auditUserAction(session.userId, "alert_incident.acknowledge", {
        incidentId: result.id,
        status: result.status,
      }, undefined, result.teamId);
      return jsonResponse({ success: true, incident: result });
    },
  );
}
