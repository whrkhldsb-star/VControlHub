import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { executeDeleteFile } from "@/lib/files/delete-operation";
import { executeMoveFile } from "@/lib/files/move-operation";
import { moveFileWithPolicy } from "@/lib/files/move-with-policy";
import { FileOperationUncertainError } from "@/lib/storage/operation-result";
import { renameFileEntry } from "@/lib/files/rename-operation";
import { entryIdFrom, fileForm, fileResponse, type EntryContext } from "../entry-mutation";

const changes = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("rename"), newName: z.string() }),
  z.object({
    operation: z.literal("move"),
    targetDir: z.string().trim(),
    conflictPolicy: z.enum(["rename", "skip", "overwrite"]).optional(),
  }),
]);

export async function PATCH(request: Request, context: EntryContext) {
  return withApiRoute(request, {
    permission: "storage:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    bodySchema: changes,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session, body }) => {
    const fileEntryId = await entryIdFrom(context);
    if (body.operation === "rename") {
      const form = fileForm({ fileEntryId, newName: body.newName });
      return fileResponse(await renameFileEntry(session, form, await serverT()));
    }

    const { targetDir, conflictPolicy } = body;
    try {
      const result = conflictPolicy
        ? await moveFileWithPolicy({ session, fileEntryId, targetDir, policy: conflictPolicy })
        : await executeMoveFile(session, fileForm({ fileEntryId, targetDir }));
      return fileResponse(result);
    } catch (error) {
      if (error instanceof FileOperationUncertainError) return fileResponse({ error: error.message, needsReconcile: true });
      throw error;
    }
  });
}

export async function DELETE(request: Request, context: EntryContext) {
  return withApiRoute(request, {
    permission: "storage:delete",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.files.op.failed"),
  }, async ({ session }) => {
    const fileEntryId = await entryIdFrom(context);
    return fileResponse(await executeDeleteFile(session, fileForm({ fileEntryId })));
  });
}
