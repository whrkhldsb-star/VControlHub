import { apiCopy } from "@/lib/i18n/api-copy";

import { withApiRoute } from "@/lib/auth/api-guard";
import { listShareAccessLogs } from "@/lib/share-link/service";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    { permission: "share:read", errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7") },
    async ({ session }) => {
      const { id } = await params;
      const logs = await listShareAccessLogs(id, session);
      return jsonResponse({ logs });
    },
  );
}
