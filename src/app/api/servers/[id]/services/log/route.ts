/** GET /api/servers/[id]/services/log?name=… — the newest log lines of one service, masked, read directly. */
import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { serviceLogRead } from "@/lib/operations/access";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { apiCopy } from "@/lib/i18n/api-copy";
import { readServiceLog } from "@/lib/server-services";

export const dynamic = "force-dynamic";

const logQuerySchema = z.object({ name: z.string().trim().min(1).max(256) });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // The log itself takes command:read as well (readServiceLog).
    { ...serviceLogRead, rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.services.log.failed") },
    async ({ session }) => {
      const { id } = await params;
      const { name } = parseSearchParams(request, logQuerySchema);
      return jsonResponse(await readServiceLog(session, id, name));
    },
  );
}
