import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { discardSftpStage, sftpPipeline } from "@/lib/ssh/sftp-transfer";
import { utils, type SFTPWrapper, type Stats } from "ssh2";

import { BusinessError, ConflictError, UploadOutcomeUnknownError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { AGENT_FILE_MAX_BYTES, createRemoteDirectory, deleteRemoteFile, renameRemoteFile, writeRemoteFile } from "@/lib/ssh/client";
import { timedSftpRequest as sftpRequest } from "@/lib/ssh/sftp-operations";
import { isRecord } from "@/lib/type-guards";
import type { ResolvedStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import type { StoragePublication, StorageStat } from "./types";

type PublicationTarget = {
  destination: string;
  temporaryPath: string;
  sourcePath: string;
  upload?: StoragePublication;
};

function sftpVersion(attrs: { size: number; mtime: number }) {
  return [attrs.size, attrs.mtime * 1000].join(":");
}

function statDestination(sftp: SFTPWrapper, destination: string) {
  return sftpRequest<Stats>(done => sftp.lstat(destination, done)).catch(error => {
    if (error?.code === utils.sftp.STATUS_CODE.NO_SUCH_FILE) return null;
    throw error;
  });
}

/** SFTP v3 RENAME refuses an occupied name. Only POSIX rename can replace it atomically. */
async function sftpAtomicRename(
  sftp: SFTPWrapper, from: string, to: string, expected: string | null, upload?: StoragePublication,
): Promise<void> {
  const renameExclusive = (source: string, target: string) =>
    sftpRequest<void>(done => sftp.rename(source, target, done));
  const target = await statDestination(sftp, to);
  if (expected !== (target ? sftpVersion(target) : null)) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  if (!target) {
    await upload?.beforePublish?.();
    upload?.guard?.assertHeld();
    return renameExclusive(from, to);
  }
  if (!target.isFile()) throw new ConflictError(t("backend.storage.targetIsDirectory"));
  const staged = await sftpRequest<Stats>(done => sftp.lstat(from, done));
  if (target.uid !== staged.uid || target.gid !== staged.gid) {
    await sftpRequest<void>(done => sftp.chown(from, target.uid, target.gid, done));
  }
  if ((target.mode & 0o777) !== (staged.mode & 0o777) || staged.uid !== target.uid || staged.gid !== target.gid) {
    await sftpRequest<void>(done => sftp.chmod(from, target.mode & 0o777, done));
  }
  const applied = await sftpRequest<Stats>(done => sftp.lstat(from, done));
  if (applied.uid !== target.uid || applied.gid !== target.gid || (applied.mode & 0o777) !== (target.mode & 0o777)) {
    throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  }
  await upload?.beforePublish?.();
  upload?.guard?.assertHeld();
  // ssh2 throws an uncoded error before sending if the server omitted this
  // extension. Check the negotiated version using the same table as ssh2.
  const { _extensions } = sftp as SFTPWrapper & { _extensions?: Record<string, string> };
  if (_extensions?.["posix-rename@openssh.com"] === "1") {
    try {
      await sftpRequest<void>(done => sftp.ext_openssh_rename(from, to, done));
      return;
    } catch (error) {
      if (!isRecord(error) || error.code !== utils.sftp.STATUS_CODE.OP_UNSUPPORTED) throw error;
    }
  }

  const backup = path.posix.join(path.posix.dirname(to), `.vch-backup-${randomUUID()}`);
  upload?.guard?.assertHeld();
  await renameExclusive(to, backup);
  try {
    upload?.guard?.assertHeld();
    await renameExclusive(from, to);
  } catch (error) {
    // A competing/ambiguously published file keeps its name. Retain the backup if restoration fails.
    await renameExclusive(backup, to).catch(rollbackError => {
      createLogger("storage:sftp").error("SFTP publish rollback failed", { to, backup, error, rollbackError });
      throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
    });
    throw error;
  }
  await sftpRequest<void>(done => sftp.unlink(backup, done))
    .catch(error => createLogger("storage:sftp").warn("SFTP publish backup cleanup failed", { backup, error }));
}

export async function publishBySftp(
  { destination, temporaryPath, sourcePath, upload }: PublicationTarget,
  sftp: SFTPWrapper,
  resolveDestination: () => Promise<string>,
) {
  try {
    const previous = await statDestination(sftp, destination);
    await sftpPipeline(
      createReadStream(sourcePath, { highWaterMark: 64 * 1024 }),
      sftp.createWriteStream(temporaryPath, { flags: "wx", mode: previous ? 0o600 : 0o666 }),
      upload?.guard?.signal,
    );
    if (upload?.onVersion) {
      const attrs = await sftpRequest<Stats>(done => sftp.stat(temporaryPath, done));
      upload.onVersion(attrs.mtime ? String(attrs.mtime * 1000) : null);
    }
    if (await resolveDestination() !== destination) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    const initial = previous ? sftpVersion(previous) : null;
    const expected = upload?.expectedVersion === undefined ? initial : upload.expectedVersion;
    await sftpAtomicRename(sftp, temporaryPath, destination, expected, upload);
    upload?.onPublished?.(!previous);
  } catch (error) {
    await discardSftpStage(sftp, temporaryPath, error, upload?.guard?.signal);
    throw error;
  }
}

export async function publishByCommandAgent(
  { destination, temporaryPath, sourcePath, upload }: PublicationTarget,
  credentials: ResolvedStorageSshCredentials,
  root: { path: string; windows: boolean },
  probeDestination: () => Promise<StorageStat | null>,
) {
  const guard = upload?.guard;
  // This protocol embeds base64 in a bounded command payload.
  if ((await stat(sourcePath)).size > AGENT_FILE_MAX_BYTES) throw new BusinessError(t("backend.server.agentWriteLimit"));
  const content = await readFile(sourcePath, { signal: guard?.signal });
  guard?.assertHeld();
  await createRemoteDirectory({ ...credentials, remotePath: path.posix.dirname(destination), recursive: true });
  const previous = await probeDestination();
  const version = previous ? [previous.size, previous.lastModifiedMs].join(":") : null;
  if (previous?.isDirectory || (upload?.expectedVersion !== undefined && upload.expectedVersion !== version)) {
    throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
  }
  if (previous) {
    // The Linux Agent's atomic writer preserves the destination's mode, uid and gid on its private stage.
    await upload?.beforePublish?.();
    guard?.assertHeld();
    await writeRemoteFile({ ...credentials, remotePath: destination, content, root });
  } else {
    guard?.assertHeld();
    try {
      await writeRemoteFile({ ...credentials, remotePath: temporaryPath, content, root });
      await upload?.beforePublish?.();
      guard?.assertHeld();
      await renameRemoteFile({ ...credentials, oldPath: temporaryPath, newPath: destination, noReplace: true });
    } finally {
      await deleteRemoteFile({ ...credentials, remotePath: temporaryPath }).catch(() => undefined);
    }
  }
  upload?.onPublished?.(!previous);
}
