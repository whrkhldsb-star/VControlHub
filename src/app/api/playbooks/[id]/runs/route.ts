import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { jsonResponse } from "@/lib/http/json-response";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { requirePlaybookId } from "@/lib/playbook/route-params";
import { PLAYBOOK_APPROVAL_PERMISSION, PLAYBOOK_COMMAND_PERMISSION, PLAYBOOK_SERVER_READ_PERMISSION } from "@/lib/playbook/permissions";
import { toPlaybookRunDto } from "@/lib/playbook/run-dto";
import { listPlaybookRuns } from "@/lib/playbook/service";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id?: string }> };

export async function GET(request: Request, { params }: Context) {
  return withApiRoute(
    request,
    { permission: "playbook:read", optionalTokenPermissions: [PLAYBOOK_SERVER_READ_PERMISSION, PLAYBOOK_COMMAND_PERMISSION, PLAYBOOK_APPROVAL_PERMISSION], rateLimit: GENERAL_READ_LIMIT, errorMessage: apiCopy("apiCopy.failed.to.load.playbook.runs.4443c703") },
    async ({ session }) => {
      const id = await requirePlaybookId(params);
      const runs = await listPlaybookRuns(id, session);
      return jsonResponse({ runs: runs.map(toPlaybookRunDto) });
    },
  );
}
