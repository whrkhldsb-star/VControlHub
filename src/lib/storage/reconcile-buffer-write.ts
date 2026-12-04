import { createHash } from "node:crypto";
import { FileOperationUncertainError } from "@/lib/files/operation-schema";
import { UploadOutcomeUnknownError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { readBackingObject, statBackingObject, type StorageNodeWithCredentials } from "./fs-backend";

type Original = { size: number; lastModifiedMs: number; checksum?: string | null };

/** The caller holds the overwrite lock. Undo only its own index update when the old state is proven. */
export async function reconcileBufferWrite(input: {
  storageNode: StorageNodeWithCredentials; relativePath: string; content: Buffer; wasAbsent: boolean;
  original?: Original | null;
  error: unknown; rollback: () => Promise<{ count: number }>;
}) {
  const target = { storageNode: input.storageNode, relativePath: input.relativePath };
  const uncertain = (cause: unknown) => new FileOperationUncertainError(
    `${t("audit.chain.target.outcomeUnknown")}: /${input.relativePath}`, { cause },
  );
  let unchanged = false;
  try {
    const current = await statBackingObject(target);
    unchanged = current === null && input.wasAbsent;
    let bytes: Buffer | undefined;
    if (current && !current.isDirectory && current.size === input.content.length) {
      bytes = await readBackingObject({ ...target, maxBytes: input.content.length });
      if (bytes.equals(input.content)) return;
    }
    const old = input.original;
    if (current && !current.isDirectory && old && current.size === old.size && current.lastModifiedMs === old.lastModifiedMs) {
      if (old.checksum) {
        bytes ??= await readBackingObject({ ...target, maxBytes: old.size });
        unchanged = createHash("sha256").update(bytes).digest("hex") === old.checksum;
      } else {
        // A distinct size rules out our proposed write; a coarse SFTP timestamp alone does not.
        unchanged = old.size !== input.content.length && old.lastModifiedMs > 0;
      }
    }
  } catch (probeError) { throw uncertain(new AggregateError([input.error, probeError])); }
  if (!unchanged || input.error instanceof UploadOutcomeUnknownError) throw uncertain(input.error);
  try {
    if ((await input.rollback()).count !== 1) throw new Error(t("backend.storage.editableFileUpdatedByOther"));
  } catch (rollbackError) { throw uncertain(new AggregateError([input.error, rollbackError])); }
  throw input.error;
}
