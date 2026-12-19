import {
  copyStorageFile,
  copyVersion,
  createAgentFileClient,
  deleteBackingObject,
  getStorageDriverCapabilities,
  moveBackingObject,
  rollbackPublishedCopy,
  statBackingObject,
  type StorageFileNode,
} from "@/lib/storage";
import { randomBytes, randomUUID } from "node:crypto";
import { apiCopy } from "@/lib/i18n/api-copy";
import path from "node:path";

/** A copy owns its staging file and its rollback copy until the index commits. */
export function copyWorkspace(node: StorageFileNode, target: string, signal: AbortSignal) {
  if (getStorageDriverCapabilities(node.driver).publication === "agent-publish") {
    const client = createAgentFileClient(node.id);
    const id = randomBytes(32).toString("hex");
    const assertHeld = () => signal.throwIfAborted();
    const step = (action: "stage" | "backup" | "promote", source?: string) =>
      client.copyStep(target, id, action, source, undefined, assertHeld);
    // Recovery uses this copy's private id even after its lease is lost.
    const recover = (action: string, version?: string) => client.copyStep(target, id, action, undefined, version);
    let publishedVersion: string | undefined;
    return {
      reference: id,
      stage: async (source: string) => ({ size: (await step("stage", source)).offset }),
      backup: () => step("backup"), promote: async () => { publishedVersion = (await step("promote")).version; },
      rollback: () => recover("rollback", publishedVersion), restore: () => recover("restore"),
      hasBackup: async () => (await recover("has-backup")).offset === 1,
      dropStage: () => recover("drop-stage"), dropBackup: () => recover("drop-backup"),
    };
  }
  let publishedVersion: string | null = null;
  const dir = path.posix.dirname(target);
  const stage = path.posix.join(dir, `.vch-copy-${randomUUID()}`);
  const backup = path.posix.join(dir, `.vch-backup-${randomUUID()}`);
  const move = (from: string, to: string) => moveBackingObject({ storageNode: node, oldRelativePath: from, newRelativePath: to });
  const remove = (relativePath: string) => deleteBackingObject({ storageNode: node, relativePath, isDirectory: false, tolerateMissing: true });
  return {
    reference: backup,
    stage: (source: string) => copyStorageFile(node, source, stage, false, signal),
    backup: () => move(target, backup),
    verifyBackup: async () => {
      // The target may have changed while the provider processed MOVE.
      // Restore a collection before publication instead of deleting it as a file.
      const saved = await statBackingObject({ storageNode: node, relativePath: backup });
      if (!saved || saved.isDirectory) throw new Error(apiCopy("apiCopy.files.op.changed"));
    },
    promote: async () => {
      publishedVersion = await copyVersion(node, stage);
      signal.throwIfAborted();
      await move(stage, target);
    }, restore: () => move(backup, target),
    hasBackup: () => statBackingObject({ storageNode: node, relativePath: backup }),
    rollback: () => rollbackPublishedCopy(node, target, publishedVersion), dropStage: () => remove(stage), dropBackup: () => remove(backup),
  };
}
