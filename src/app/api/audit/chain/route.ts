import { jsonResponse } from "@/lib/http/json-response";
import { z } from "zod";
import { getAuditEvidenceChain } from "@/lib/composition/audit-chain";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";

export const dynamic = "force-dynamic";

const auditChainQuerySchema = z.object({
  commandRequestId: z.string().trim().min(1).max(64),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "audit:read",
      optionalTokenPermissions: [
        "ai:chat",
        "server:read",
        "command:read",
        "command:approve",
        "deploy:read",
        "ticket:read",
        "team:manage",
      ],
      rateLimit: GENERAL_READ_LIMIT,
      querySchema: auditChainQuerySchema,
      errorStatus: 404,
      errorMessage: apiCopy("apiCopy.not.found.e3ebaa16"),
    },
    async ({ session, query }) => {
      const chain = await getAuditEvidenceChain(query.commandRequestId, session);
      return jsonResponse({ chain });
    },
  );
}
