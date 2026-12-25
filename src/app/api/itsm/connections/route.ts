import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/itsm/connections — list ITSM/IM connections (ticket:manage)
 * POST /api/itsm/connections — create connection (ticket:manage)
 */

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { createItsmConnectionSchema } from "@/lib/itsm/schema";
import { createItsmConnection, listItsmConnections } from "@/lib/itsm/service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ticket:manage",
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.list.itsm.connections.d9cdfb0a"),
    },
    async ({ session }) => {
      const connections = await listItsmConnections(session);
      return jsonResponse({ connections });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ticket:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createItsmConnectionSchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.itsm.connection.4353099e"),
    },
    async ({ session, body }) => {
      const connection = await createItsmConnection(body, session);
      await auditUserAction(session.userId, "itsm.connection.create", {
        connectionId: connection.id,
        provider: connection.provider,
        name: connection.name,
      }, undefined, session.currentTeamId);
      return jsonResponse({ connection }, { status: 201 });
    },
  );
}
