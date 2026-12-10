import { apiCopy } from "@/lib/i18n/api-copy";
import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import {
  normalizeStorageRelativePath,
  resolveStoragePathWithinBase,
  sanitizeArchiveEntries,
} from "@/lib/storage/path-utils";
import { withApiRoute } from "@/lib/http/api-guard";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { archiveListQuerySchema } from "@/lib/files/schema";
import { ArchiveExtractError, archiveKindOf, listArchive } from "@/lib/storage/archive-extract";
import { ExternalArchiveError, listExternalArchive } from "@/lib/storage/archive-external-list";
import { openManagedLocalFile, pinWindowsArchivePath } from "@/lib/storage/open-local-file";

import { AppError, NotFoundError, ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { archiveErrorCopy, externalArchiveErrorCopy } from "@/lib/storage/archive-error-copy";
import { t as serviceTranslate } from "@/lib/i18n/service-translations";

export const dynamic = "force-dynamic";

type ArchiveEntry = {
  name: string;
  size: number;
  isDirectory: boolean;
  modified?: string;
};

export async function GET(request: NextRequest) {
  return withApiRoute(
    request,
    { permission: "storage:read", errorMessage: apiCopy("apiCopy.failed.to.read.archive.27c0af4a") },
    async ({ session }) => {
      const { nodeId, relativePath: rawRelativePath, name } = parseSearchParams(
        request,
        archiveListQuerySchema,
      );
      if (!rawRelativePath) {
        throw new ValidationError(apiCopy("apiCopy.missing.file.path.76fdb830"));
      }
      const normalized = normalizeStorageRelativePath(rawRelativePath);
      if (!normalized.ok) throw new ValidationError(normalized.reason);
      const relativePath = normalized.path;

      const node = await prisma.storageNode.findFirst({
        where: { id: nodeId, ...teamWhere(session) },
        select: { id: true, name: true, driver: true, basePath: true },
      });
      if (!node) {
        throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
      }
      if (node.driver !== "LOCAL") {
        // Said in words the page can show, with a flag it can act on: download instead (S3-P2-4).
        return NextResponse.json(
          { error: serviceTranslate("backend.storageHardening.archive.remoteListingUnsupported"), code: "BAD_REQUEST", remoteArchive: true },
          { status: 400 },
        );
      }

      const resolvedPath = resolveStoragePathWithinBase(
        node.basePath,
        relativePath,
      );
      if (!resolvedPath.ok) {
        return NextResponse.json(
          { error: resolvedPath.reason },
          { status: 400 },
        );
      }

      const accessDecision = await assertStorageAccess({
        session,
        storageNodeId: node.id,
        relativePath,
        operation: "read",
      });
      if (!accessDecision.allowed) {
        return NextResponse.json(
          { error: storageAccessDeniedCopy(accessDecision.reason) },
          { status: 403 },
        );
      }

      await assertNotRecycled(node.id, relativePath, "read", node.driver);
      // Prefer on-disk basename for format detection; client `name` is only a fallback.
      const formatName = path.basename(relativePath) || name;

      try {
        const entries = sanitizeArchiveEntries(
          await listArchiveContents(formatName, node.basePath, relativePath, request.signal),
        );
        return NextResponse.json({ entries });
      } catch (err) {
        if (err instanceof ArchiveExtractError) {
          throw new ValidationError(archiveErrorCopy(err));
        }
        // No 7z/unrar on the server, an encrypted file list, a damaged file: said in words, not as a server error.
        if (err instanceof ExternalArchiveError) {
          throw new ValidationError(externalArchiveErrorCopy(err));
        }
        const message = getErrorMessage(err, "Failed to read archive");
        throw new AppError({ code: "INTERNAL_ERROR", message: message, status: 500 });
      }
    },
  );
}

async function listArchiveContents(
  name: string,
  basePath: string,
  relativePath: string,
  signal: AbortSignal,
): Promise<ArchiveEntry[]> {
  const ext = path.extname(name.toLowerCase());

  // ZIP and tar are read in-process: unzip/tar listings vary by build and
  // locale (Ubuntu's unzip dates and GNU tar's escaped Chinese names broke
  // the old parsers), and the Docker image has no unzip at all.
  const kind = archiveKindOf(name);
  if (kind) {
    const handle = await openManagedLocalFile(basePath, relativePath);
    try { return await listArchive(handle, kind, signal); } finally { await handle.close(); }
  }
  if (ext === ".gz") {
    return listGz(name);
  }
  if (ext === ".7z" || ext === ".rar") {
    const external = ext === ".7z" ? "7z" : "rar";
    if (process.platform === "win32") {
      const pinned = await pinWindowsArchivePath(basePath, relativePath, true);
      try { return await listExternalArchive(external, pinned.cwd); } finally { await pinned.close(); }
    }
    const handle = await openManagedLocalFile(basePath, relativePath);
    try { return await listExternalArchive(external, process.platform === "linux" ? "/proc/self/fd/3" : "/dev/fd/3", { fd: handle.fd }); }
    finally { await handle.close(); }
  }
  throw new Error(`Unsupported archive format: ${ext}`);
}

async function listGz(
  originalName: string,
): Promise<ArchiveEntry[]> {
  // .gz (non-tar) — just a single compressed file
  const innerName = originalName.replace(/\.gz$/, "");
  return [{ name: innerName, size: 0, isDirectory: false }];
}
