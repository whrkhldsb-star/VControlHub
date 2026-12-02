import { FileOperationUncertainError } from "@/lib/files/operation-schema";
import { UploadOutcomeUnknownError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { readBackingObject, statBackingObject, type StorageNodeWithCredentials } from "./fs-backend";

/** The caller holds the overwrite lock. Only undo the index if the failed publish is known absent. */
export async function reconcileBufferWrite(input: {
  storageNode: StorageNodeWithCredentials; relativePath: string; content: Buffer; wasAbsent: boolean;
  error: unknown; rollback: () => Promise<{ count: number }>;
}) {
  const target = { storageNode: input.storageNode, relativePath: input.relativePath };
  const uncertain = (cause: unknown) => new FileOperationUncertainError(
    `${t("audit.chain.target.outcomeUnknown")}: /${input.relativePath}`, { cause },
  );
  let absent = false;
  try {
    const current = await statBackingObject(target);
    absent = current === null;
    if (current && !current.isDirectory && current.size === input.content.length) {
      if ((await readBackingObject({ ...target, maxBytes: input.content.length })).equals(input.content)) return;
    }
  } catch (probeError) { throw uncertain(new AggregateError([input.error, probeError])); }
  if (!absent || !input.wasAbsent || input.error instanceof UploadOutcomeUnknownError) throw uncertain(input.error);
  try {
    if ((await input.rollback()).count !== 1) throw new Error(t("backend.storage.editableFileUpdatedByOther"));
  } catch (rollbackError) { throw uncertain(new AggregateError([input.error, rollbackError])); }
  throw input.error;
}
