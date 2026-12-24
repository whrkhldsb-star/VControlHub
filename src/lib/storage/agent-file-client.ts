import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { z } from "zod";
import { BusinessError, ConflictError } from "@/lib/errors";
import { FileSystemError } from "@/lib/errors/adapters";
import { t } from "@/lib/i18n/service-translations";
import { AGENT_LIST_MAX_ENTRIES, callFileAgent, getFileChannel, recordVerifiedFileRead } from "./agent-file-queue";
import { createWebDavClient, type WebDavEntry } from "./webdav-client";
import type { WebDavStorageNode } from "./webdav-credentials";
import { normalizeStorageTargetDirectory } from "./path-utils";
import { findStorageDriverCapabilities } from "./drivers/capabilities";

const CHUNK = 1_048_576;
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const bad = () => new BusinessError(t("backend.fileAgent.invalidResult"));
const row = z.object({
  name: z.string().max(255),
  isDirectory: z.boolean(),
  size: z.number().int().nonnegative(),
  lastModifiedMs: z.number().int(),
  etag: z.string().min(1).max(100),
});
function checkedPath(path: string) {
  const normalized = normalizeStorageTargetDirectory(path);
  if (
    !normalized.ok ||
    normalized.path !== path ||
    path.split("/").some((s) => s.toLowerCase().startsWith(".vch-"))
  )
    throw bad();
  return path;
}
export function createAgentFileClient(nodeId: string, serverId?: string, expectedRoot?: string) {
  let channel: ReturnType<typeof getFileChannel> | undefined;
  async function call(op: string, path: string, fields: Record<string, string | boolean | number> = {}, assertHeld?: () => void) {
    channel ??= getFileChannel(nodeId, serverId, expectedRoot);
    const connection = await channel;
    assertHeld?.();
    const payload = { op, path: checkedPath(path), ...fields };
    return assertHeld ? callFileAgent(nodeId, connection, payload, assertHeld) : callFileAgent(nodeId, connection, payload);
  }
  async function stat(path: string): Promise<(WebDavEntry & { size: number }) | null> {
    try {
      const entry = row.parse((await call("stat", path)).entry);
      return { ...entry, relativePath: path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async function stream(
    path: string,
    range?: { start: number; end: number },
    expectedSize?: number | null,
    etag?: string,
  ) {
    expectedSize ??= undefined;
    const entry = etag && expectedSize !== undefined ? { etag, size: expectedSize } : await stat(path);
    if (!entry?.etag || (expectedSize !== undefined && entry.size !== expectedSize)) throw bad();
    const version = entry.etag;
    let offset = range?.start ?? 0;
    const end = range?.end ?? entry.size - 1;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(end) ||
      offset < 0 ||
      end >= entry.size ||
      (range && end < offset)
    )
      throw bad();
    const fullHash = !range ? createHash("sha256") : null;
    async function verifyRead() {
      if (fullHash && (await call("checksum", path, { version })).digest !== fullHash.digest("hex")) throw bad();
      await recordVerifiedFileRead(await channel!);
    }
    let cancelled = false;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (offset > end) {
          await verifyRead();
          if (!cancelled) controller.close();
          return;
        }
        const length = Math.min(CHUNK, end - offset + 1);
        const data = await call("read", path, { offset, length, version });
        if (cancelled) return;
        if (typeof data.data !== "string") throw bad();
        const bytes = Buffer.from(data.data, "base64");
        if (bytes.length !== length || digest(bytes) !== data.digest) throw bad();
        offset += length;
        fullHash?.update(bytes);
        if (offset > end) await verifyRead();
        if (cancelled) return;
        controller.enqueue(bytes);
        if (offset > end) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
  }
  async function upload(
    path: string,
    size: number,
    checksum: string,
    getBytes: (at: number, length: number) => Promise<Buffer>,
    options: {
      beforePublish?: () => Promise<void>;
      expectedVersion?: string | null;
      onPublished?: (created: boolean) => void;
      assertHeld?: () => void;
    },
  ) {
    const { beforePublish, expectedVersion, onPublished, assertHeld } = options;
    const previous = await stat(path);
    if (previous?.isDirectory) throw new BusinessError(t("backend.storage.targetIsDirectory"));
    if (expectedVersion !== undefined && (previous?.etag ?? null) !== expectedVersion) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    const common = { size, digest: checksum };
    const staging = await call("begin", path, common, assertHeld);
    const at = staging.offset;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || at > size) throw bad();
    let offset = at;
    while (offset < size) {
      const length = Math.min(CHUNK, size - offset);
      const bytes = await getBytes(offset, length);
      if (bytes.length !== length) throw bad();
      const reply = await call("chunk", path, {
        ...common,
        offset,
        chunkDigest: digest(bytes),
        data: bytes.toString("base64"),
      }, assertHeld);
      offset += length;
      if (reply.offset !== offset) throw bad();
    }
    assertHeld?.();
    await beforePublish?.();
    const published = await call("publish", path, { ...common, version: previous?.etag ?? "absent" }, assertHeld);
    onPublished?.(!previous);
    return published.entry ? row.parse(published.entry).etag : null;
  }
  return {
    stat,
    async renameIdentity(path: string, version?: string) {
      const { digest } = await call("stat", path, { step: "rename-identity", ...(version && { version }) });
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw bad();
      return digest;
    },
    async matches(path: string, size: number, checksum: string, existing?: WebDavEntry) {
      const entry = existing ?? await stat(path);
      return !!entry?.etag && !entry.isDirectory && entry.size === size &&
        (await call("checksum", path, { version: entry.etag })).digest === checksum;
    },
    stream,
    async list(path = ""): Promise<WebDavEntry[]> {
      const entries = z
        .array(row)
        .max(AGENT_LIST_MAX_ENTRIES)
        .parse((await call("list", path)).entries);
      return entries.map((entry) => {
        if (!entry.name || entry.name.includes("/") || checkedPath(entry.name) !== entry.name) throw bad();
        return { ...entry, relativePath: path ? `${path}/${entry.name}` : entry.name };
      });
    },
    async read(path: string, maxBytes = 32 * 1024 * 1024) {
      const entry = await stat(path);
      if (!entry || entry.isDirectory || !Number.isSafeInteger(maxBytes) || entry.size > maxBytes) throw bad();
      return Buffer.from(await new Response(await stream(path, undefined, entry.size, entry.etag)).arrayBuffer());
    },
    async write(path: string, content: string | Buffer, assertHeld?: () => void) {
      const b = Buffer.from(content);
      await upload(path, b.length, digest(b), async (at, length) => b.subarray(at, at + length), { assertHeld });
      return { byteSize: b.length };
    },
    async writeLocal(path: string, source: string, checksum?: string, beforePublish?: () => Promise<void>, expectedVersion?: string | null, onPublished?: (created: boolean) => void, assertHeld?: () => void) {
      const f = await open(source, "r");
      try {
        const { size } = await f.stat();
        if (!checksum) {
          const hash = createHash("sha256");
          for await (const chunk of f.createReadStream({ autoClose: false })) hash.update(chunk);
          checksum = hash.digest("hex");
        }
        return await upload(
          path,
          size,
          checksum,
          async (position, length) => {
            const data = Buffer.allocUnsafe(length);
            let received = 0;
            while (received < length) {
              const { bytesRead } = await f.read(data, received, length - received, position + received);
              if (!bytesRead) throw bad();
              received += bytesRead;
            }
            return data;
          },
          { beforePublish, expectedVersion, onPublished, assertHeld },
        );
      } finally {
        await f.close();
      }
    },
    async copyStep(target: string, copyId: string, step: string, source?: string, version?: string, assertHeld?: () => void) {
      const reply = await call("copy-step", target, {
        copyId, step, ...(version ? { version } : {}), ...(source ? { destination: checkedPath(source) } : {}),
      }, assertHeld);
      if (typeof reply.offset !== "number" || !Number.isSafeInteger(reply.offset) || reply.offset < 0) throw bad();
      return { offset: reply.offset, version: reply.entry ? row.parse(reply.entry).etag : undefined };
    },
    async mkdir(path: string) {
      await call("mkdir", path);
    },
    async rename(path: string, destination: string, overwrite = false, requireExclusive = false) {
      // File Agents have no version floor: an earlier one rejects rename-exclusive, so a no-replace rename fails there instead of replacing.
      await call(requireExclusive ? "rename-exclusive" : "rename", path, { destination: checkedPath(destination), overwrite });
    },
    async copy(path: string, destination: string) {
      await call("copy", path, { destination: checkedPath(destination) });
    },
    async delete(path: string, isDirectory?: boolean, version?: string, emptyOnly = false) {
      const entry = await stat(path);
      if (!entry) throw new FileSystemError("ENOENT", t("backend.fileAgent.missing"));
      if (!entry.etag || (isDirectory !== undefined && entry.isDirectory !== isDirectory) ||
          (version && entry.etag !== version)) throw bad();
      // File Agents have no version floor: an earlier one knows only recursive delete and rejects rmdir, so an empty-only delete fails there.
      await call(emptyOnly && entry.isDirectory ? "rmdir" : "delete", path, { directory: entry.isDirectory, version: entry.etag, recursive: entry.isDirectory && !emptyOnly });
    },
  };
}

export function createRemoteStorageClient(node: WebDavStorageNode & { id?: string; driver: string; expectedRoot?: string }) {
  const capabilities = findStorageDriverCapabilities(node.driver);
  if (capabilities?.serverBinding === "file-share") {
    if (!node.id) throw bad();
    return createAgentFileClient(node.id, undefined, node.expectedRoot);
  }
  if (capabilities?.rootIdentity === "endpoint-config") return createWebDavClient(node);
  throw new BusinessError(t("backend.storage.unsupportedNodeType"));
}
