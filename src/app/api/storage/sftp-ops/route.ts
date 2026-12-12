import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { withApiRoute } from "@/lib/auth/api-guard";
import { sftpOpsBodySchema } from "@/lib/storage/schema";
import { runSftpOperation } from "@/lib/storage/sftp-operations";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permissions: ["storage:read", "storage:write", "storage:delete"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.remote.file.operation.failed.711098ba"),
      bodySchema: sftpOpsBodySchema,
    },
    async ({ session, body }) => {
      const result = await runSftpOperation(body, session);
      return NextResponse.json(result.body, { status: result.status });
    },
  );
}
