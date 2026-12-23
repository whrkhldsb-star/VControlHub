import { withApiRoute } from "@/lib/auth/api-guard";
import { listTransferDestinations } from "@/lib/files/transfer-destinations";
import { jsonResponse } from "@/lib/http/json-response";
import { apiCopy } from "@/lib/i18n/api-copy";

export const dynamic = "force-dynamic";

/** The free quota of each storage node a copy or move could go to, for the picker. */
export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "storage:write", errorMessage: apiCopy("apiCopy.files.op.failed") },
    async ({ session }) => jsonResponse(await listTransferDestinations(session), { headers: { "Cache-Control": "private, no-store" } }),
  );
}
