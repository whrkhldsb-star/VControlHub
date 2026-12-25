import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/itsm/connections/[id]/test — outbound connectivity probe
 */
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { testItsmConnection } from "@/lib/itsm/service";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z
  .object({
    message: z.string().trim().max(500).optional(),
  })
  .strict()
  .optional()
  .default({});

export async function POST(request: Request, context: RouteContext) {
  const { id } = await context.params;
  return withApiRoute(
    request,
    {
      permission: "ticket:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.test.itsm.connection.59690fa3"),
    },
    async ({ session, body }) => {
      const result = await testItsmConnection(id, body?.message, session);
      await auditUserAction(session.userId, "itsm.connection.test", {
        connectionId: id,
        ok: result.ok,
      }, undefined, session.currentTeamId);
      return jsonResponse(result, { status: result.ok ? 200 : 502 });
    },
  );
}
