import { deploymentDraftSchema } from "../schema";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { previewDeploymentSubmission } from "@/lib/deployment/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/**
 * POST /api/deployments/preview
 *
 * What launching this deployment would do, without launching it: the command as it will run, its risk, whether it
 * waits for approval and why, and whether the caller may approve it themselves. Nothing is written.
 */
export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "deploy:run",
      optionalTokenPermissions: ["command:read", "command:execute", "command:approve", "server:read"],
      rateLimit: GENERAL_READ_LIMIT,
      bodySchema: deploymentDraftSchema,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ session, body }) => {
      const { canaryFirst, maxConcurrency, stopOnFailure, ...input } = body;
      const preview = await previewDeploymentSubmission({
        ...input, rollout: { canaryFirst, maxConcurrency, stopOnFailure },
      }, session);
      // The rendered command is the template's text with the caller's values: shown to those who may read commands.
      const canReadCommand = sessionHasPermission(session, "command:read");
      return jsonResponse({ preview: canReadCommand ? preview : { ...preview, renderedCommand: "", renderedRollbackCommand: null } });
    },
  );
}
