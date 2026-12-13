import { withApiRoute } from "@/lib/auth/api-guard";
import { downloadFiltersSchema, listDownloadTasks } from "@/lib/downloads/service";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "storage:read", optionalTokenPermissions: ["storage:manage-node"], rateLimit: GENERAL_READ_LIMIT, errorMessage: t("apiDownloads.fetchTasksFailed", locale) },
    async ({ session }) => {
      const filters = parseSearchParams(request, downloadFiltersSchema);
      return jsonResponse(await listDownloadTasks(session, filters, locale));
    },
  );
}
