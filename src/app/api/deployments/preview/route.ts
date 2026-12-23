import { z } from "zod";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { previewDeploymentSubmission } from "@/lib/deployment/service";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const previewDeploymentSchema = z.object({
  templateId: z.string().trim().min(1, "templateId is required"),
  serverIds: z
    .array(z.string().trim().min(1, "Target server is required"))
    .min(1, "At least 1 target server must be selected"),
  variables: z
    .record(z.string().max(64), z.string().max(16_384))
    .refine((obj) => Object.keys(obj).length <= 50)
    .default({}),
});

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
      bodySchema: previewDeploymentSchema,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ session, body }) => {
      const preview = await previewDeploymentSubmission(body, session);
      // The rendered command is the template's text with the caller's values: shown to those who may read commands.
      const canReadCommand = sessionHasPermission(session, "command:read");
      return jsonResponse({ preview: canReadCommand ? preview : { ...preview, renderedCommand: "" } });
    },
  );
}
