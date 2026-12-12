import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { permanentlyDeleteEntry, restoreRecycledEntry } from "@/lib/files/recycle-operations";
import { entryIdFrom, fileForm, fileResponse, type EntryContext } from "../../entry-mutation";

const version = z.object({ deleteBatchId: z.string().max(128).optional(), deletedAt: z.string().max(128).optional() });

export async function POST(request: Request, context: EntryContext) {
  return withApiRoute(request, {
    permission: "storage:delete",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: version,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session, body }) => {
    const form = fileForm({ fileEntryId: await entryIdFrom(context), ...body });
    return fileResponse(await restoreRecycledEntry(session, form, await serverT()));
  });
}

export async function DELETE(request: Request, context: EntryContext) {
  return withApiRoute(request, {
    permission: "storage:delete",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: version,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session, body }) => {
    const form = fileForm({ fileEntryId: await entryIdFrom(context), ...body });
    return fileResponse(await permanentlyDeleteEntry(session, form, await serverT()));
  });
}
