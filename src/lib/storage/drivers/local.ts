import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { BusinessError, ConflictError, ValidationError } from "@/lib/errors";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { renameLocalExclusive } from "@/lib/ssh/rename-exclusive";
import { uploadStageName } from "@/lib/ssh/sftp-operations";
import { localPathVersion, withMovedLocalVersion } from "../local-identity";
import { matchTargetMode } from "../local-permissions";
import { openManagedLocalFile } from "../open-local-file";
import { expandStorageBasePath, resolveStoragePathWithinBase, tenantStorageBasePath } from "../path-utils";
import { publishLocalFile } from "../publish-local-file";
import { storageDriverCapabilities } from "./capabilities";
import type { StorageDriver, StorageNodeWithCredentials } from "./types";

export async function resolveManagedLocalEntryPath(input: { basePath: string; relativePath: string }) {
  const allowedRoot = path.resolve(expandStorageBasePath(input.basePath));
  const resolved = resolveStoragePathWithinBase(input.basePath, input.relativePath.replace(/^\/+/, ""));
  if (!resolved.ok) throw new ValidationError(t("backend.storage.pathExceedsRoot"));
  return { path, absolutePath: resolved.path, allowedRoot };
}

async function probeRoot(node: StorageNodeWithCredentials) {
  const root = expandStorageBasePath(node.basePath);
  try {
    return await stat(root);
  } catch (error) {
    // Only bootstrap the empty customer root generated at installation or
    // customer creation. A missing mount that held files must stay visible.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !node.id || !node.isDefault || !node.teamId ||
        node.lastHealthyAt || node.basePath !== tenantStorageBasePath(node.teamId)) throw error;
    if (await prisma.fileEntry.findFirst({ where: { storageNodeId: node.id }, select: { id: true } })) throw error;
    await mkdir(root, { recursive: true });
    return stat(root);
  }
}

export function createLocalDriver(node: StorageNodeWithCredentials): StorageDriver {
  const { basePath } = node;
  const entry = (relativePath: string) => resolveManagedLocalEntryPath({ basePath, relativePath });
  function filePath(relativePath: string) {
    const resolved = resolveStoragePathWithinBase(basePath, relativePath);
    if (!resolved.ok) throw new ValidationError(resolved.reason);
    return resolved.path;
  }

  return {
    capabilities: storageDriverCapabilities.LOCAL,
    healthTransport: null,
    async probe(translate) {
      const root = expandStorageBasePath(basePath);
      if (!(await probeRoot(node)).isDirectory()) throw new BusinessError(translate("backend.storage.localRootNotDir"));
      await access(root, constants.R_OK | constants.W_OK);
    },
    async mkdir(relativePath, allowExisting) {
      const { absolutePath, allowedRoot } = await entry(relativePath);
      await mkdir(allowedRoot, { recursive: true });
      try {
        await mkdir(absolutePath, { recursive: false });
      } catch (error) {
        if (allowExisting && (error as NodeJS.ErrnoException).code === "EEXIST" &&
            (await lstat(absolutePath)).isDirectory()) return { created: false };
        throw error;
      }
      // Exact: NTFS file numbers do not fit a double, in which one folder in forty passed for the one made beside it.
      const identity = await lstat(absolutePath, { bigint: true });
      return {
        created: true,
        async removeIfEmpty() {
          const current = await lstat(absolutePath, { bigint: true });
          if (current.dev !== identity.dev || current.ino !== identity.ino) {
            throw new ConflictError(apiCopy("apiCopy.files.op.changed"));
          }
          await rmdir(absolutePath);
        },
      };
    },
    async stat(relativePath) {
      const { absolutePath } = await entry(relativePath);
      try {
        const info = await lstat(absolutePath);
        return { size: info.size, lastModifiedMs: info.mtimeMs, isDirectory: info.isDirectory() };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw error;
      }
    },
    async read(relativePath, maxBytes) {
      const handle = await openManagedLocalFile(basePath, relativePath);
      try {
        // Enforce the byte cap before buffering the whole file into memory.
        // BusinessError (422) matches the SFTP path so callers can map both to 413.
        if (maxBytes !== undefined) {
          const stats = await handle.stat();
          if (stats.size > maxBytes) throw new BusinessError(t("backend.storage.remoteReadTooLarge"));
          const chunks: Buffer[] = [];
          let bytes = 0;
          const stream = handle.createReadStream({ autoClose: false });
          try {
            for await (const chunk of stream) {
              bytes += chunk.length;
              if (bytes > maxBytes) throw new BusinessError(t("backend.storage.remoteReadTooLarge"));
              chunks.push(chunk as Buffer);
            }
          } finally {
            if (!stream.destroyed) stream.destroy();
          }
          return Buffer.concat(chunks, bytes);
        }
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    async stream(relativePath, range) {
      const handle = await openManagedLocalFile(basePath, relativePath);
      let handedOff = false;
      try {
        const stats = await handle.stat();
        const stream = handle.createReadStream(range);
        handedOff = true;
        return {
          stream,
          size: stats.size,
          close: () => {
            stream.destroy();
            void handle.close().catch(() => undefined);
          },
        };
      } finally {
        if (!handedOff) await handle.close();
      }
    },
    async write(relativePath, content, assertHeld) {
      assertHeld?.();
      const { absolutePath } = await entry(relativePath);
      const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      assertHeld?.();
      await writeFile(absolutePath, buffer);
      return { byteSize: buffer.byteLength };
    },
    async writeBuffer(relativePath, content, assertHeld) {
      assertHeld?.();
      const destination = filePath(relativePath);
      await mkdir(path.dirname(destination), { recursive: true });
      const temporaryPath = path.join(path.dirname(destination), `.vch-write-${randomUUID()}.tmp`);
      try {
        await writeFile(temporaryPath, content, { flag: "wx", mode: 0o600 });
        await matchTargetMode(temporaryPath, destination);
        assertHeld?.();
        await rename(temporaryPath, destination);
      } finally {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
      return destination;
    },
    async publish(relativePath, sourcePath, upload) {
      const guard = upload?.guard;
      guard?.assertHeld();
      const destination = filePath(relativePath);
      // A full-length destination name leaves no room for a staging suffix.
      const temporaryPath = path.join(path.dirname(destination), uploadStageName());
      try {
        await mkdir(path.dirname(destination), { recursive: true });
        // Prefer a move on the same filesystem to avoid writing the assembled upload twice.
        await rename(sourcePath, temporaryPath).catch(() => copyFile(sourcePath, temporaryPath));
        const expected = upload?.expectedVersion === undefined && upload?.onPublished
          ? await localPathVersion(basePath, relativePath) : upload?.expectedVersion;
        // An assembled upload starts at 0600. Apply the destination's permissions before publication.
        await matchTargetMode(temporaryPath, destination);
        if (upload?.onVersion) upload.onVersion(String((await stat(temporaryPath)).mtimeMs));
        await upload?.beforePublish?.();
        guard?.assertHeld();
        if (expected === null) {
          await publishLocalFile(temporaryPath, destination, relativePath);
          upload?.onPublished?.(true);
        } else if (expected !== undefined) {
          await withMovedLocalVersion(destination, expected, async backup => {
            guard?.assertHeld();
            await publishLocalFile(temporaryPath, destination, relativePath);
            await rm(backup);
          }, guard?.assertHeld);
          upload?.onPublished?.(false);
        } else await rename(temporaryPath, destination);
        return destination;
      } finally {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
      }
    },
    async copy(source, destination, overwrite) {
      const sourcePath = filePath(source);
      const destinationPath = filePath(destination);
      const temporaryPath = path.join(path.dirname(destinationPath), `.vch-copy-${randomUUID()}.tmp`);
      try {
        await mkdir(path.dirname(destinationPath), { recursive: true });
        await copyFile(sourcePath, temporaryPath);
        const { size } = await stat(temporaryPath);
        if (overwrite) await rename(temporaryPath, destinationPath);
        else {
          await publishLocalFile(temporaryPath, destinationPath, destination);
          await rm(temporaryPath, { force: true });
        }
        return { size };
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },
    async delete(relativePath, { isDirectory, emptyOnly }) {
      const { absolutePath } = await entry(relativePath);
      if (!isDirectory) await unlink(absolutePath);
      else if (emptyOnly) await rmdir(absolutePath);
      else await rm(absolutePath, { recursive: true, force: false });
    },
    async deleteFile(relativePath) {
      const target = filePath(relativePath);
      await rm(target, { force: true });
      return target;
    },
    async rename(source, destination, noReplace) {
      const oldPath = await entry(source);
      const newPath = await entry(destination);
      await mkdir(path.dirname(newPath.absolutePath), { recursive: true });
      if (noReplace) await renameLocalExclusive(oldPath.absolutePath, newPath.absolutePath);
      else await rename(oldPath.absolutePath, newPath.absolutePath);
    },
    move: (source, destination) => moveLocal(basePath, source, destination),
  };
}

async function moveLocal(basePath: string, sourcePath: string, destinationPath: string) {
  const source = await resolveManagedLocalEntryPath({ basePath, relativePath: sourcePath });
  const target = await resolveManagedLocalEntryPath({ basePath, relativePath: destinationPath });
  await mkdir(target.path.dirname(target.absolutePath), { recursive: true });
  const stat = await lstat(source.absolutePath, { bigint: true });
  if (stat.isDirectory()) {
    // POSIX rename can replace an empty directory. Reserve it exclusively first.
    // Windows already refuses to replace a directory.
    if (process.platform === "win32") return rename(source.absolutePath, target.absolutePath);
    await mkdir(target.absolutePath);
    const reserved = await lstat(target.absolutePath, { bigint: true });
    try {
      await rename(source.absolutePath, target.absolutePath);
    } catch (error) {
      await undoMoveTarget(target.absolutePath, reserved, true);
      throw error;
    }
    return;
  }
  if (!stat.isFile()) throw new ValidationError(t("backend.storage.pathExceedsRoot"));
  await publishLocalFile(source.absolutePath, target.absolutePath, destinationPath);
  try {
    await unlink(source.absolutePath);
  } catch (error) {
    const remaining = await lstat(source.absolutePath, { bigint: true }).catch(() => null);
    if (remaining?.ino === stat.ino && remaining.dev === stat.dev) await undoMoveTarget(target.absolutePath, stat, false);
    else createLogger("storage:move").error("Could not confirm source after link publication", { source: source.absolutePath, target: target.absolutePath });
    throw error;
  }
}

async function undoMoveTarget(target: string, owned: { ino: bigint; dev: bigint }, directory: boolean) {
  try {
    const current = await lstat(target, { bigint: true });
    if (current.ino !== owned.ino || current.dev !== owned.dev) throw new Error("Target identity changed");
    if (directory) await rmdir(target);
    else await unlink(target);
  } catch (error) {
    createLogger("storage:move").error("Partial LOCAL move requires reconciliation", { target, error });
  }
}
