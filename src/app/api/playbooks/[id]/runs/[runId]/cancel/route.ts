import { jsonResponse } from "@/lib/http/json-response";
import { toPlaybookRunDto } from "@/lib/playbook/run-dto";

import { ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { t } from "@/lib/i18n/service-translations";
import { requirePlaybookId } from "@/lib/playbook/route-params";
import { cancelPlaybookRun } from "@/lib/playbook/service";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id?: string; runId?: string }> };

/**
 * POST /api/playbooks/[id]/runs/[runId]/cancel
 *
 * Stops a queued or running run: the chain dispatches nothing further and the command its current step is waiting
 * on is cancelled too. Starting a run takes playbook:run, and so does stopping one.
 */
export async function POST(request: Request, { params }: Context) {
  return withApiRoute(
    request,
    {
      permission: "playbook:run",
      optionalTokenPermissions: ["command:execute", "command:approve"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: t("backend.playbook.runCancelFailed"),
    },
    async ({ session }) => {
      const id = await requirePlaybookId(params);
      const runId = (await params).runId?.trim();
      if (!runId || runId.length > 64) throw new ValidationError(t("backend.playbook.runNotFound"));
      const run = await cancelPlaybookRun({ playbookId: id, runId, session });
      return jsonResponse({ run: toPlaybookRunDto(run) });
    },
  );
}
