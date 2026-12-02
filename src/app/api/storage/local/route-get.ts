import { assertNotRecycled } from "@/lib/storage/archive-access";

import { NextResponse } from "next/server";

import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { guessContentType } from "@/lib/http/mime-types";
import type { Locale } from "@/lib/i18n/translations";
import { t } from "@/lib/i18n/translations";
import { logError } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { openManagedLocalFile } from "@/lib/storage/open-local-file";
import { normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { contentDownloadQuerySchema } from "@/lib/storage/schema";
import { parseStorageRange, storageStreamResponse } from "@/lib/storage/streaming";
import { parseSearchParams } from "@/lib/http/parse-search-params";

export async function handleLocalStorageGet(
  request: Request,
  session: SessionPayload,
  locale: Locale,
) {
  const { path: relativePath, nodeId: storageNodeId, download } = parseSearchParams(
    request,
    contentDownloadQuerySchema,
  );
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
  let handle: Awaited<ReturnType<typeof openManagedLocalFile>>;
  try {
    handle = await openManagedLocalFile(
      entry.storageNode.basePath,
      normalizedDownloadPath.path,
    );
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
    logError("[/api/storage/local] download error:", error);
    return NextResponse.json({ error: t("api.storage.fileUnavailable", locale) }, { status: 404 });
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
    const stream = handle.createReadStream(streamOptions);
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
    logError("[/api/storage/local] download error:", downloadError);
    return NextResponse.json({ error: t("api.storage.fileUnavailable", locale) }, { status: 404 });
  } finally {
    if (!handedOff) await handle.close().catch(() => undefined);
  }
}
