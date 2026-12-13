import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { cancelDownloadTask } from "@/lib/downloads/cancel";
import { toJsonDto } from "@/lib/format/bigint-json";
import { jsonResponse } from "@/lib/http/json-response";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { downloadFailure } from "./result";

export async function DELETE(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:delete", "storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("apiDownloads.cancelTaskFailed", locale),
    },
    async ({ session }) => {
      const { taskId, purge } = parseSearchParams(
        request,
        z.object({
          taskId: z.string().trim().min(1, t("apiDownloads.missingTaskId", locale)),
          purge: z
            .string()
            .optional()
            .transform((value) => value === "1"),
        }),
      );
      try {
        return jsonResponse(toJsonDto(await cancelDownloadTask(session, taskId, purge, locale)));
      } catch (error) {
        return downloadFailure(error);
      }
    },
  );
}
