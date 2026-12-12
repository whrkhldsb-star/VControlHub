import path from "node:path";
import { Readable } from "node:stream";
import { BusinessError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { createAgentFileClient } from "../agent-file-client";
import type { createWebDavClient } from "../webdav-client";
import type { StorageDriver } from "./types";

type RemoteClient = ReturnType<typeof createWebDavClient> | ReturnType<typeof createAgentFileClient>;

export async function ensureRemoteParent(client: RemoteClient, relativePath: string, assertHeld?: () => void) {
  const parent = path.posix.dirname(relativePath);
  if (parent === ".") return;
  let directory = "";
  for (const part of parent.split("/").filter(Boolean)) {
    directory = directory ? `${directory}/${part}` : part;
    const existing = await client.stat(directory);
    if (existing && !existing.isDirectory) throw new ValidationError(t("backend.webdav.parentNotDirectory"));
    if (!existing) {
      assertHeld?.();
      await client.mkdir(directory);
    }
  }
}

/** WebDAV and paired file shares expose the same read, listing and buffer operations. */
export function remoteOperations(client: RemoteClient): Pick<StorageDriver,
  "probe" | "mkdir" | "stat" | "read" | "stream" | "write" | "writeBuffer" | "copy" | "deleteFile"
> {
  return {
    async probe(translate) {
      const root = await client.stat("");
      if (!root?.isDirectory) throw new BusinessError(translate("backend.storage.webdavRootMissing"));
    },
    async mkdir(relativePath, allowExisting) {
      if (allowExisting && (await client.stat(relativePath, true))?.isDirectory) return { created: false };
      try {
        await client.mkdir(relativePath);
      } catch (error) {
        if (allowExisting && (error as { status?: number }).status === 405 &&
            (await client.stat(relativePath, true))?.isDirectory) return { created: false };
        throw error;
      }
      return { created: true };
    },
    async stat(relativePath) {
      const entry = await client.stat(relativePath, true);
      if (!entry) return null;
      const { size, lastModifiedMs, isDirectory } = entry;
      return { size, lastModifiedMs, isDirectory };
    },
    read: (relativePath, maxBytes) => client.read(relativePath, maxBytes),
    async stream(relativePath, range) {
      const entry = await client.stat(relativePath);
      if (!entry || entry.isDirectory) throw new ValidationError(t("backend.webdav.fileNotFound"));
      const body = await client.stream(relativePath, range, entry.size, entry.etag);
      const stream = Readable.fromWeb(body as import("node:stream/web").ReadableStream);
      return { stream, size: entry.size, close: () => stream.destroy() };
    },
    async write(relativePath, content, assertHeld) {
      assertHeld?.();
      return client.write(relativePath, content, assertHeld);
    },
    async writeBuffer(relativePath, content, assertHeld) {
      assertHeld?.();
      await ensureRemoteParent(client, relativePath, assertHeld);
      assertHeld?.();
      await client.write(relativePath, content, assertHeld);
      return relativePath;
    },
    async copy(source, destination) {
      await client.copy(source, destination);
      const result = await client.stat(destination);
      if (!result || result.isDirectory) throw new ValidationError(t("backend.storage.unsupportedNodeType"));
      return { size: result.size };
    },
    async deleteFile(relativePath) {
      await client.delete(relativePath);
      return relativePath;
    },
  };
}
