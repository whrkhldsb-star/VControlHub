import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { sftpListQuerySchema } from "@/lib/storage/schema";
import { listSftpDirectory } from "@/lib/storage/sftp-list";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:read", errorMessage: apiCopy("apiCopy.failed.to.list.remote.directory.4ccd5b6f") },
    async ({ session }) => {
      const query = parseSearchParams(request, sftpListQuerySchema);
      const result = await listSftpDirectory(session, query);
      return jsonResponse(result.body, { status: result.status });
    },
  );
}
