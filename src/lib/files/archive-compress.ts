import { auditUserAction } from "@/lib/auth/audit-log";
import {
  assertNotRecycled,
  assertStorageAccess,
  createFileEntry,
  freeBytesOn,
  getStorageWriteCapacity,
  largestAllowedWrite,
  lockStorageWriteAccess,
  normalizeIndexedPath,
  openManagedLocalFile,
  pinLocalArchiveDirectory,
  publishLocalFile,
  recycledAround,
  releaseStorageQuotaGuard,
  resolveStoragePathWithinBase,
  storageAccessDeniedCopy,
  storageResult,
  UPLOAD_DISK_RESERVE_BYTES,
} from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createGzip } from "node:zlib";
import { pack } from "tar-stream";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { NotFoundError, ValidationError } from "@/lib/errors";
import type { compressFilesBodySchema } from "@/lib/files/schema";
import type { SessionPayload } from "@/lib/auth/session";
import type { z } from "zod";

const COMPRESS_TIMEOUT_MS = 600_000;

class CompressOutputLimitError extends Error {
  constructor(
    readonly status: 403 | 507,
    readonly clientMessage: string,
  ) {
    super(clientMessage);
  }
}

// The system tar's -T reader uses the host code page on Windows. Keep paths
// in the filesystem API and encode archive member names as UTF-8/PAX.
async function runBoundedTarArchive(input: {
  basePath: string;
  paths: string[];
  excluded: Set<string>;
  archivePath: string;
  maxBytes: bigint | null;
  limitStatus: 403 | 507;
  limitMessage: string;
  signal: AbortSignal;
}): Promise<void> {
  const archive = pack();
  const cancel = new AbortController();
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(COMPRESS_TIMEOUT_MS), cancel.signal]);
  let written = BigInt(0);
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += BigInt(chunk.byteLength);
      if (input.maxBytes !== null && written > input.maxBytes) {
        callback(new CompressOutputLimitError(input.limitStatus, input.limitMessage));
        return;
      }
      callback(null, chunk);
    },
  });

  // Keep at most one Windows verifier alive, sharing it across adjacent
  // members in the same directory instead of launching one per file.
  let pin: Awaited<ReturnType<typeof pinLocalArchiveDirectory>> | undefined;
  let pinnedParent: string | undefined;
  async function openMember(name: string) {
    if (process.platform !== "win32") return openManagedLocalFile(input.basePath, name);
    const parent = path.posix.dirname(name);
    if (parent !== pinnedParent) {
      await pin?.close();
      pin = undefined;
      pin = await pinLocalArchiveDirectory(input.basePath, parent === "." ? "" : parent);
      pinnedParent = parent;
    }
    if (!pin?.cwd) throw new ValidationError(apiCopy("apiCopy.files.op.unavailable"));
    return pin.openChild(path.posix.basename(name));
  }

  async function add(name: string, symlink?: string): Promise<void> {
    signal.throwIfAborted();
    const key = archivePathKey(name);
    if (input.excluded.has(key) || isStorageStagingPath(key)) return;
    if (symlink) {
      // Preserve the link itself without opening or walking its target.
      const linkname = await fs.readlink(symlink);
      await new Promise<void>((resolve, reject) => {
        archive.entry({ name, type: "symlink", linkname }, Buffer.alloc(0), error => error ? reject(error) : resolve());
      });
      return;
    }
    const resolved = resolveStoragePathWithinBase(input.basePath, name);
    if (!resolved.ok) throw new ValidationError(resolved.reason);
    const stat = await fs.lstat(resolved.path);
    if (stat.isDirectory()) {
      await new Promise<void>((resolve, reject) => {
        archive.entry({ name: name + "/", type: "directory", mode: stat.mode, mtime: stat.mtime },
          Buffer.alloc(0), error => error ? reject(error) : resolve());
      });
      for await (const child of await fs.opendir(resolved.path)) {
        if (child.name.includes("\\")) throw new ValidationError(apiCopy("apiCopy.files.op.invalid"));
        if (child.isSymbolicLink()) await add(name + "/" + child.name, path.join(resolved.path, child.name));
        if (child.isFile() || child.isDirectory()) await add(name + "/" + child.name);
      }
      return;
    }
    const file = await openMember(name);
    try {
      const { size, mode, mtime } = await file.stat();
      await pipeline(file.createReadStream(), archive.entry({ name, size, mode, mtime }), { signal });
    } finally {
      await file.close();
    }
  }

  const output = pipeline(archive, createGzip(), limiter,
    createWriteStream(input.archivePath, { flags: "wx", mode: 0o600 }), { signal });
  const writeEntries = async () => {
    for (const name of input.paths) await add(name);
    archive.finalize();
  };
  const entries = writeEntries();
  try {
    await Promise.all([entries, output]);
  } finally {
    cancel.abort();
    await Promise.allSettled([entries, output]);
    await pin?.close();
  }
}

function archivePathKey(name: string) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

const MAX_CONCURRENT_COMPRESSIONS = 4;
const MAX_CONCURRENT_COMPRESSIONS_PER_USER = 2;
let activeCompressions = 0;
const activeCompressionsByUser = new Map<string, number>();

function acquireCompressionSlot(userId: string): (() => void) | null {
  const userCount = activeCompressionsByUser.get(userId) ?? 0;
  if (activeCompressions >= MAX_CONCURRENT_COMPRESSIONS || userCount >= MAX_CONCURRENT_COMPRESSIONS_PER_USER) {
    return null;
  }
  activeCompressions += 1;
  activeCompressionsByUser.set(userId, userCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCompressions = Math.max(0, activeCompressions - 1);
    const current = activeCompressionsByUser.get(userId) ?? 1;
    if (current <= 1) activeCompressionsByUser.delete(userId);
    else activeCompressionsByUser.set(userId, current - 1);
  };
}

export async function compressFiles(
  session: SessionPayload,
  body: z.infer<typeof compressFilesBodySchema>,
  signal: AbortSignal,
) {
  const { storageNodeId, targetDir } = body;
  const relativePaths = body.relativePaths.map((relativePath) => normalizeIndexedPath(relativePath.replaceAll("\\", "/")));
  const outputName = normalizeArchiveName(body.outputName);
  const targetRelativeDir = normalizeIndexedPath(targetDir?.replaceAll("\\", "/") ?? path.posix.dirname(relativePaths[0] ?? ""));
  const outputRelativePath = path.posix.join(targetRelativeDir, outputName);

  const node = await prisma.storageNode.findFirst({
    where: { id: storageNodeId, ...activeCustomerTeamWhere(session) },
    select: { id: true, driver: true, basePath: true, teamId: true },
  });
  if (!node) throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
  if (findStorageDriverCapabilities(node.driver)?.transport !== "filesystem") {
    return storageResult({ error: apiCopy("apiCopy.only.local.storage.node.batch.compression.is.supported.e0ba1ea9") }, 400);
  }

  const writeDecision = await assertStorageAccess({
    session,
    storageNodeId: node.id,
    relativePath: targetRelativeDir,
    operation: "write",
  });
  if (!writeDecision.allowed) {
    return storageResult({ error: storageAccessDeniedCopy(writeDecision.reason) }, 403);
  }

  const outputResolved = resolveStoragePathWithinBase(node.basePath, outputRelativePath);
  if (!outputResolved.ok) return storageResult({ error: outputResolved.reason }, 400);

  const indexedOutput = () => prisma.fileEntry.findFirst({
    where: {
      storageNodeId: node.id,
      relativePath: process.platform === "win32" ? { equals: escapeLikeLiteral(outputRelativePath), mode: "insensitive" } : outputRelativePath,
    },
    select: { id: true, isDeleted: true },
  });
  const conflict = () => storageResult({ error: apiCopy("apiCopy.target.archive.already.exists.18a7a63f", { v0: String(outputRelativePath) }) }, 409);
  // A file of that name in the recycle bin is not in the way: it steps aside once the archive is admitted.
  const indexed = await indexedOutput();
  if (indexed ? !indexed.isDeleted : await pathExists(outputResolved.path)) return conflict();
  // A recycled folder above the archive refuses it before anything is packed.
  await assertNotRecycled(node.id, path.posix.dirname(outputRelativePath).replace(/^\.$/, ""), "write", node.driver);

  const excluded = new Set<string>();
  for (const relativePath of relativePaths) {
    if (!relativePath) return storageResult({ error: apiCopy("apiCopy.files.op.invalid") }, 400);
    if (relativePath === outputRelativePath) {
      return storageResult({ error: apiCopy("apiCopy.cannot.include.the.target.archive.in.itself.42093cb4") }, 400);
    }
    const readDecision = await assertStorageAccess({
      session,
      storageNodeId: node.id,
      relativePath,
      operation: "read",
    });
    if (!readDecision.allowed) {
      return storageResult({ error: storageAccessDeniedCopy(readDecision.reason) }, 403);
    }
    const resolved = resolveStoragePathWithinBase(node.basePath, relativePath);
    if (!resolved.ok) return storageResult({ error: resolved.reason }, 400);
    if (!await pathExists(resolved.path)) throw new NotFoundError(apiCopy("apiCopy.file.not.found.c7066170", { v0: String(relativePath) }));
    // Deleting only marks the index; the bytes are still on disk. An archive made from the folder would
    // bring deleted files back as new, visible, shareable ones.
    await assertNotRecycled(node.id, relativePath, "read", node.driver);
    const recycled = await recycledAround(node.id, relativePath, node.driver);
    if (recycled.onPath) throw new NotFoundError(apiCopy("apiCopy.file.not.found.c7066170", { v0: String(relativePath) }));
    for (const name of recycled.below) excluded.add(archivePathKey(name));
  }

  await fs.mkdir(path.dirname(outputResolved.path), { recursive: true });
  const freeBytes = await freeBytesOn(path.dirname(outputResolved.path));
  if (freeBytes !== null && freeBytes < UPLOAD_DISK_RESERVE_BYTES) {
    return storageResult({ error: storageAccessDeniedCopy("quota_exceeded") }, 507);
  }
  // Refuse early if the user has zero remaining write capacity under their
  // grant before spending CPU and temp disk running tar.
  const capacity = await getStorageWriteCapacity({
    session,
    storageNodeId: node.id,
    relativePath: outputRelativePath,
  });
  const maxAllowed = largestAllowedWrite(capacity);
  if (maxAllowed !== null && maxAllowed <= BigInt(0)) {
    return storageResult({ error: storageAccessDeniedCopy("quota_exceeded") }, 403);
  }
  const releaseSlot = acquireCompressionSlot(session.userId);
  if (!releaseSlot) {
    return storageResult({ error: apiCopy("apiCopy.files.op.busy") }, 429);
  }
  const diskCap = freeBytes !== null ? BigInt(Math.max(0, freeBytes - UPLOAD_DISK_RESERVE_BYTES)) : null;
  const effectiveCap = maxAllowed !== null && diskCap !== null
    ? (maxAllowed <= diskCap ? maxAllowed : diskCap)
    : (maxAllowed ?? diskCap);
  const grantIsTighter = maxAllowed !== null && (diskCap === null || maxAllowed <= diskCap);
  const limitStatus: 403 | 507 = grantIsTighter ? 403 : 507;
  const limitMessage = grantIsTighter
    ? storageAccessDeniedCopy(
        capacity.maxFileBytes !== null &&
        capacity.maxFileBytes === maxAllowed &&
        (capacity.remainingBytes === null || capacity.maxFileBytes < capacity.remainingBytes)
          ? "file_too_large"
          : "quota_exceeded",
      )
    : storageAccessDeniedCopy("quota_exceeded");
  let stage: string | undefined;
  try {
    stage = await fs.mkdtemp(path.join(path.dirname(outputResolved.path), ".vch-compress-"));
    const archive = path.join(stage, "archive");
    try {
      await runBoundedTarArchive({
        basePath: node.basePath,
        paths: relativePaths,
        excluded,
        archivePath: archive,
        maxBytes: effectiveCap,
        limitStatus,
        limitMessage,
        signal,
      });
    } catch (error) {
      if (error instanceof CompressOutputLimitError) {
        return storageResult({ error: error.clientMessage }, error.status);
      }
      throw error;
    }
    const { size } = await fs.stat(archive);
    const admission = await lockStorageWriteAccess({
      session,
      storageNodeId: node.id,
      relativePath: outputRelativePath,
      operation: "write",
      writeBytes: size,
    });
    try {
      if (!admission.allowed) return storageResult({ error: storageAccessDeniedCopy(admission.reason) }, 403);
      await assertNotRecycled(node.id, outputRelativePath, "create", node.driver, undefined, admission.assertHeld);
      if (await indexedOutput()) return conflict();
      await publishLocalFile(archive, outputResolved.path, outputRelativePath);
      // If indexing fails, preserve the published bytes for reconciliation.
      await createFileEntry({ storageNodeId: node.id, name: outputName, entryType: "FILE", mimeType: "application/gzip", size, relativePath: outputRelativePath });
    } finally {
      await releaseStorageQuotaGuard(admission);
    }
    await auditUserAction(session.userId, "storage.archive_compress", {
      storageNodeId: node.id, sourcePaths: relativePaths, sourceCount: relativePaths.length, archivePath: outputRelativePath,
    }, "INFO", node.teamId);
    return storageResult({
      message: apiCopy("apiCopy.created.archive.0d5ec1fd", { v0: outputRelativePath }),
      relativePath: outputRelativePath, name: outputName, size,
    });
  } finally {
    releaseSlot();
    if (stage) {
      await fs.rm(path.join(stage, "archive"), { force: true }).catch(() => undefined);
      await fs.rmdir(stage).catch(() => undefined);
    }
  }
}

function normalizeArchiveName(name: string) {
  return name.toLowerCase().endsWith(".tar.gz") ? name : `${name}.tar.gz`;
}

async function pathExists(targetPath: string) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
