import { z } from "zod";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { MAX_PUBLIC_COMMAND_TARGETS, rolloutConcurrencySchema } from "@/lib/command/schema";
import { previewCommandSubmission } from "@/lib/command/preview";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const previewCommandBodySchema = z.object({
  command: z.string().max(10_000, "Command content is too long"),
  serverIds: z.array(z.string().trim().min(1)).max(MAX_PUBLIC_COMMAND_TARGETS).optional(),
  approvalRequired: z.boolean().optional(),
  canaryFirst: z.boolean().optional(),
  maxConcurrency: rolloutConcurrencySchema.optional(),
  stopOnFailure: z.boolean().optional(),
});

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "command:create",
      optionalTokenPermissions: ["command:execute", "command:approve", "server:read", "user:manage"],
      rateLimit: GENERAL_READ_LIMIT,
      bodySchema: previewCommandBodySchema,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
    },
    async ({ session, body }) => {
      const preview = await previewCommandSubmission(
        {
          command: body.command,
          serverIds: body.serverIds,
          approvalRequired: body.approvalRequired,
          canaryFirst: body.canaryFirst,
          maxConcurrency: body.maxConcurrency,
          stopOnFailure: body.stopOnFailure,
          viaToken: Boolean(verifiedBearerTokenId(session)),
        },
        session,
      );
      return jsonResponse({ preview });
    },
  );
}
