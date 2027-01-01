import { assertNotRecycled } from "@/lib/storage/archive-access";
import { NextResponse } from "next/server";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { guessContentType } from "@/lib/http/mime-types";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { systemRefusal } from "@/lib/i18n/system-refusal";
import { logError } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { openManagedLocalFile } from "@/lib/storage/open-local-file";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import type { contentDownloadQuerySchema } from "@/lib/storage/schema";
import { parseStorageRange, storageStreamResponse } from "@/lib/storage/streaming";
import { serveVideoQuality } from "./video-quality";
import type { z } from "zod";

/** The server's own disk refused, and this says why; anything else reads as a file that is gone. */
function unavailable(error: unknown, locale: Locale) {
  logError("[/api/storage/local] download error:", error);
  const refusal = systemRefusal(error, locale);
  return NextResponse.json({ error: refusal ?? t("api.storage.fileUnavailable", locale) }, { status: refusal ? 422 : 404 });
}

export async function downloadLocalFile(
  session: SessionPayload,
  query: z.infer<typeof contentDownloadQuerySchema>,
  request: Request,
  locale: Locale,
) {
  const { path: relativePath, nodeId: storageNodeId, download } = query;
  if (!relativePath) throw new ValidationError(t("api.storage.missingPath", locale));
  if (!storageNodeId) throw new ValidationError(t("api.storage.missingNodeId", locale));
  const normalizedDownloadPath = normalizeStorageRelativePath(relativePath);
  if (!normalizedDownloadPath.ok) {
    return NextResponse.json({ error: normalizedDownloadPath.reason }, { status: 400 });
  }
  const entry = await prisma.fileEntry.findFirst({
    where: {
      relativePath: normalizedDownloadPath.path,
      isDeleted: false,
      storageNodeId,
      // An archived customer's files are not served, even to an administrator
      // viewing all customers, until the customer is restored.
      storageNode: { driver: "LOCAL", ...activeCustomerTeamWhere(session) },
    },
    include: {
      storageNode: {
        select: { id: true, name: true, basePath: true, driver: true, teamId: true },
      },
    },
  });
  if (!entry) {
    return NextResponse.json({ error: t("api.storage.localEntryNotFound", locale) }, { status: 404 });
  }
  const accessDecision = await assertStorageAccess({
    session,
    storageNodeId: entry.storageNode.id,
    relativePath: entry.relativePath,
    operation: "read",
  });
  if (!accessDecision.allowed) {
    return NextResponse.json(
      { error: storageAccessDeniedCopy(accessDecision.reason, locale) },
      { status: 403 },
    );
  }
  await assertNotRecycled(storageNodeId, entry.relativePath, "read", "LOCAL");
  return serveVideoQuality(request, sourceRequest =>
    openLocalDownload(sourceRequest, entry, normalizedDownloadPath.path, download, locale));
}

async function openLocalDownload(
  request: Request,
  entry: { name: string; mimeType: string | null; storageNode: { basePath: string } },
  relativePath: string,
  download: boolean,
  locale: Locale,
) {
  request.signal.throwIfAborted();
  let handle: Awaited<ReturnType<typeof openManagedLocalFile>>;
  try {
    handle = await openManagedLocalFile(entry.storageNode.basePath, relativePath);
  } catch (error) {
    if (error instanceof ValidationError) {
      return NextResponse.json(
        { error: getErrorMessage(error, t("api.storage.invalidPath", locale)) },
        { status: 400 },
      );
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return NextResponse.json(
        { error: t("api.storage.invalidPath", locale) },
        { status: 400 },
      );
    }
    if (code === "EISDIR") {
      return NextResponse.json(
        { error: t("api.storage.notDownloadableFile", locale) },
        { status: 400 },
      );
    }
    return unavailable(error, locale);
  }
  let handedOff = false;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      return NextResponse.json(
        { error: t("api.storage.notDownloadableFile", locale) },
        { status: 400 },
      );
    }
    const range = parseStorageRange(request.headers.get("range"), fileStat.size);
    if (range instanceof Response) return range;
    const streamOptions = range.status === 206 ? { start: range.start, end: range.end } : undefined;
    const stream = handle.createReadStream({ ...streamOptions, signal: request.signal });
    handedOff = true;
    return storageStreamResponse({
      stream,
      range,
      fileName: entry.name,
      fileSize: fileStat.size,
      contentType: guessContentType(entry.name, entry.mimeType),
      download,
    });
  } catch (downloadError) {
    return unavailable(downloadError, locale);
  } finally {
    if (!handedOff) await handle.close().catch(() => undefined);
  }
}
