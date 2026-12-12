import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { emptyRecycleBin } from "@/lib/files/recycle-operations";
import { fileForm, fileResponse } from "../entry-mutation";

const round = z.object({ storageNodeId: z.string().max(128).optional(), cursor: z.string().max(128).optional() });

export async function DELETE(request: Request) {
  return withApiRoute(request, {
    permission: "storage:delete",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: round,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session, body }) => {
    return fileResponse(await emptyRecycleBin(session, fileForm(body), await serverT()));
  });
}
