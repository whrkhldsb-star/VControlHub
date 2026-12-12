import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { uploadStageName } from "@/lib/ssh/sftp-operations";
import { createWebDavClient } from "../webdav-client";
import { storageDriverCapabilities } from "./capabilities";
import { ensureRemoteParent, remoteOperations } from "./remote";
import type { StorageDriver, StorageNodeWithCredentials } from "./types";

export function createWebDavDriver(node: StorageNodeWithCredentials): StorageDriver {
  const client = createWebDavClient(node);
  async function rename(source: string, destination: string) {
    await client.rename(source, destination);
  }

  return {
    capabilities: storageDriverCapabilities.WEBDAV,
    healthTransport: null,
    ...remoteOperations(client),
    async publish(relativePath, sourcePath, upload) {
      const guard = upload?.guard;
      guard?.assertHeld();
      const temporaryPath = path.posix.join(path.posix.dirname(relativePath), uploadStageName());
      await ensureRemoteParent(client, relativePath, guard?.assertHeld);
      let source: ReturnType<typeof createReadStream> | undefined;
      try {
        const { size } = await stat(sourcePath);
        source = createReadStream(sourcePath, { highWaterMark: 64 * 1024, signal: guard?.signal });
        await client.writeStream(temporaryPath, Readable.toWeb(source) as ReadableStream<Uint8Array>, size);
        if (upload?.onVersion) {
          const staged = await client.stat(temporaryPath);
          upload.onVersion(staged?.etag ?? (staged?.lastModifiedMs ? String(staged.lastModifiedMs) : null));
        }
        const destination = await client.stat(relativePath, true);
        if (destination?.isDirectory) throw new ConflictError(t("backend.storage.targetIsDirectory"));
        const expected = upload?.expectedVersion;
        await upload?.beforePublish?.();
        guard?.assertHeld();
        const status = expected === undefined
          ? await client.rename(temporaryPath, relativePath, Boolean(destination))
          : await client.rename(temporaryPath, relativePath, expected !== null, expected ?? undefined);
        upload?.onPublished?.(status === 201 || (status !== 204 && !destination));
        return relativePath;
      } catch (error) {
        await client.delete(temporaryPath).catch(() => undefined);
        throw error;
      } finally {
        source?.destroy();
      }
    },
    async delete(relativePath, options) {
      // A WebDAV DELETE recursively removes a collection.
      if (options.emptyOnly) throw new ConflictError(t("backend.storage.recycledDirectoryConflict"));
      await client.delete(relativePath);
    },
    rename,
    move: rename,
    async renameIfVersion(source, destination, version) {
      await client.rename(source, destination, false, undefined, version);
    },
  };
}
