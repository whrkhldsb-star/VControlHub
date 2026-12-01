import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET / PATCH /api/ai/hosted-actions/[id]
 * - GET: poll live status + bounded masked output for requester's own hosted action.
 * - PATCH: confirm (inline execution or approval submission), approve, or reject.
 */

import { NextResponse } from "next/server";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { getHostedActionLiveStatus, sanitizeStoredActionResult } from "@/lib/ai/hosted-outcome";
import { missingHostedPermission } from "@/lib/ai/hosted-helpers";
import {
  approveHostedAction,
  confirmHostedAction,
  rejectHostedAction,
} from "@/lib/ai/hosted-service";
import {
  collectHostedActionServerIds,
  sanitizeHostedActionForVisibleServers,
} from "@/lib/ai/hosted-snapshot";
import { hostedActionDecisionSchema } from "@/lib/ai/schema";
import { NotFoundError } from "@/lib/errors";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";

import { auditUserAction } from "@/lib/audit/service";
export const dynamic = "force-dynamic";

async function sanitizePatchActionResponse<
  T extends { requesterId?: string; teamId?: string | null; serverId?: string | null; params?: string; result?: string | null; actionType?: string; errorMessage?: string | null },
>(
  action: T,
  session: Parameters<typeof sessionHasPermission>[0] & { userId: string; currentTeamId: string | null; roles: Parameters<typeof serverTeamWhere>[0]["roles"] },
) {
  // INV-A1: never expose creator's stored params/configPreview/result to a different user (e.g. approver).
  if (action.requesterId && action.requesterId !== session.userId) {
    return {
      ...action,
      ...("params" in action ? { params: "{}" } : {}),
      ...("result" in action ? { result: null } : {}),
      ...("errorMessage" in action ? { errorMessage: null } : {}),
      ...("server" in action || "serverId" in action ? { server: null } : {}),
    };
  }
  if (typeof action.params !== "string") {
    return action;
  }
  const canReadAction = !action.actionType || !missingHostedPermission(session, action.actionType);
  const canReadServers = canReadAction && sessionHasPermission(session, "server:read");
  const normalizedAction = { ...action, params: action.params, serverId: action.serverId ?? null, result: action.result ?? null };
  const referencedIds = collectHostedActionServerIds(normalizedAction);
  const visibleIds = new Set<string>();
  if (canReadServers && referencedIds.length > 0) {
    const { prisma } = await import("@/lib/db");
    if (typeof prisma.server?.findMany === "function") {
      const rows = await prisma.server.findMany({
        where: {
          id: { in: referencedIds },
          ...(action.teamId !== null || action.actionType !== "list_servers" ? { teamId: action.teamId ?? null } : {}),
          AND: [serverTeamWhere(session)],
        },
        select: { id: true },
      });
      if (Array.isArray(rows)) {
        for (const row of rows) visibleIds.add(row.id);
      }
    }
  }
  const allVisible = canReadAction && referencedIds.every((sid) => visibleIds.has(sid));
  const nextAction =
    !allVisible
      ? { ...normalizedAction, errorMessage: null, result: sanitizeStoredActionResult(action.result, visibleIds) }
      : normalizedAction;
  return sanitizeHostedActionForVisibleServers(nextAction, visibleIds, canReadAction);
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: ["ai:action:approve", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "command:execute", "playbook:run", "health:read"],
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 404,
      errorMessage: apiCopy("apiCopy.not.found.e3ebaa16"),
    },
    async ({ session }) => {
      const { id } = await params;
      const live = await getHostedActionLiveStatus(id, session);
      if (!live) {
        throw new NotFoundError(apiCopy("apiCopy.not.found.e3ebaa16"));
      }
      return NextResponse.json(live);
    },
  );
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: ["ai:action:approve", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "command:execute", "playbook:run", "health:read"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: hostedActionDecisionSchema,
    },
    async ({ session, body }) => {
      const { id } = await params;

      if (body.action === "confirm" || body.action === "approve") {
        const confirmOptions =
          body.editedCommand !== undefined || body.acknowledgeCritical !== undefined
            ? { editedCommand: body.editedCommand, acknowledgeCritical: body.acknowledgeCritical }
            : undefined;
        const decisionResult = body.action === "confirm"
          ? (confirmOptions ? await confirmHostedAction(id, session, confirmOptions) : await confirmHostedAction(id, session))
          : body.acknowledgeCritical !== undefined
            ? await approveHostedAction(id, session, { acknowledgeCritical: body.acknowledgeCritical })
            : await approveHostedAction(id, session);
        await auditUserAction(
          session.userId,
          "ai.hosted-action.update",
          { actionId: id, decision: body.action },
          undefined,
          session.currentTeamId,
        );
        const { prisma } = await import("@/lib/db");
        const rawAction = await prisma.aiHostedAction.findUnique({ where: { id } });
        const action = rawAction ? await sanitizePatchActionResponse(rawAction, session) : null;
        if (!action || action.status === "FAILED" || action.status === "CANCELLED" || action.status === "REJECTED") {
          const error = action?.errorMessage || apiCopy("apiCopy.operation.failed.4e1af7c7");
          return NextResponse.json({ accepted: true, completed: false, success: false, error, action }, { status: action ? 422 : 404 });
        }
        return NextResponse.json({
          accepted: true,
          completed: action.status === "COMPLETED",
          executedInline: decisionResult ? decisionResult.executedInline : action.status === "EXECUTING",
          requiresApproval: decisionResult ? decisionResult.requiresApproval : action.status === "APPROVED",
          commandRequestId: decisionResult?.commandRequestId ?? action.commandRequestId ?? null,
          success: true,
          action,
        });
      }

      const rawResult = await rejectHostedAction(
        id,
        session,
        body.reason,
      );
      const result = await sanitizePatchActionResponse(rawResult, session);
      await auditUserAction(
        session.userId,
        "ai.hosted-action.update",
        { actionId: id, decision: "reject", reason: body.reason ?? null },
        undefined,
        session.currentTeamId,
      );
      return NextResponse.json({ success: true, action: result });
    },
  );
}
