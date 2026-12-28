import { apiCopy } from "@/lib/i18n/api-copy";
import { z } from "zod";


import { withApiRoute } from "@/lib/auth/api-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { decodeExpectedTeam } from "@/lib/http/expected-team";
import { ConflictError, ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { listMediaPage, MEDIA_MAX_PAGE_SIZE } from "@/lib/media/service";

import { enqueueMediaScan, mediaScanStatus } from "@/lib/media/scan-job";
import { jsonResponse } from "@/lib/http/json-response";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get("job") === "1") {
    return withApiRoute(request, { permission: "media:manage", rateLimit: GENERAL_READ_LIMIT }, async ({ session }) => {
      const { id, scope } = parseSearchParams(request, z.object({ id: z.string().min(1).max(128).optional(), scope: z.string().min(1).max(256).optional() }));
      // The expected-team header is write-only. A stale tab must not restore the new customer's latest scan.
      if (scope !== undefined) {
        const expected = decodeExpectedTeam(scope);
        if (expected === undefined || expected !== (session.currentTeamId ?? null)) throw new ConflictError(t("api.auth.customerContextChanged"));
      }
      return jsonResponse({ job: await mediaScanStatus(session, id) }, { headers: { "Cache-Control": "private, no-store" } });
    });
  }
  return withApiRoute(
    request,
    { permission: "storage:read", rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.media.list.74ffa9e4") },
    async ({ session }) => {
      const { type, q, favorite, tag, page, pageSize } = parseSearchParams(
        request,
        z.object({
          type: z.enum(["image", "video", "audio"]).optional(),
          q: z.string().trim().min(1).optional(),
          favorite: z
            .string()
            .optional()
            .transform((value) => value === "1"),
          tag: z.string().trim().min(1).optional(),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(MEDIA_MAX_PAGE_SIZE).default(MEDIA_MAX_PAGE_SIZE),
        }),
      );

      const filters = { mediaType: type, q, favorite: favorite ? true : undefined, tag, session };
      return jsonResponse(await listMediaPage({ ...filters, page, pageSize }));
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "media:manage",
      optionalTokenPermissions: ["storage:read"],
      enforceExpectedTeam: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ session }) => {
      if (verifiedBearerTokenId(session) && !sessionHasPermission(session, "storage:read")) throw new ForbiddenError();
      // A scan runs as a job (`?job=1`) that the page polls. The flag is required, so a page that still waits
      // for the result in this response is refused before anything starts, instead of handed a job it cannot read.
      const { nodeId, requestKey } = parseSearchParams(request, z.object({
        job: z.literal("1"), nodeId: z.string().min(1).max(128).optional(), requestKey: z.uuid().optional(),
      }));
      return jsonResponse({ job: await enqueueMediaScan(session, nodeId ?? null, requestKey ?? null) }, { status: 202 });
    },
  );
}
