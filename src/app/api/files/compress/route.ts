import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest } from "next/server";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { compressFilesBodySchema } from "@/lib/files/schema";
import { compressFiles } from "@/lib/files/archive-compress";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:read"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.compression.failed.0dc061b7"),
      bodySchema: compressFilesBodySchema,
    },
    async ({ session, body }) => {
      const result = await compressFiles(session, body, request.signal);
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
