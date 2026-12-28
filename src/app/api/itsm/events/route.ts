import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/itsm/events — recent ITSM event log (ticket:manage); `?attention=1` lists the outbound
 *      deliveries that wait for an operator instead
 * POST /api/itsm/events — settle one of those: { eventId, received } (received: the receiver has it, do
 *      not send again; otherwise queue it once more)
 */
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenAuditDetail } from "@/lib/auth/bearer-token";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { reconcileDelivery } from "@/lib/itsm/service-outbound";
import { listItsmEvents } from "@/lib/itsm/service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/**
 * `limit` is validated instead of merely checked for finiteness. `Number("5.7")`
 * is finite, so the old code handed a fractional row count to Prisma `take` and
 * the caller got a 500; `?limit=-5` was finite too, and a negative `take` makes
 * Prisma page backwards from the oldest end instead of returning newest-first.
 * Both are now the same 400 every other list route returns.
 */
const eventsQuerySchema = z.object({
  connectionId: z.string().trim().min(1).optional(),
  ticketId: z.string().trim().min(1).optional(),
  limit: z.preprocess(
    (value) => (value === "" || value == null ? undefined : value),
    z.coerce.number().int().min(1).max(200).default(50),
  ),
  after: z.string().trim().min(1).max(256).optional(),
  afterTime: z.iso.datetime().optional(),
  attention: z.enum(["1", "true"]).optional(),
}).refine(({ after, afterTime, attention }) => after === undefined && afterTime === undefined || Boolean(attention && after && afterTime));

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ticket:manage",
      rateLimit: GENERAL_READ_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.failed.to.list.itsm.events.18cabf07"),
    },
    async ({ session }) => {
      const { connectionId, ticketId, limit, attention, after, afterTime } = parseSearchParams(
        request,
        eventsQuerySchema,
      );
      const events = await listItsmEvents({
        connectionId,
        ticketId,
        limit: attention ? limit + 1 : limit,
        after: after && afterTime ? { id: after, createdAt: new Date(afterTime) } : undefined,
        needsAttention: attention !== undefined,
        session,
      });
      return jsonResponse(attention ? { events: events.slice(0, limit), hasMore: events.length > limit } : { events });
    },
  );
}

const reconciliation = z.object({ eventId: z.string().min(1).max(256), received: z.boolean() }).strict();

export async function POST(request: Request) {
  return withApiRoute(request, { permission: "ticket:manage", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: reconciliation }, async ({ session, body }) => {
    const result = await reconcileDelivery(session, body.eventId, body.received);
    await auditUserAction(session.userId, "itsm.connection.update", {
      eventId: result.id,
      reconciled: body.received ? "received" : "resend",
      status: result.status,
      ...tokenAuditDetail(session),
    }, undefined, session.currentTeamId);
    return jsonResponse(result);
  });
}
