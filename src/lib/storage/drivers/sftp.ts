import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SFTPWrapper, Stats } from "ssh2";

import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import {
  connectSsh, createRemoteDirectory, deleteRemoteFile, listRemoteDirectory,
  readRemoteFile, renameRemoteFile, statRemoteEntry, writeRemoteFile,
} from "@/lib/ssh/client";
import { sftpRequest, uploadStageName } from "@/lib/ssh/sftp-operations";
import { resolveStorageRemotePath } from "../remote-containment";
import { normalizeRemotePath, normalizeRemoteRelativePath, normalizeRemoteTargetPath } from "../remote-path";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { sftpAgentCapabilities, storageDriverCapabilities } from "./capabilities";
import { publishByCommandAgent, publishBySftp } from "./sftp-publication";
import type { StorageDriver, StorageNodeWithCredentials } from "./types";

/** Derive the canonical root from the exact canonical path returned by containment. */
export function managedSftpWriteRoot(remotePath: string, relativePath: string, windows = false) {
  let root = windows ? remotePath.replace(/\\/g, "/") : remotePath;
  for (const part of path.posix.normalize(relativePath).split("/")) if (part) root = path.posix.dirname(root);
  if (windows && /^[a-z]:$/i.test(root)) root += "/";
  return { path: root, windows };
}

async function ensureSftpDirectory(sftp: SFTPWrapper, directory: string) {
  const parts = normalizeRemoteRelativePath(directory).split("/").filter(Boolean);
  let current = directory.startsWith("/") ? "/" : "";
  for (const part of parts) {
    current = path.posix.join(current, part);
    try {
      await sftpRequest<Stats>(done => sftp.stat(current, done));
    } catch {
      try {
        await sftpRequest<void>(done => sftp.mkdir(current, done));
      } catch (error) {
        // A concurrent creator may have won the race.
        const existing = await sftpRequest<Stats>(done => sftp.stat(current, done)).catch(() => null);
        if (!existing?.isDirectory()) throw error;
      }
    }
  }
}

export function createSftpDriver(node: StorageNodeWithCredentials): StorageDriver {
  const credentials = resolveStorageSshCredentials(node);
  const agentOnly = Boolean(credentials.agentServerId && !credentials.privateKey && !credentials.password);
  const capabilities = agentOnly ? sftpAgentCapabilities : storageDriverCapabilities.SFTP;
  const resolve = async (relativePath: string) =>
    (await resolveStorageRemotePath(node, relativePath, { credentials })).remotePath;
  const connect = () => connectSsh({ ...credentials, enforceHostKeyPin: true, readyTimeout: 15000, timeout: 10000 });

  async function ensureParent(remotePath: string) {
    const parent = path.posix.dirname(remotePath);
    if (parent !== "." && parent !== "/") {
      await createRemoteDirectory({ ...credentials, remotePath: parent, recursive: true });
    }
  }

  async function stat(relativePath: string) {
    const remotePath = await resolve(relativePath);
    try {
      const entry = await statRemoteEntry({ ...credentials, remotePath });
      return { size: entry.size ?? 0, lastModifiedMs: entry.modifyTime ?? 0, isDirectory: entry.type === "directory" };
    } catch (error) {
      // A permission or transport error may contain "not found" in the filename.
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 2 || code === "ENOENT") return null;
      throw error;
    }
  }

  async function write(relativePath: string, content: string | Buffer, assertHeld?: () => void) {
    assertHeld?.();
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const remotePath = await resolve(relativePath);
    await ensureParent(remotePath);
    if (await resolve(relativePath) !== remotePath) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    assertHeld?.();
    await writeRemoteFile({
      ...credentials, remotePath, content: buffer,
      root: managedSftpWriteRoot(remotePath, relativePath, credentials.windowsOpenSsh),
    });
    return { byteSize: buffer.byteLength };
  }

  async function rename(source: string, destination: string, noReplace = false) {
    const oldPath = await resolve(source);
    const newPath = await resolve(destination);
    await ensureParent(newPath);
    // SFTP v3 RENAME is exclusive. The command Agent needs an explicit no-replace operation.
    await renameRemoteFile({ ...credentials, oldPath, newPath, ...(agentOnly && noReplace ? { noReplace: true } : {}) });
  }

  return {
    capabilities,
    healthTransport: agentOnly ? "Agent" : "SFTP",
    async probe() {
      await listRemoteDirectory({ ...credentials, remotePath: normalizeRemotePath(node.basePath, "") });
    },
    async mkdir(relativePath, allowExisting) {
      const remotePath = await resolve(relativePath);
      try {
        await createRemoteDirectory({ ...credentials, remotePath, recursive: false });
      } catch (error) {
        // createRemoteDirectory confirms the existing entry is a directory.
        if (allowExisting && (error as NodeJS.ErrnoException).code === "EEXIST") return { created: false };
        throw error;
      }
      return { created: true };
    },
    stat,
    async read(relativePath, maxBytes) {
      const remotePath = await resolve(relativePath);
      return readRemoteFile({ ...credentials, remotePath, ...(maxBytes === undefined ? {} : { maxBytes }) });
    },
    async stream(relativePath, range) {
      const remotePath = await resolve(relativePath);
      if (agentOnly) {
        const buffer = await readRemoteFile({ ...credentials, remotePath });
        const selected = range ? buffer.subarray(range.start, range.end + 1) : buffer;
        const stream = Readable.from(selected);
        return { stream, size: buffer.length, close: () => stream.destroy() };
      }
      const client = await connect();
      try {
        const sftp = await sftpRequest<SFTPWrapper>(done => client.sftp(done));
        const stats = await sftpRequest<Stats>(done => sftp.stat(remotePath, done));
        return {
          stream: sftp.createReadStream(remotePath, range),
          size: stats.size,
          lastModifiedMs: typeof stats.mtime === "number" ? stats.mtime * 1000 : undefined,
          close: () => client.end(),
        };
      } catch (error) {
        client.end();
        throw error;
      }
    },
    write,
    async writeBuffer(relativePath, content, assertHeld) {
      await write(relativePath, content, assertHeld);
      return normalizeRemoteTargetPath(node.basePath, relativePath);
    },
    async publish(relativePath, sourcePath, upload) {
      upload?.guard?.assertHeld();
      const destination = await resolve(relativePath);
      const temporaryPath = await resolve(path.posix.join(path.posix.dirname(relativePath), uploadStageName()));
      const target = { destination, temporaryPath, sourcePath, upload };
      if (agentOnly) {
        const root = managedSftpWriteRoot(destination, relativePath);
        await publishByCommandAgent(target, credentials, root, () => stat(relativePath));
      } else {
        const client = await connect();
        try {
          const sftp = await sftpRequest<SFTPWrapper>(done => client.sftp(done));
          await ensureSftpDirectory(sftp, path.posix.dirname(destination));
          await publishBySftp(target, sftp, () => resolve(relativePath));
        } finally {
          client.end();
        }
      }
      return destination;
    },
    async copy(source, destination, overwrite) {
      const sourceRemote = await resolve(source);
      const destRemote = await resolve(destination);
      const temporaryPath = path.posix.join(path.posix.dirname(destRemote), `.vch-copy-${randomUUID()}.tmp`);
      if (agentOnly) {
        const content = await readRemoteFile({ ...credentials, remotePath: sourceRemote });
        await createRemoteDirectory({ ...credentials, remotePath: path.posix.dirname(destRemote), recursive: true });
        try {
          await writeRemoteFile({ ...credentials, remotePath: temporaryPath, content, root: managedSftpWriteRoot(destRemote, destination) });
          await renameRemoteFile({ ...credentials, oldPath: temporaryPath, newPath: destRemote, noReplace: !overwrite });
        } catch (error) {
          await deleteRemoteFile({ ...credentials, remotePath: temporaryPath }).catch(() => undefined);
          throw error;
        }
        return { size: content.length };
      }
      const client = await connect();
      try {
        const sftp = await sftpRequest<SFTPWrapper>(done => client.sftp(done));
        await ensureSftpDirectory(sftp, path.posix.dirname(destRemote));
        try {
          await pipeline(sftp.createReadStream(sourceRemote), sftp.createWriteStream(temporaryPath));
          const { size } = await sftpRequest<Stats>(done => sftp.stat(temporaryPath, done));
          await sftpRequest<void>(done => sftp.rename(temporaryPath, destRemote, done));
          return { size };
        } catch (error) {
          await sftpRequest<void>(done => sftp.unlink(temporaryPath, done)).catch(() => undefined);
          throw error;
        }
      } finally {
        client.end();
      }
    },
    async delete(relativePath, { isDirectory, emptyOnly }) {
      const remotePath = await resolve(relativePath);
      await deleteRemoteFile({ ...credentials, remotePath, isDirectory, ...(emptyOnly ? { emptyOnly } : {}) });
    },
    async deleteFile(relativePath) {
      const remotePath = await resolve(relativePath);
      await deleteRemoteFile({ ...credentials, remotePath });
      return remotePath;
    },
    rename,
    move: (source, destination) => rename(source, destination, true),
  };
}
