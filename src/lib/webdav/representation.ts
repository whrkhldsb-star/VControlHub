import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BusinessError, ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import {
  assertUploadDiskReserve,
  createRemoteStorageClient,
  localObjectVersion,
  openManagedLocalFile,
  openRemoteRead,
  statBackingObject,
  streamStorageFile,
  type StorageFileNode,
} from "@/lib/storage";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { WEBDAV_PUT_STAGING_PREFIX } from "@/lib/upload/staging";

type Range = { start: number; end: number };
export type OpenRepresentationOptions = {
  /** Metadata-only callers (PROPFIND, HEAD) avoid copying remote SFTP files to hub temp disk. */
  metadataOnly?: boolean;
  /** Actor id for per-user remote snapshot concurrency limiting. */
  actorId?: string;
  /** Team id for per-team remote snapshot concurrency limiting. */
  teamId?: string | null;
};
type Representation = {
  size: number;
  etag: string;
  /** True only when `etag` is a strong byte-content validator safe for RFC 9110 `If-Range`. */
  strongForRange?: boolean;
  backingVersion?: string;
  lastModified?: Date;
  stream: (range?: Range) => Promise<Readable>;
  close: () => Promise<void>;
};
const tag = (version: string) => '"' + createHash("sha256").update(version).digest("hex") + '"';
const statTag = (nodeId: string, relativePath: string, size: number, lastModifiedMs?: number) =>
  "W/" + tag([nodeId, relativePath, size, lastModifiedMs ?? 0].join(":"));

const MAX_CONCURRENT_SNAPSHOTS = 4;
const MAX_CONCURRENT_SNAPSHOTS_PER_USER = 2;
const MAX_CONCURRENT_SNAPSHOTS_PER_TEAM = 3;
let activeSnapshots = 0;
let reservedSnapshotBytes = 0;
const activeSnapshotsByUser = new Map<string, number>();
const activeSnapshotsByTeam = new Map<string, number>();

function acquireSnapshotSlot(actorId?: string, teamId?: string | null): () => void {
  const userKey = actorId ?? "__anonymous__";
  const teamKey = teamId ?? "__global__";
  const userCount = activeSnapshotsByUser.get(userKey) ?? 0;
  const teamCount = activeSnapshotsByTeam.get(teamKey) ?? 0;
  if (
    activeSnapshots >= MAX_CONCURRENT_SNAPSHOTS
    || userCount >= MAX_CONCURRENT_SNAPSHOTS_PER_USER
    || teamCount >= MAX_CONCURRENT_SNAPSHOTS_PER_TEAM
  ) {
    throw new BusinessError(t("backend.upload.tooManyConcurrentFinalizations"), undefined, 429);
  }
  activeSnapshots += 1;
  activeSnapshotsByUser.set(userKey, userCount + 1);
  activeSnapshotsByTeam.set(teamKey, teamCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSnapshots = Math.max(0, activeSnapshots - 1);
    const currentUser = activeSnapshotsByUser.get(userKey) ?? 1;
    if (currentUser <= 1) activeSnapshotsByUser.delete(userKey);
    else activeSnapshotsByUser.set(userKey, currentUser - 1);
    const currentTeam = activeSnapshotsByTeam.get(teamKey) ?? 1;
    if (currentTeam <= 1) activeSnapshotsByTeam.delete(teamKey);
    else activeSnapshotsByTeam.set(teamKey, currentTeam - 1);
  };
}

export function __getWebDavSnapshotMetricsForTest() {
  return { activeSnapshots, reservedSnapshotBytes };
}

async function openLocal(file: string, digest?: string, basePath?: string): Promise<Representation> {
  const handle = await (basePath === undefined ? open(file, "r") : openManagedLocalFile(basePath, file)).catch(error => {
    if (error.code === "ENOENT") throw new NotFoundError(t("backend.webdav.fileNotFound"));
    throw error;
  });
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new ValidationError(t("backend.webdav.fileNotFound"));
    const size = Number(stat.size);
    async function* readRange(range?: Range) {
      const end = range?.end ?? size - 1;
      let position = range?.start ?? 0;
      while (position <= end) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - position + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
        position += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
      const current = await handle.stat({ bigint: true });
      if (current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) {
        throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
      }
    }
    return {
      size,
      backingVersion: digest ? undefined : localObjectVersion(stat),
      lastModified: digest ? undefined : stat.mtime,
      etag: digest ?? tag([stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":")),
      stream: async range => Readable.from(readRange(range), { objectMode: false }),
      close: () => handle.close(),
    };
  } catch (error) { await handle.close(); throw error; }
}

/** Range metadata, validator and stream refer to one opened file or pinned remote revision. */
export async function openRepresentation(
  node: StorageFileNode,
  relativePath: string,
  options: OpenRepresentationOptions = {},
): Promise<Representation> {
  const capabilities = findStorageDriverCapabilities(node.driver);
  if (capabilities?.transport === "filesystem") {
    return openLocal(relativePath, undefined, node.basePath);
  }
  let remoteStatLastModifiedMs: number | undefined;
  let pinnedVersion: string | undefined;
  let openSource = () => streamStorageFile(node, relativePath);
  if (capabilities?.versionStrength === "strong-etag-if-present" || capabilities?.versionStrength === "agent-version") {
    const client = createRemoteStorageClient(node);
    const entry = await client.stat(relativePath, false, options.metadataOnly);
    if (!entry || entry.isDirectory) throw new NotFoundError(t("backend.webdav.fileNotFound"));
    if (entry.etag && entry.size !== null) {
      const version = entry.etag;
      return { size: entry.size, etag: tag(version), strongForRange: true, backingVersion: version, lastModified: entry.lastModifiedMs ? new Date(entry.lastModifiedMs) : undefined,
        stream: async range => (await openRemoteRead(client, relativePath, entry, range)).stream,
        close: async () => {},
      };
    }
    remoteStatLastModifiedMs = entry.lastModifiedMs ?? undefined;
    if (options.metadataOnly) {
      if (entry.size === null) throw new BusinessError(t("backend.storage.remoteFileCheckFailed"));
      return {
        size: entry.size,
        etag: statTag(node.id, relativePath, entry.size, remoteStatLastModifiedMs),
        strongForRange: false,
        lastModified: remoteStatLastModifiedMs ? new Date(remoteStatLastModifiedMs) : undefined,
        stream: async () => { throw new ValidationError(t("backend.webdav.fileNotFound")); },
        close: async () => {},
      };
    }
    if (entry.size === null) {
      // Measure a full GET once before interpreting a range, retaining any upstream revision.
      pinnedVersion = entry.etag;
      openSource = () => openRemoteRead(client, relativePath, entry);
    }
  }
  if (options.metadataOnly) {
    // Never pull an entire remote SFTP file to hub temp disk just to answer PROPFIND or HEAD.
    const stat = await statBackingObject({ storageNode: node, relativePath });
    if (!stat || stat.isDirectory) throw new NotFoundError(t("backend.webdav.fileNotFound"));
    return {
      size: stat.size,
      etag: statTag(node.id, relativePath, stat.size, stat.lastModifiedMs),
      strongForRange: false,
      backingVersion: [stat.size, stat.lastModifiedMs ?? 0].join(":"),
      lastModified: stat.lastModifiedMs ? new Date(stat.lastModifiedMs) : undefined,
      stream: async () => { throw new ValidationError(t("backend.webdav.fileNotFound")); },
      close: async () => {},
    };
  }
  // SFTP timestamps are coarse, and some WebDAV servers supply no validator. A private snapshot
  // permits ranges without reopening the remote path, while using the same stat-derived ETag as
  // PROPFIND/HEAD so conditional GET/PUT/DELETE (If-Match / If-None-Match) agree across verbs.
  // Bound concurrent remote downloads and release the download slot as soon as the temp file
  // finishes downloading (keeping only reservedSnapshotBytes held while streaming to the client).
  const directory = uploadTmpDir();
  const tmp = path.join(directory, WEBDAV_PUT_STAGING_PREFIX + randomUUID() + ".tmp");
  const releaseSlot = acquireSnapshotSlot(options.actorId, options.teamId ?? node.teamId);
  let reservedBytes = 0;
  const releaseDiskReserve = () => {
    if (reservedBytes > 0) {
      reservedSnapshotBytes = Math.max(0, reservedSnapshotBytes - reservedBytes);
      reservedBytes = 0;
    }
  };
  let source: Awaited<ReturnType<typeof streamStorageFile>> | null = null;
  let stagingStarted = false;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    source = await openSource();
    const hash = createHash("sha256");
    const expectedSize = source.size;
    const reserve = async (size: number) => {
      reservedSnapshotBytes += size - reservedBytes;
      reservedBytes = size;
      await assertUploadDiskReserve(reservedSnapshotBytes);
    };
    await reserve(expectedSize ?? 0);
    let received = 0;
    stagingStarted = true;
    await pipeline(source.stream as Readable, new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (expectedSize !== null && received > expectedSize) return done(new ConflictError(t("backend.storage.editableFileChangedOnDisk")));
        hash.update(chunk);
        if (received > reservedBytes) {
          // Grow the disk reservation before each additional MiB reaches the staging file.
          void reserve(Math.ceil(received / 1_048_576) * 1_048_576).then(() => done(null, chunk), done);
        } else done(null, chunk);
      },
    }), createWriteStream(tmp, { flags: "wx", mode: 0o600 }));
    if (expectedSize !== null && received !== expectedSize) throw new ConflictError(t("backend.storage.editableFileChangedOnDisk"));
    reservedSnapshotBytes -= reservedBytes - received;
    reservedBytes = received;
    const effectiveLastModifiedMs = source.lastModifiedMs ?? remoteStatLastModifiedMs;
    const weakStatVersion = capabilities?.versionStrength === "weak-stat";
    const isStatDerived = !pinnedVersion && (effectiveLastModifiedMs !== undefined || weakStatVersion);
    const consistentEtag = pinnedVersion ? tag(pinnedVersion) : isStatDerived
      ? statTag(node.id, relativePath, received, effectiveLastModifiedMs)
      : '"' + hash.digest("hex") + '"';
    const backingVersion = weakStatVersion ? [received, effectiveLastModifiedMs ?? 0].join(":") : pinnedVersion;
    // Finish the remote handle before transferring ownership of the local snapshot to the caller.
    const finished = source;
    source = null;
    finished.close();
    const snapshot = await openLocal(tmp, consistentEtag);
    return {
      ...snapshot,
      // SFTP / WebDAV 1-second mtimes cannot guarantee byte identity across same-second
      // overwrites of equal length, so If-Range must fall back to a full 200 response.
      strongForRange: !isStatDerived,
      backingVersion,
      lastModified: effectiveLastModifiedMs ? new Date(effectiveLastModifiedMs) : undefined,
      close: async () => {
        try { await snapshot.close(); } finally {
          try { await rm(tmp, { force: true }); } finally { releaseDiskReserve(); }
        }
      },
    };
  } catch (error) {
    try { if (stagingStarted) await rm(tmp, { force: true }); }
    finally { releaseDiskReserve(); }
    throw error;
  } finally {
    try { source?.close(); } finally { releaseSlot(); }
  }
}

/** RFC 9110 uses strong comparison for If-Match and weak comparison for If-None-Match. */
export function putConditionsPass(headers: Headers, exists: boolean, etag: string | null) {
  const matches = (value: string, strong: boolean) => {
    if (value.trim() === "*") return exists;
    const tags: readonly string[] = value.match(/(?:W\/)?"[^"]*"/g) ?? [];
    if (!exists || etag === null) return false;
    return strong ? !etag.startsWith("W/") && tags.includes(etag)
      : tags.some(candidate => candidate.replace(/^W\//, "") === etag.replace(/^W\//, ""));
  };
  const match = headers.get("if-match"), none = headers.get("if-none-match");
  return (match === null || matches(match, true)) && (none === null || !matches(none, false));
}
