import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * POST /api/servers/[id]/sftp/rename — rename a file/directory on remote server
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { renameSchema } from "@/lib/ssh/sftp-schema";

import { writeSftpPaths } from "../write-paths";

export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "server:ssh",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.sftp.rename.failed.50877aa6"),
      bodySchema: renameSchema,
    },
    async ({ body, session }) => writeSftpPaths((await params).id, session, body, request.signal),
  );
}
