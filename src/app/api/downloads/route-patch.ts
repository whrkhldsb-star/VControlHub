import { withApiRoute } from "@/lib/auth/api-guard";
import { controlDownloadTask, patchDownloadSchema } from "@/lib/downloads/control";
import { toJsonDto } from "@/lib/format/bigint-json";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { downloadFailure } from "./result";

export async function PATCH(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("apiDownloads.operationFailed", locale),
      bodySchema: patchDownloadSchema,
    },
    async ({ session, body }) => {
      try {
        return jsonResponse(toJsonDto(await controlDownloadTask(session, body, locale)));
      } catch (error) {
        return downloadFailure(error);
      }
    },
  );
}
