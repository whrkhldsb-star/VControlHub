/**
 * GET    /api/servers/[id]/services/watches — the marked services ("tell me when it stops"), the newest check, the rule.
 * POST   /api/servers/[id]/services/watches — mark one; the first mark of a customer may create the rule.
 * DELETE /api/servers/[id]/services/watches?name=… — unmark one.
 */
import { z } from "zod";
import { ensureServiceDownRule, serviceDownRuleFor } from "@/lib/alert/service-down-rule";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { apiCopy } from "@/lib/i18n/api-copy";
import { listServiceWatches, markServiceWatch, unmarkServiceWatch, type ServiceWatchListDto, type ServiceWatchMarkedDto } from "@/lib/server-services";

export const dynamic = "force-dynamic";

const nameSchema = z.object({ name: z.string().trim().min(1).max(256) });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permission: "server:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.services.watch.list.failed") },
    async ({ session }) => {
      const { id } = await params;
      const { list, server } = await listServiceWatches(session, id);
      return jsonResponse<ServiceWatchListDto>({ ...list, rule: await serviceDownRuleFor(server) });
    },
  );
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    // Who may file commands on the server may mark its services (markServiceWatch also checks `connect`).
    { permission: "command:create", rateLimit: GENERAL_WRITE_LIMIT, bodySchema: nameSchema, errorMessage: apiCopy("apiCopy.services.watch.mark.failed") },
    async ({ session, body }) => {
      const { id } = await params;
      const { watch, server } = await markServiceWatch(session, id, body.name);
      const { rule, created } = await ensureServiceDownRule(session, server);
      return jsonResponse<ServiceWatchMarkedDto>({ watch, rule, ruleCreated: created }, { status: 201 });
    },
  );
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withApiRoute(
    request,
    { permission: "command:create", rateLimit: GENERAL_WRITE_LIMIT, errorMessage: apiCopy("apiCopy.services.watch.unmark.failed") },
    async ({ session }) => {
      const { id } = await params;
      const { name } = parseSearchParams(request, nameSchema);
      await unmarkServiceWatch(session, id, name);
      return jsonResponse({ ok: true });
    },
  );
}
