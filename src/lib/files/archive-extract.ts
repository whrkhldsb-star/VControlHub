import { auditUserAction } from "@/lib/auth/audit-log";
import {
  archiveErrorCopy,
  ArchiveExtractError,
  archiveKindOf,
  assertNotRecycled,
  assertStorageAccess,
  countGunzipOutput,
  createFileEntry,
  extractArchive,
  GunzipOutputLimiter,
  lockStorageWriteAccess,
  MAX_GUNZIP_OUTPUT_BYTES,
  normalizeIndexedPath,
  openManagedLocalFile,
  planExtraction,
  publishLocalFile,
  releaseStorageQuotaGuard,
  resolveStoragePathWithinBase,
  storageAccessDeniedCopy,
  storageResult,
  streamArchiveHandle,
  syncLocalDirectoryEntries,
} from "@/lib/storage";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { randomUUID } from "node:crypto";
import { createLogger } from "@/lib/logging";
import { extractionJournal } from "@/lib/files/extraction-journal";
import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { createWriteStream } from "node:fs";
import path from "node:path";
import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError, isAppError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import type { extractFilesBodySchema } from "@/lib/files/schema";
import type { SessionPayload } from "@/lib/auth/session";
import type { Prisma } from "@prisma/client";
import type { z } from "zod";

export async function extractFiles(
  session: SessionPayload,
  body: z.infer<typeof extractFilesBodySchema>,
  signal: AbortSignal,
) {
  const locale = await getServerLocale();

  const name = body.name ?? "archive";
  const nodeId = body.storageNodeId ?? body.nodeId ?? body.serverId;
  // Normalized as the index stores it: "dir//a.zip" otherwise slipped past the recycle-bin check below.
  const relativePath = normalizeIndexedPath((body.remotePath ?? body.relativePath ?? "").replaceAll("\\", "/"));

  if (!nodeId || !relativePath) {
    throw new ValidationError(apiCopy("apiCopy.missing.required.parameters.656b8ae6"));
  }

  const node = await prisma.storageNode.findFirst({
    where: { id: nodeId, ...activeCustomerTeamWhere(session) },
    select: { id: true, name: true, driver: true, basePath: true, teamId: true },
  });
  if (!node) {
    throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
  }
  if (findStorageDriverCapabilities(node.driver)?.transport !== "filesystem") {
    return storageResult({ error: apiCopy("apiCopy.only.local.storage.node.archive.extraction.is.supported.05e9679f") }, 400);
  }

  const resolvedPath = resolveStoragePathWithinBase(
    node.basePath,
    relativePath,
  );
  if (!resolvedPath.ok) {
    return storageResult({ error: resolvedPath.reason }, 400);
  }

  // A deleted archive is still on disk; it must not be listed or unpacked into visible files.
  await assertNotRecycled(node.id, relativePath);

  const accessDecision = await assertStorageAccess({
    session,
    storageNodeId: node.id,
    relativePath,
    operation: "read",
  });
  if (!accessDecision.allowed) {
    return storageResult({ error: storageAccessDeniedCopy(accessDecision.reason) }, 403);
  }

  // gunzip -k always writes beside the archive (dirname(relativePath));
  // do not ACL-check a caller-supplied targetDir that is never used.
  const writeRelativePath = path.posix.dirname(relativePath) || ".";
  const writeAccessDecision = await assertStorageAccess({
    session,
    storageNodeId: node.id,
    relativePath: writeRelativePath,
    operation: "write",
  });
  if (!writeAccessDecision.allowed) {
    return storageResult({ error: storageAccessDeniedCopy(writeAccessDecision.reason) }, 403);
  }

  const fullPath = resolvedPath.path;
  // Verify the file exists
  try {
    await fs.access(fullPath);
  } catch {
    throw new NotFoundError(apiCopy("apiCopy.file.not.found.3521021a"));
  }

  // Prefer remote/relative path basename for format detection; client `name` is fallback only.
  const formatName = path.basename(relativePath) || name;
  const lowerName = formatName.toLowerCase();
  const ext = path.extname(lowerName);
  const auditExtraction = (destinationPath: string, entryCount: number) =>
    auditUserAction(session.userId, "storage.archive_extract", {
      storageNodeId: node.id, archivePath: relativePath, destinationPath, entryCount,
    }, "INFO", node.teamId);

  const extraction = { session, signal, locale, name, node, relativePath, fullPath, formatName, writeRelativePath, auditExtraction };
  try {
    if (ext === ".gz" && !lowerName.endsWith(".tar.gz")) return await extractGzip(extraction);
    if (archiveKindOf(formatName)) return await extractArchiveFolder(extraction);
    return storageResult({ error: apiCopy("apiCopy.archive.unsupportedFormat") }, 400);
  } catch (err) {
    // Typed errors (e.g. the 413 from the gunzip output limiter in extractGzip)
    // already carry the real status and copy — let withApiRoute render
    // them instead of flattening everything into the generic 500.
    if (isAppError(err)) throw err;
    const message = getErrorMessage(err, "Extraction failed");
    return storageResult({ error: apiCopy("apiCopy.extraction.failed.262e39d0", { v0: String(message) }) }, 500);
  }
}

/** What both kinds of extraction work from, once the archive and the folder beside it were admitted. */
type Extraction = {
  session: SessionPayload;
  signal: AbortSignal;
  locale: Awaited<ReturnType<typeof getServerLocale>>;
  /** The name the client showed, for the message. */
  name: string;
  node: Prisma.StorageNodeGetPayload<{ select: { id: true; name: true; driver: true; basePath: true; teamId: true } }>;
  relativePath: string;
  fullPath: string;
  formatName: string;
  writeRelativePath: string;
  auditExtraction: (destinationPath: string, entryCount: number) => Promise<void>;
};

/** A single .gz file decompressed beside itself. */
async function extractGzip({ session, signal, locale, name, node, relativePath, formatName, auditExtraction }: Extraction) {
  const outputName = formatName.replace(/\.gz$/i, "");
  const outputRelativePath = path.posix.join(
    path.posix.dirname(relativePath),
    outputName,
  );
  const outputPath = resolveStoragePathWithinBase(
    node.basePath,
    outputRelativePath,
  );
  if (!outputPath.ok) {
    return storageResult({ error: outputPath.reason }, 400);
  }

  const gzHandle = await openManagedLocalFile(node.basePath, relativePath);
  let unlockJournal: (() => Promise<void>) | undefined;
  let admission: Awaited<ReturnType<typeof lockStorageWriteAccess>> | undefined;
  const staged = path.join(path.dirname(outputPath.path), `.vch-extract-${randomUUID()}.tmp`);
  try {
    unlockJournal = await tryAcquireAdvisoryLock("storage-file-operation", `extract:${node.id}:${relativePath.toLowerCase()}`) ?? undefined;
    if (!unlockJournal) {
      return storageResult({ error: apiCopy("apiCopy.files.op.changed") }, 409);
    }
    const gzStat = await gzHandle.stat({ bigint: true });
    const journal = extractionJournal(node.id, relativePath, `${gzStat.dev}:${gzStat.ino}:${gzStat.size}:${gzStat.ctimeNs}`, session.userId, session.currentTeamId);
    const recovered = await journal.published(path.dirname(outputPath.path));
    const existingOutput = await prisma.fileEntry.findFirst({
      where: {
        storageNodeId: node.id,
        relativePath: outputRelativePath,
        isDeleted: false,
      },
      select: { id: true, size: true, entryType: true },
    });
    if (recovered) {
      admission = await lockStorageWriteAccess({ session, storageNodeId: node.id, relativePath: outputRelativePath, operation: "write" });
      if (!admission.allowed) throw new ForbiddenError(storageAccessDeniedCopy(admission.reason));
      if (!await journal.published(path.dirname(outputPath.path))) throw new Error("Archive output changed: " + outputRelativePath);
      await assertNotRecycled(node.id, outputRelativePath, "write", "LOCAL");
      const size = recovered.members[0]?.size;
      if (size == null || size !== (await fs.lstat(outputPath.path)).size) {
        await journal.clear().catch(() => undefined);
        throw new Error("Archive output changed: " + outputRelativePath);
      }
      if (existingOutput && (existingOutput.entryType !== "FILE" || existingOutput.size !== BigInt(size))) throw new Error("Archive index mismatch at " + outputRelativePath);
      if (!existingOutput) await createFileEntry({ storageNodeId: node.id, name: outputName, entryType: "FILE", mimeType: "application/octet-stream", size, relativePath: outputRelativePath });
      await journal.clear(path.dirname(outputPath.path));
      await auditExtraction(outputRelativePath, 1);
      return storageResult({ message: apiCopy("apiCopy.extracted.to.the.current.directory.please.refresh.the.file.list..1d9a38e3", { v0: name }) });
    }
    if (existingOutput) {
      return storageResult({ error: apiCopy("apiCopy.target.file.already.exists.0c91e640", { v0: String(outputRelativePath) }) }, 409);
    }

    // A file of that name in the recycle bin is not in the way: it steps aside once the output is admitted.
    const recycledOutput = await prisma.fileEntry.findFirst({
      where: { storageNodeId: node.id, relativePath: outputRelativePath, isDeleted: true }, select: { id: true },
    });
    if (!recycledOutput) {
      try {
        await fs.access(outputPath.path);
        return storageResult({ error: apiCopy("apiCopy.target.file.already.exists.0c91e640", { v0: String(outputRelativePath) }) }, 409);
      } catch {
        // Expected: gunzip should create this file.
      }
    }

    // The output is admitted against the grant's per-file limit and quota
    // before a byte is written, like an upload of that size. Its size is
    // counted by decompressing without writing (the gzip trailer names
    // only the last member's size, so a multi-member file was refused);
    // the limiter below then writes exactly that much.
    const limitMessage = t("backend.storageHardening.extract.gzOutputTooLarge", locale);
    const declaredSize = await countGunzipOutput(streamArchiveHandle(gzHandle), MAX_GUNZIP_OUTPUT_BYTES, limitMessage);
    // Pre-flight quota check without holding the lock during decompression,
    // then acquire quota + path overwrite lock on ONE connection before publish.
    const preflight = await assertStorageAccess({
      session, storageNodeId: node.id, relativePath: outputRelativePath,
      operation: "write", writeBytes: declaredSize,
    });
    if (!preflight.allowed) return storageResult({ error: storageAccessDeniedCopy(preflight.reason) }, 403);
    await releaseStorageQuotaGuard(preflight);
    await pipeline(streamArchiveHandle(gzHandle), createGunzip(), new GunzipOutputLimiter(declaredSize, limitMessage),
      createWriteStream(staged, { flags: "wx", mode: 0o600 }), { signal });
    admission = await lockStorageWriteAccess({
      session, storageNodeId: node.id, relativePath: outputRelativePath,
      operation: "write", writeBytes: declaredSize,
    });
    if (!admission.allowed) return storageResult({ error: storageAccessDeniedCopy(admission.reason) }, 403);
    await assertNotRecycled(node.id, outputRelativePath, "create", "LOCAL", undefined, admission.assertHeld);
    // Exact: a file number rounded to a double may be another file's.
    const identity = await fs.stat(staged, { bigint: true });
    const size = Number(identity.size);
    await journal.prepare(outputName, [{ relativePath: outputRelativePath, size }], staged);
    try {
      await publishLocalFile(staged, outputPath.path, outputRelativePath);
    } catch (error) {
      await journal.clear().catch(() => undefined);
      throw error;
    }
    try {
      await createFileEntry({
        storageNodeId: node.id, name: outputName, entryType: "FILE", mimeType: "application/octet-stream",
        size, relativePath: outputRelativePath,
      });
    } catch (error) {
      const indexed = await prisma.fileEntry.findFirst({
        where: { storageNodeId: node.id, relativePath: outputRelativePath }, select: { id: true },
      });
      const current = await fs.lstat(outputPath.path, { bigint: true });
      if (!indexed && current.dev === identity.dev && current.ino === identity.ino) {
        await fs.unlink(outputPath.path);
        await journal.clear();
      }
      throw error;
    }
    await journal.clear();
    await auditExtraction(outputRelativePath, 1);
  } finally {
    await gzHandle.close().catch(() => undefined);
    await fs.rm(staged, { force: true }).catch(() => undefined);
    try { await releaseStorageQuotaGuard(admission); } finally { await unlockJournal?.(); }
  }
  return storageResult({
    message: apiCopy("apiCopy.extracted.to.the.current.directory.please.refresh.the.file.list..1d9a38e3", { v0: String(name) }),
  });
}

/** A ZIP or tar archive unpacked into a new folder beside it. */
async function extractArchiveFolder({ session, signal, locale, relativePath, node, writeRelativePath, fullPath, formatName, auditExtraction }: Extraction) {
  // ZIP and tar are read in-process and written as plain files and
  // folders only (links and devices are skipped), into a new folder
  // beside the archive; see lib/storage/archive-extract.ts.
  const kind = archiveKindOf(formatName)!;
  const parentRelative = writeRelativePath === "." ? "" : writeRelativePath;
  const parentDir = path.dirname(fullPath);
  const asValidation = (error: unknown): never => {
    if (error instanceof ArchiveExtractError) throw new ValidationError(archiveErrorCopy(error));
    throw error;
  };
  const archiveHandle = await openManagedLocalFile(node.basePath, relativePath);
  let admission: Awaited<ReturnType<typeof assertStorageAccess>> | undefined;
  let unlock: (() => Promise<void>) | undefined;
  try {
    unlock = await tryAcquireAdvisoryLock("storage-file-operation", `extract:${node.id}:${relativePath.toLowerCase()}`) ?? undefined;
    if (!unlock) {
      return storageResult({ error: apiCopy("apiCopy.files.op.changed") }, 409);
    }
    const st = await archiveHandle.stat({ bigint: true });
    const journal = extractionJournal(node.id, relativePath, `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}`, session.userId, session.currentTeamId);
    const recovered = await journal.published(parentDir);
    const plan = await planExtraction(archiveHandle, kind, signal).catch(asValidation);
    // Pre-flight capacity check before writing extracted files to staging.
    const preflightFolder = path.posix.join(parentRelative, formatName.replace(/\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2|txz|zip|tar)$/i, "") || "extracted");
    if (!recovered) {
      const preflight = await assertStorageAccess({
        session, storageNodeId: node.id, relativePath: preflightFolder, operation: "write",
        writeBytes: plan.totalBytes, largestFileBytes: plan.largestFileBytes,
      });
      if (!preflight.allowed) throw new ForbiddenError(storageAccessDeniedCopy(preflight.reason));
      await releaseStorageQuotaGuard(preflight);
    }
    const admit = async (folderName: string, members: { relativePath: string; size: number | null }[]) => {
        const folder = path.posix.join(parentRelative, folderName);
        await assertNotRecycled(node.id, folder, "write", node.driver);
        await releaseStorageQuotaGuard(admission);
        admission = await assertStorageAccess({
          session, storageNodeId: node.id, relativePath: folder, operation: "write",
          ...(recovered ? {} : { writeBytes: plan.totalBytes, largestFileBytes: plan.largestFileBytes }), writeMembers: members,
        });
        if (!admission.allowed) throw new ForbiddenError(storageAccessDeniedCopy(admission.reason));
    };
    if (recovered) await admit(recovered.folderName, recovered.members);
    const result = recovered ? { ...plan, ...recovered, createdDirectories: recovered.members.filter(m => m.size === null).map(m => path.join(node.basePath, m.relativePath)) }
      : await extractArchive({
        filePath: archiveHandle, kind, archiveName: formatName, parentDir, parentRelativePath: parentRelative, plan, signal,
        beforePublish: async (folderName, members, source) => {
          await admit(folderName, members);
          await journal.prepare(folderName, members, source);
        },
        onCollision: source => fs.unlink(path.join(source, journal.marker)),
      }).catch(async (error): Promise<never> => {
        if (!(await journal.published(parentDir).catch(() => null))) {
          await journal.clear().catch(() => undefined);
        }
        return asValidation(error);
      });
    // Index the new folder and everything under it, so listings and
    // search show the files without visiting each folder first.
    const folder = path.posix.join(parentRelative, result.folderName);
    const directories = [parentRelative, ...result.createdDirectories.map(directory =>
      path.posix.join(parentRelative, path.relative(parentDir, directory).split(path.sep).join("/")))];
    try {
      if (!await journal.published(parentDir)) throw new Error("Archive output changed: " + folder);
      for (const directory of directories) {
        const sync = await syncLocalDirectoryEntries({ node, relativePath: directory || undefined });
        if (sync.errors.length) throw new Error(sync.errors.join("; "));
      }
      // A sync can legitimately skip an existing tombstone or lose an insert race. Check each
      // published member before reporting success, including implicit directory entries.
      for (let offset = 0; offset < result.members.length; offset += 500) {
        const members = result.members.slice(offset, offset + 500);
        const rows = await prisma.fileEntry.findMany({
          where: { storageNodeId: node.id, isDeleted: false, relativePath: { in: members.map(member => member.relativePath) } },
          select: { relativePath: true, entryType: true, size: true },
        });
        const indexed = new Map(rows.map(row => [row.relativePath, row]));
        for (const member of members) {
          const row = indexed.get(member.relativePath);
          const matches = member.size === null ? row?.entryType === "DIRECTORY"
            : row?.entryType === "FILE" && row.size === BigInt(member.size);
          if (!matches) throw new Error("Archive index mismatch at " + member.relativePath);
        }
      }
    } catch (error) {
      createLogger("storage:extract").error("Published archive requires index reconciliation", { storageNodeId: node.id, folder, error });
      return storageResult({
        error: t("storagePage.action.indexWriteFailed", locale), folder, indexStatus: "reconciliation_required",
      }, 500);
    }
    await journal.clear(parentDir);
    await auditExtraction(folder, result.members.length);
    return storageResult({
      message: result.skipped
        ? apiCopy("apiCopy.archive.extractedSkipped", { v0: result.files, v1: result.folderName, v2: result.skipped })
        : apiCopy("apiCopy.archive.extracted", { v0: result.files, v1: result.folderName }),
      folder: path.posix.join(parentRelative, result.folderName),
      files: result.files,
      directories: result.createdDirectories.length,
      skipped: result.skipped,
    });
  } finally {
    await archiveHandle.close().catch(() => undefined);
    try { await releaseStorageQuotaGuard(admission); } finally { await unlock?.(); }
  }
}
