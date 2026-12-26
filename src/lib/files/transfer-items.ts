/**
 * One file of a copy to another node: read from the source node, written beside the destination (a node on the
 * platform's filesystem) or in the platform's temporary folder, compared, published under its name by the target's
 * driver and indexed. Until it is published nothing carries the final name.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { formatBytes } from "@/lib/format/bytes";
import { apiCopy } from "@/lib/i18n/api-copy";
import { lockJobAttempt } from "@/lib/job/checkpoint";
import { uploadTmpDir } from "@/lib/runtime/work-dirs";
import { AGENT_FILE_MAX_BYTES } from "@/lib/ssh/client";
import {
  assertStorageAccess,
  copyVersion,
  FileOperationUncertainError,
  freeBytesOn,
  indexPublishedFile,
  localObjectVersion,
  MediaUploadError,
  releaseStorageQuotaGuard,
  reserveUploadAssembly,
  resolveManagedLocalEntryPath,
  snapshotFileVersionBeforeOverwrite,
  statBackingObject,
  storageAccessDeniedCopy,
  streamStorageFile,
  UPLOAD_DISK_RESERVE_BYTES,
  writeStorageFileFromLocalPath,
  type StorageDriver,
  type StorageFileNode,
} from "@/lib/storage";
import { TRANSFER_STAGING_PREFIX } from "@/lib/storage/staging-paths";
import { acquireCopyWrite, assertOverwriteType, indexCopy, type ConflictPolicy, type CopyContext, type CopyFileWriter, type CopyItem, type Occupant } from "./copy-items";
import { transferMatches, transferStaging } from "./transfer-plan";

/** Bytes moved so far; `add` runs for every chunk and must not wait. */
export type TransferBytes = { add: (bytes: number) => void };
type Receipt = { size: number; checksum: string; identity: string | null };
/** Source path to the bytes read and the corresponding destination identity. */
export type TransferReceipts = Map<string, Receipt>;

export type TransferSource = {
  context: CopyContext;
  capabilities: StorageDriver["capabilities"];
};

type WriterInput = {
  source: TransferSource;
  targetCapabilities: StorageDriver["capabilities"];
  /** The conflict policy the person chose; the target context may merge folders on a resumed attempt. */
  policy: ConflictPolicy;
  bytes: TransferBytes;
  /** A worker that takes the job over: files this job indexed since then are compared again, not written twice. */
  resume?: { since: Date };
  receipts?: TransferReceipts;
};

type Staged = { file: string; release?: () => void };

/** A file is written before its index row; coarse file times and the clocks of two machines differ by a little. */
const INDEX_DELAY_MS = 2_000;

const sentence = (key: Parameters<typeof apiCopy>[0], name: string, size: number, limit: number) =>
  apiCopy(key, { v0: name, v1: formatBytes(size), v2: formatBytes(limit) });

/**
 * A queued job names its stage after itself and the destination: a worker that takes the job over removes what its
 * predecessor left half-written there before it starts again.
 */
async function stage(input: WriterInput, target: StorageFileNode, destination: string, size: number, jobId?: string): Promise<Staged> {
  const name = path.posix.basename(destination);
  // The folder of the resolved destination, not the resolved folder: a node's root has no path of its own.
  const beside = input.targetCapabilities.transport === "filesystem"
    ? path.dirname((await resolveManagedLocalEntryPath({ basePath: target.basePath, relativePath: destination })).absolutePath)
    : null;
  const directory = beside ?? uploadTmpDir();
  if (!beside) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stageId = jobId ? createHash("sha256").update(`${jobId}\0${target.id}\0${destination}`).digest("hex").slice(0, 32) : randomUUID();
  const file = path.join(directory, TRANSFER_STAGING_PREFIX + stageId);
  if (jobId) await rm(file, { force: true });
  const freeBytes = await freeBytesOn(directory);
  const plan = transferStaging({
    source: input.source.capabilities, target: input.targetCapabilities, size,
    freeBytes, reserveBytes: UPLOAD_DISK_RESERVE_BYTES, boundedBytes: AGENT_FILE_MAX_BYTES,
  });
  if ("refused" in plan) {
    const key = ({
      "source-bounded": "apiCopy.files.transfer.sourceBounded",
      "target-bounded": "apiCopy.files.transfer.targetBounded",
      "platform-space": "apiCopy.files.transfer.platformSpace",
      "target-space": "apiCopy.files.transfer.targetSpace",
    } as const)[plan.refused];
    throw new BusinessError(sentence(key, name, size, plan.limitBytes));
  }
  let release: (() => void) | undefined;
  if (plan.at === "platform") {
    // Uploads assemble on the same volume: one account of what is promised keeps them from filling it together.
    release = await reserveUploadAssembly(size).catch((error: unknown) => {
      const room = Math.max(0, (freeBytes ?? 0) - UPLOAD_DISK_RESERVE_BYTES);
      if (error instanceof MediaUploadError) throw new BusinessError(sentence("apiCopy.files.transfer.platformSpace", name, size, room));
      throw error;
    });
  }
  return { file, release };
}

/** Read a whole source file through `onChunk`, as its bytes arrive. */
async function readSource(
  node: StorageFileNode, relativePath: string, signal: AbortSignal, sinkAt: string | null, onChunk: (n: number) => void,
) {
  const opened = await streamStorageFile(node, relativePath, undefined, signal);
  const sink = sinkAt ? createWriteStream(sinkAt, { flags: "wx", mode: 0o600 }) : null;
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      size += chunk.length;
      onChunk(chunk.length);
      done(null, sink ? chunk : undefined);
    },
  });
  try {
    if (sink) await pipeline(opened.stream, count, sink, { signal });
    else await pipeline(opened.stream, count, { signal });
  } finally {
    opened.close();
  }
  return { size, checksum: hash.digest("hex"), reported: opened.size };
}

/** A takeover may skip an indexed file only if both nodes still hold the same bytes. */
async function arrivedBefore(input: WriterInput, occupant: Occupant, target: StorageFileNode, sourcePath: string, size: number, signal: AbortSignal) {
  if (!input.resume) return false;
  const row = await prisma.fileEntry.findUnique({ where: { id: occupant.id }, select: { size: true, checksumSha256: true, updatedAt: true, isDeleted: true } });
  if (!row || row.isDeleted || row.updatedAt < input.resume.since || Number(row.size) !== size) return false;
  const source = await readSource(input.source.context.node, sourcePath, signal, null, () => undefined);
  if (!transferMatches({ size, checksum: row.checksumSha256 }, source)) return false;
  // A program outside the hub can replace the target without updating the index, even with a file of the same size.
  const actual = await readSource(target, occupant.relativePath, signal, null, () => undefined);
  return transferMatches(source, actual) && source;
}

/** A weak timestamp cannot distinguish an in-place edit of the same size on either end. */
export async function verifyTransferBytes(node: StorageFileNode, path: string, receipt: Receipt | undefined, signal: AbortSignal) {
  if (!receipt || !transferMatches(receipt, await readSource(node, path, signal, null, () => undefined))) {
    throw new Error(apiCopy("apiCopy.files.op.changed"));
  }
}

/** Check the complete destination after the last progress callback, before recycling anything. */
export async function verifyTransferDestination(
  context: CopyContext, root: string, items: CopyItem[], receipts: TransferReceipts, signal: AbortSignal,
) {
  const changed = () => new Error(apiCopy("apiCopy.files.op.changed"));
  for (const item of items) {
    signal.throwIfAborted();
    const destination = root + item.path.slice(context.sourcePath.length);
    const current = await statBackingObject({ storageNode: context.node, relativePath: destination });
    if (!current || current.isDirectory !== item.directory) throw changed();
    if (item.directory) continue;
    const receipt = receipts.get(item.path);
    if (!receipt || current.size !== receipt.size) throw changed();
    if (receipt.identity && await copyVersion(context.node, destination) === receipt.identity) continue;
    await verifyTransferBytes(context.node, destination, receipt, signal);
  }
}

/** The file writer `copyItems` calls for each file when the copy goes to another node. */
export function transferFileWriter(input: WriterInput): CopyFileWriter {
  const sourceNode = input.source.context.node;
  return async (context, _destinationRoot, item, destination, occupant, physical) => {
    const target = context.node;
    const sourceStat = await statBackingObject({ storageNode: sourceNode, relativePath: item.path });
    if (!sourceStat || sourceStat.isDirectory) throw new Error(apiCopy("apiCopy.files.op.sourceMissing", { v0: item.path }));
    const jobSignal = context.signal ?? new AbortController().signal;
    const previousIdentity = input.receipts && input.resume && physical ? await copyVersion(target, destination) : null;
    const arrived = occupant && physical && await arrivedBefore(input, occupant, target, item.path, sourceStat.size, jobSignal);
    if (arrived) {
      input.receipts?.set(item.path, { size: arrived.size, checksum: arrived.checksum, identity: previousIdentity });
      input.bytes.add(sourceStat.size);
      return;
    }
    // Only an unindexed file can still be adopted below, after comparing its bytes.
    if (input.policy !== "overwrite" && (occupant || (physical && !input.resume))) {
      throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
    }
    const request = {
      session: context.session, storageNodeId: target.id, relativePath: destination, operation: "write" as const, writeBytes: sourceStat.size,
    };
    // A copy releases its initial admission while bytes travel. A move already holds the destination lock.
    const admitted = await assertStorageAccess({ ...request, quotaLock: context.moveLock });
    await releaseStorageQuotaGuard(admitted);
    if (!admitted.allowed) throw new BusinessError(storageAccessDeniedCopy(admitted.reason));
    let access: Awaited<ReturnType<typeof acquireCopyWrite>> | undefined;
    let staged: Staged | undefined;
    let publishAttempted = false;
    let written = -1;
    // The checksum describes the bytes of one version. A file found in place was read, not published here: no
    // version is known to be the one read, and a later look could describe newer bytes. It is indexed without either.
    let version: string | null = null;
    try {
      // A file without an index row where a taken-over job left off: put there whole by the worker before this one,
      // which ended before it could index it, or somebody's own. Its bytes tell; only the first is taken for ours.
      const found = input.resume && physical && !occupant ? await readSource(target, destination, jobSignal, null, () => undefined) : null;
      if (!found) staged = await stage(input, target, destination, sourceStat.size, context.claim?.id);
      const read = await readSource(sourceNode, item.path, jobSignal, staged?.file ?? null, input.bytes.add);
      if (found && !transferMatches({ size: read.size, checksum: read.checksum }, found)) throw new Error(apiCopy("apiCopy.files.op.exists", { v0: destination }));
      written = read.size;
      access = await acquireCopyWrite(request, context.moveLock);
      if (!access.allowed) throw new BusinessError(storageAccessDeniedCopy(access.reason));
      const held = access;
      const signal = AbortSignal.any([jobSignal, held.signal]);
      const assertHeld = () => {
        held.assertHeld();
        signal.throwIfAborted();
      };
      // Compared before anything carries the name: the bytes counted, the size the driver reported, the source
      // after the read, and the source's checksum where the index knows one of these bytes: a program on the server
      // that rewrites a file in place (a database, a disk image) leaves the index with the checksum of the old ones.
      const sourceRow = await prisma.fileEntry.findUnique({
        where: { storageNodeId_relativePath: { storageNodeId: sourceNode.id, relativePath: item.path } },
        select: { mimeType: true, checksumSha256: true, updatedAt: true },
      });
      const after = await statBackingObject({ storageNode: sourceNode, relativePath: item.path });
      const rewritten = (after?.lastModifiedMs ?? 0) > (sourceRow?.updatedAt.getTime() ?? 0) + INDEX_DELAY_MS;
      if ((read.reported !== null && read.reported !== sourceStat.size) || !after || after.size !== sourceStat.size ||
          after.lastModifiedMs !== sourceStat.lastModifiedMs ||
          !transferMatches({ size: sourceStat.size, checksum: rewritten ? null : sourceRow?.checksumSha256 }, read)) {
        throw new Error(apiCopy("apiCopy.files.transfer.sourceChanged", { v0: item.path }));
      }
      if (physical) await assertOverwriteType(context, destination, false);
      if (occupant && physical) {
        await snapshotFileVersionBeforeOverwrite({ fileEntryId: occupant.id, userId: context.session.userId, reason: "UPLOAD", assertHeld });
      }
      assertHeld();
      let identity = previousIdentity;
      if (staged) {
        // The LOCAL stage follows the bytes through rename or link. Other drivers return an ETag where available.
        const local = input.targetCapabilities.versionStrength === "object-identity";
        if (input.receipts && local) identity = localObjectVersion(await lstat(staged.file, { bigint: true }));
        publishAttempted = true;
        await writeStorageFileFromLocalPath(target, destination, staged.file, {
          guard: { signal, assertHeld },
          checksum: read.checksum,
          // A new name must still be free when it is published; a replacement uses the driver's own check.
          expectedVersion: physical ? undefined : null,
          beforePublish: async () => {
            if (context.claim) await lockJobAttempt(prisma, context.claim);
            assertHeld();
          },
          onVersion: published => { version = published; },
        });
        if (!local) identity = version;
      }
      const published = await statBackingObject({ storageNode: target, relativePath: destination });
      if (!published || published.isDirectory || published.size !== read.size) {
        throw new FileOperationUncertainError(apiCopy("apiCopy.files.transfer.unconfirmed", {
          v0: destination, v1: `${published ? formatBytes(published.size) : "—"} ≠ ${formatBytes(read.size)}`,
        }));
      }
      const indexedPath = occupant?.relativePath ?? destination;
      await indexCopy(context, async tx => {
        assertHeld();
        await indexPublishedFile(tx, {
          storageNodeId: target.id, relativePath: indexedPath, size: read.size, mimeType: sourceRow?.mimeType,
          content: { checksum: read.checksum, version },
        });
        assertHeld();
      });
      input.receipts?.set(item.path, { size: read.size, checksum: read.checksum, identity });
    } catch (error) {
      if (publishAttempted && !(error instanceof FileOperationUncertainError)) {
        // A publication whose answer was lost may still have put the file there: a file of its size at the name, or a
        // target that cannot be asked, is not known not to be ours.
        const there = await statBackingObject({ storageNode: target, relativePath: destination }).catch(() => undefined);
        if (there === undefined || (there && !there.isDirectory && there.size === written)) {
          throw new FileOperationUncertainError(apiCopy("apiCopy.files.transfer.unconfirmed", { v0: destination, v1: String(error) }));
        }
      }
      throw error;
    } finally {
      if (access) await releaseStorageQuotaGuard(access);
      staged?.release?.();
      if (staged) await rm(staged.file, { force: true }).catch(() => undefined);
    }
  };
}
