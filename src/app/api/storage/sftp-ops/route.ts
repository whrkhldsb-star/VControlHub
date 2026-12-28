import { apiCopy } from "@/lib/i18n/api-copy";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { withApiRoute } from "@/lib/auth/api-guard";
import { runSftpOperation, sftpOpsBodySchema } from "@/lib/storage";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permissions: ["storage:read", "storage:write", "storage:delete"],
      // A rename also needs to read the source. A read grant alone cannot authorize a POST.
      optionalTokenPermissions: ["storage:read"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.remote.file.operation.failed.711098ba"),
      bodySchema: sftpOpsBodySchema,
    },
    async ({ session, body }) => {
      const result = await runSftpOperation(body, session);
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
