import { NextResponse } from "next/server";

import { listAuditLogs } from "@/lib/audit/service";
import { auditFilterQuerySchema } from "@/lib/audit/filters";
import { withApiRoute } from "@/lib/auth/api-guard";
import {
  paginationQuerySchema,
  parseSearchParams,
} from "@/lib/http/parse-search-params";
import { z } from "zod";

export const dynamic = "force-dynamic";

const auditQuerySchema = paginationQuerySchema.extend({
  ...auditFilterQuerySchema.shape,
  sort: z.enum(["time", "actor", "action"]).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
});

export async function GET(request: Request) {
  return withApiRoute(request, { permission: "audit:read" }, async ({ session }) => {
    const { page, pageSize, action, severity, search, actorId, from, to, sort, direction } =
      parseSearchParams(request, auditQuerySchema);

    const result = await listAuditLogs({
      page,
      pageSize,
      action,
      severity,
      search,
      actorId,
      from,
      to,
      sort,
      direction,
      session,
    });
    return NextResponse.json(result);
  });
}
