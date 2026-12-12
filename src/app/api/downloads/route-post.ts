import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { createDownloadTasks, planDownloads, postDownloadSchema } from "@/lib/downloads/create";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { assertServerTeamAccess } from "@/lib/server/team-access";
import { downloadResponse } from "./result";

export async function POST(request: Request) {
  const locale = await getServerLocale();
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: t("apiDownloads.createTaskFailed", locale),
      bodySchema: postDownloadSchema,
    },
    async ({ session, body }) => {
      const plan = planDownloads(body);
      if (!plan) return NextResponse.json({ error: t("apiDownloads.magnetMixedInBatch", locale) }, { status: 400 });

      // Settle connect access before spending up to fifty DNS lookups on the supplied links.
      const teamAccess = await assertServerTeamAccess(session, body.serverId, "connect");
      if (!teamAccess.ok) return teamAccess.response;
      return downloadResponse(await createDownloadTasks(session, plan, locale));
    },
  );
}
