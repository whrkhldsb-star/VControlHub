import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import {
  assertNotRecycled,
  assertStorageAccess,
  normalizeStorageRelativePath,
  respondWithStorageThumbnail,
  storageAccessDeniedCopy,
  toClientStorageError,
} from "@/lib/storage";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { apiError } from "@/lib/http/api-error";
import type { SessionPayload } from "@/lib/auth/session";

/** Same node fields as the media library's stream select: the SFTP read needs them all. */
const THUMBNAIL_NODE_SELECT = {
  id: true,
  driver: true,
  basePath: true,
  serverId: true,
  teamId: true,
  hostKeySha256: true,
  host: true,
  port: true,
  username: true,
  server: { select: { ...SSH_CONNECTION_SERVER_SELECT, name: true } },
} as const;

export async function getFileThumbnail(session: SessionPayload, id: string, signal?: AbortSignal) {
  const locale = await getServerLocale();
  const entry = await prisma.fileEntry.findFirst({
    where: { id, isDeleted: false, entryType: "FILE", storageNode: activeCustomerTeamWhere(session) },
    select: {
      id: true,
      mimeType: true,
      relativePath: true,
      updatedAt: true,
      storageNode: { select: THUMBNAIL_NODE_SELECT },
    },
  });
  if (!entry) {
    return apiError({ code: "NOT_FOUND", message: apiCopy("apiCopy.file.not.found.3521021a"), status: 404 });
  }
  const relativePath = normalizeStorageRelativePath(entry.relativePath);
  if (!relativePath.ok) {
    return NextResponse.json(
      toClientStorageError(apiCopy("apiCopy.requested.path.exceeds.storage.node.root.directory.d786fee2")),
      { status: 400 },
    );
  }
  const access = await assertStorageAccess({
    session,
    storageNodeId: entry.storageNode.id,
    relativePath: relativePath.path,
    operation: "read",
  });
  if (!access.allowed) {
    return apiError({ code: "FORBIDDEN", message: storageAccessDeniedCopy(access.reason, locale), status: 403 });
  }
  await assertNotRecycled(entry.storageNode.id, relativePath.path, "read");
  if (!(entry.mimeType ?? "").toLowerCase().startsWith("image/")) {
    return apiError({
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: apiCopy("apiCopy.this.file.type.does.not.support.thumbnails.4b8e2d91"),
      status: 415,
    });
  }
  return respondWithStorageThumbnail({
    signal,
    id: entry.id,
    updatedAt: entry.updatedAt,
    relativePath: relativePath.path,
    node: entry.storageNode,
    placeholder: false,
  });
}
