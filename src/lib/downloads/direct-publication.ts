import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { execRemoteCommand, type buildSshParamsFromServer } from "@/lib/ssh/client";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { lockDirectResultBinding } from "./direct-identity";
import { indexDownloadedFileEntry, relativePathFromDownloadTarget } from "./helpers";
import { lockDownloadPublication } from "./publication-lock";
import { buildDirectDownloadStopCommand, legacyDownloadProbe, publishDirectDownloadCommand, toRemoteChildPath } from "./remote-command";
import { shellQuote } from "@/lib/shell-quote";

/** READY is only a transfer receipt. Reconciliation and refresh take the same deletion-compatible
 * lock, recheck the recycle bin and keep the task and endpoint bound through rename and indexing. */
export async function completeDirectDownload(
  task: { id: string; targetPath: string; transferManifest?: unknown; server: Parameters<typeof lockDirectResultBinding>[1] },
  probe: { state: "READY" | "COMPLETED"; resolvedFileName: string; size: string; legacy?: boolean },
  ssh: Awaited<ReturnType<typeof buildSshParamsFromServer>>,
  progress = t("backend.downloads.progress.completed"),
): Promise<"completed" | "skipped" | "failed"> {
  const node = task.server.storageNode;
  const { resolvedFileName: fileName, size } = probe;
  const relative = node && relativePathFromDownloadTarget(node.basePath, task.targetPath, fileName);
  if (!node || !relative) return "skipped";
  const release = await lockDownloadPublication(node.id, relative);
  try {
    try { await assertNotRecycled(node.id, relative, "write"); }
    catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      // Terminal refusal: a later restore must not allow a retry to overwrite the saved file.
      const failed = await prisma.downloadTask.updateMany({ where: { id: task.id, status: "RUNNING" }, data: { status: "FAILED", errorMessage: error.message } });
      if (!failed.count) return "skipped";
      if (probe.state === "READY") await execRemoteCommand({ ...ssh, timeout: 20000,
        command: buildDirectDownloadStopCommand(task.id, task.targetPath, { cancel: true, fileName }),
      }).catch(e => logError("[DirectDownload] Could not clean staging file:", e));
      return "failed";
    }
    return await prisma.$transaction(async tx => {
      if (!await lockDirectResultBinding(tx, task.server, task.transferManifest)) return "skipped";
      const won = await tx.downloadTask.updateMany({ where: { id: task.id, status: "RUNNING" }, data: {
        status: "COMPLETED", fileName, fileSize: size, totalBytes: size, completedBytes: size, progress,
      } });
      if (!won.count) return "skipped";
      release.assertHeld();
      // Also verify an already-published receipt again under the lock: the first probe
      // may precede a rename, cancellation, or another writer of this destination.
      // compat(remove by 2027-03-31): a launch receipt left in /tmp by a launcher from before the private launch directory.
      const command = probe.legacy ? legacyDownloadProbe(task.id, shellQuote(toRemoteChildPath(task.targetPath, fileName))) : publishDirectDownloadCommand(task.id, task.targetPath, fileName);
      const result = await execRemoteCommand({ ...ssh, command, timeout: 10000, signal: release.signal });
      if (result.exitCode !== 0 || result.stdout.trim() !== (probe.legacy ? `LEGACY_COMPLETED\n${size}` : "PUBLISHED")) throw new Error(t("audit.chain.target.outcomeUnknown"));
      release.assertHeld();
      await indexDownloadedFileEntry({ storageNode: node, targetPath: task.targetPath, fileName, size: BigInt(size), preserveRecycled: true }, tx);
      return "completed";
    }, { timeout: 30_000 });
  } finally { await release(); }
}
