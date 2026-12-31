import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { listVisibleJobEvents } from "@/lib/composition/job-events";
import { requireJobForEvents } from "@/lib/job/event-access";
import { ValidationError } from "@/lib/errors";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const MAX_LIMIT = 500;

/**
 * `limit` is validated rather than silently clamped: the old `parseLimit` turned
 * `?limit=abc` into 100, so a caller with a broken query string got a plausible
 * page instead of being told. Out-of-range and non-numeric values are now the
 * same 400 every other list route returns. Omitting it — or passing `?limit=`,
 * which the old code also treated as absent — still falls back to
 * `listJobEvents`' own default.
 */
const eventsQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === "" || v == null ? undefined : v),
    z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
  ),
  beforeId: z.string().trim().min(1).optional(),
});

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "task:read",
      optionalTokenPermissions: [
        "team:manage", "storage:read", "storage:manage-node", "playbook:read", "notification:manage", "server:read", "command:read",
      ],
      errorMessage: apiCopy("apiCopy.failed.to.fetch.task.events.b6f1aa39"),
    },
    async ({ session }) => {
      const { id: rawId } = await params;
      const id = rawId?.trim();
      if (!id) {
        throw new ValidationError(apiCopy("apiCopy.missing.task.id.802f7a13"));
      }
      const job = await requireJobForEvents(id, session);
      const { limit, beforeId } = parseSearchParams(request, eventsQuerySchema);
      return jsonResponse(await listVisibleJobEvents(job, session, { limit, beforeId }));
    },
  );
}
