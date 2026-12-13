import { withApiRoute } from "@/lib/auth/api-guard";
import { listRecentDownloads } from "@/lib/downloads/service";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read", optionalTokenPermissions: ["storage:manage-node"], rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.fetch.recent.downloads.a2df5c2c") },
    async ({ session }) => {
      const downloads = await listRecentDownloads(session);
      return jsonResponse({ downloads });
    },
  );
}
