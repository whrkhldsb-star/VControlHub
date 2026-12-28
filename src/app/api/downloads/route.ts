import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { cancelDownloadTask } from "@/lib/downloads/cancel";
import { controlDownloadTask, patchDownloadSchema } from "@/lib/downloads/control";
import { createDownloadTasks, planDownloads, postDownloadSchema } from "@/lib/downloads/create";
import { downloadFiltersSchema, listDownloadTasks, readDownloadForRetry } from "@/lib/downloads/service";
import { toJsonDto } from "@/lib/format/bigint-json";
import { jsonResponse } from "@/lib/http/json-response";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { downloadFailure } from "./result";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:read", "storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("apiDownloads.createTaskFailed", locale),
      bodySchema: postDownloadSchema,
    },
    async ({ session, body }) => {
      const plan = planDownloads(body.retryTaskId === undefined ? body : await readDownloadForRetry(session, body.retryTaskId, locale));
      if (!plan) return jsonResponse({ error: t("apiDownloads.magnetMixedInBatch", locale) }, { status: 400 });

      // Settle connect access before spending up to fifty DNS lookups on the supplied links.
      const teamAccess = await assertServerTeamAccess(session, plan.body.serverId, "connect");
      if (!teamAccess.ok) return teamAccess.response;
      try {
        return jsonResponse(toJsonDto(await createDownloadTasks(session, plan, locale)));
      } catch (error) {
        return downloadFailure(error);
      }
    },
  );
}

export async function GET(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    { permission: "storage:read", optionalTokenPermissions: ["storage:manage-node", "storage:write", "storage:delete"], rateLimit: GENERAL_READ_LIMIT, errorMessage: t("apiDownloads.fetchTasksFailed", locale) },
    async ({ session }) => {
      const filters = parseSearchParams(request, downloadFiltersSchema);
      return jsonResponse(await listDownloadTasks(session, filters, locale));
    },
  );
}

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
