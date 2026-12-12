import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { createStorageFolder } from "@/lib/files/create-folder";
import { fileForm, fileResponse } from "../entry-mutation";

const folder = z.object({
  storageNodeId: z.string().max(128),
  currentPath: z.string().default(""),
  folderName: z.string(),
});

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "storage:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: folder,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session, body }) => {
    return fileResponse(await createStorageFolder(session, fileForm(body), await serverT()));
  });
}
