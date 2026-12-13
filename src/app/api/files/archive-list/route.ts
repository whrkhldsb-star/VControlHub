import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { archiveListQuerySchema } from "@/lib/files/schema";
import { t as serviceTranslate } from "@/lib/i18n/service-translations";
import { listFileArchive } from "@/lib/files/archive-list";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withApiRoute(
    request,
    { permission: "storage:read", errorMessage: apiCopy("apiCopy.failed.to.read.archive.27c0af4a") },
    async ({ session }) => {
      const query = parseSearchParams(request, archiveListQuerySchema);
      const result = await listFileArchive(session, query, request.signal);
      if ("remoteArchive" in result) {
        return jsonResponse(
          { error: serviceTranslate("backend.storageHardening.archive.remoteListingUnsupported"), code: "BAD_REQUEST", remoteArchive: true },
          { status: 400 },
        );
      }
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
