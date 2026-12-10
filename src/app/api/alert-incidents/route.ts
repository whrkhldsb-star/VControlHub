import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/alert-incidents — list open/ack/resolved incidents
 * POST /api/alert-incidents — acknowledge an incident { incidentId }
 *
 * Both are for `notification:manage`, and for the accounts a rule names on call: they are paged for its
 * incidents, so they may read and acknowledge those (and only those) without managing alert rules.
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  acknowledgeAlertIncident,
  hasAlertOnCallDuty,
  listAlertIncidents,
} from "@/lib/alert/incidents";
import { canSeeIncidentDelivery, incidentOwnership } from "@/lib/alert/incident-visibility";
import { auditUserAction } from "@/lib/audit/service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { hasBearerAuthorization } from "@/lib/auth/bearer-token";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";

const listQuerySchema = z.object({
  status: z.enum(["OPEN", "ACKNOWLEDGED", "RESOLVED"]).optional(),
});

const ackSchema = z.object({
  incidentId: z.string().trim().min(1),
  openedAt: z.iso.datetime(),
});

/**
 * An API token needs the `notification:manage` scope, as before. A browser session is admitted signed in and
 * the handler decides: alert managers see everything in their scope, an on-call account its own rules' incidents.
 */
function incidentGuard(request: Request) {
  return hasBearerAuthorization(request)
    ? { permission: "notification:manage" as const }
    : { requireAuth: true as const };
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      ...incidentGuard(request),
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.list.alert.incidents.ec5a7436"),
    },
    async ({ session }) => {
      const { status } = parseSearchParams(request, listQuerySchema);
      const canManage = sessionHasPermission(session, "notification:manage");
      if (!canManage && !(await hasAlertOnCallDuty(session))) {
        throw new ForbiddenError(apiCopy("apiCopy.missing.permission.db2e4ec2", { v0: "notification:manage" }), {
          permission: "notification:manage",
        });
      }
      const incidents = await listAlertIncidents({ status, session, onCallOnly: !canManage });
      return NextResponse.json({
        incidents: incidents.map((i) => {
          // Delivery state of a platform rule (its mail/bot errors, on-call admins) is the owner's, not the customer's.
          const delivery = canSeeIncidentDelivery(session, i.rule);
          return {
            ...incidentOwnership(session, i.rule),
            id: i.id,
            fingerprint: i.fingerprint,
            ruleId: i.ruleId,
            ruleName: i.rule?.name ?? null,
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
            pendingNotifyChannels: delivery ? i.pendingNotifyChannels ?? [] : [],
            nextNotifyAt: delivery ? i.nextNotifyAt?.toISOString() ?? null : null,
            lastNotifyError: delivery ? i.lastNotifyError ?? null : null,
            resolvedAt: i.resolvedAt?.toISOString() ?? null,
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
      ...incidentGuard(request),
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: ackSchema,
      errorMessage: apiCopy("apiCopy.failed.to.acknowledge.alert.incident.fc342151"),
    },
    async ({ session, body }) => {
      const result = await acknowledgeAlertIncident({
        incidentId: body.incidentId,
        openedAt: body.openedAt,
        userId: session.userId,
        session,
        // Without the permission the acknowledgement reaches the caller's on-call incidents only; any other
        // id answers "not found", so it cannot be used to probe which incidents exist.
        onCallOnly: !sessionHasPermission(session, "notification:manage"),
      });
      await auditUserAction(session.userId, "alert_incident.acknowledge", {
        incidentId: result.id,
        status: result.status,
      }, undefined, result.teamId);
      return NextResponse.json({ success: true, incident: result });
    },
  );
}
