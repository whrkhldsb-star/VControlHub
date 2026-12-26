import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { readPageCursor } from "@/lib/http/page-cursor";
import { t } from "@/lib/i18n/service-translations";
import { noRecycledAncestorSql } from "@/lib/storage/archive-access";
import { findStorageDriverCapabilities, storageDirectoryListing } from "@/lib/storage/drivers/capabilities";
import { syncLocalDirectoryEntries } from "@/lib/storage/local-sync";
import { hasCaseInsensitiveLocalPaths, isWindowsStorageBasePath, normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { syncSftpDirectoryEntries } from "@/lib/storage/sftp-sync";
import { usesWindowsOpenSsh, type StorageSshCredentialNode } from "@/lib/ssh/sftp-credentials";
import { isStorageStagingPath, storageStagingPathRegex } from "@/lib/storage/staging-paths";

export const SHARE_STORAGE_NODE_INCLUDE = {
  storageNode: {
    include: {
      agentFileShare: { select: { rootIdentity: true } },
      server: {
        include: { sshKey: true },
      },
    },
  },
} as const;

export function shareIgnoresCase(node: { driver: string; basePath?: string | null } & Partial<StorageSshCredentialNode>) {
  return hasCaseInsensitiveLocalPaths(node.driver) || (findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh" && (
    node.server?.operatingSystem === "WINDOWS"
    || Boolean(node.basePath && isWindowsStorageBasePath(node.basePath))
    || (Boolean(node.server) && usesWindowsOpenSsh({ host: node.host ?? null, hostKeySha256: node.hostKeySha256 ?? null, server: node.server ?? null }))
  ));
}

export async function assertShareTargetNotDeleted(
  storageNodeId: string,
  relativePath: string,
  driver: string, windowsRemote = false,
): Promise<void> {
  // The file itself or any folder above it may be in the trash: the bytes of a trashed folder's files stay on disk.
  const segments = typeof relativePath === "string" ? relativePath.split("/").filter(Boolean) : [];
  const path = segments.join("/");
  const caseInsensitive = windowsRemote || hasCaseInsensitiveLocalPaths(driver);
  if (isStorageStagingPath(caseInsensitive ? path.toLowerCase() : path)) {
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
  const paths = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  const trashed = await prisma.fileEntry.findFirst({
    where: { storageNodeId, relativePath: { in: paths.length ? paths : [relativePath], ...(caseInsensitive ? { mode: "insensitive" } : {}) }, isDeleted: true },
    select: { id: true },
  });
  if (trashed) {
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
}

export async function assertShareStillAt(id: string, storageNodeId: string, path: string) {
  const [active] = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM share_links
    WHERE id = ${id} AND "storageNodeId" = ${storageNodeId} AND path = ${path}
      AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))`;
  if (!active) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
}

export function shareRoot(node: { driver: string; agentFileShare?: { rootIdentity: string | null } | null }) {
  if (findStorageDriverCapabilities(node.driver)?.serverBinding !== "file-share") return null;
  const identity = node.agentFileShare?.rootIdentity;
  if (!identity?.startsWith("v2:")) throw new ValidationError(t("backend.fileAgent.unavailable"));
  return identity;
}

type DirectoryShareForList = {
  id?: string;
  entryType: string;
  path: string;
  storageNodeId: string;
  agentRootIdentity?: string | null;
  storageNode?: ({ basePath?: string; driver?: string } & Partial<StorageSshCredentialNode>) | null;
  locked?: boolean;
  hasPassword?: boolean;
};

function assertUnlockedDirectoryShare(share: DirectoryShareForList): asserts share is DirectoryShareForList & {
  locked?: false;
  storageNodeId: string;
} {
  if (share.locked || (share.hasPassword && share.path === "")) {
    throw new ForbiddenError(t("backend.shareLink.passwordRequired"));
  }
  if (!share.storageNodeId) {
    throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  }
}

async function refreshShareDirectoryIndex(share: DirectoryShareForList, relativePath: string) {
  const listing = storageDirectoryListing(share.storageNode?.driver ?? "");
  if (listing === "filesystem") {
    // Use the file manager’s index writer so share requests preserve MIME types and timestamps.
    if (share.storageNode?.basePath) {
      await syncLocalDirectoryEntries({
        node: { id: share.storageNodeId, driver: "LOCAL", basePath: share.storageNode.basePath },
        relativePath,
      });
    }
    return;
  }
  if (!listing) return;
  const node = await prisma.storageNode.findUnique({
    where: { id: share.storageNodeId, ...activeDirectoryShare(share) },
    include: SHARE_STORAGE_NODE_INCLUDE.storageNode.include,
  });
  if (!node) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  const currentListing = storageDirectoryListing(node.driver);
  if (currentListing === "sftp") {
    await syncSftpDirectoryEntries({ node, remotePath: relativePath, recursive: false, maxDepth: 1 });
  } else if (currentListing === "remote-client") {
    const { syncWebDavDirectoryEntries } = await import("@/lib/storage/webdav-sync");
    const result = await syncWebDavDirectoryEntries({ node: { ...node, expectedRoot: share.agentRootIdentity ?? undefined }, relativePath });
    if (result.errors.length) throw new ValidationError(result.errors[0]);
  }
}

function activeDirectoryShare(share: DirectoryShareForList) {
  return {
    ...(share.id ? { shareLinks: { some: { id: share.id, path: share.path, revokedAt: null } } } : {}),
    ...(share.agentRootIdentity ? { agentFileShare: { rootIdentity: share.agentRootIdentity } } : {}),
  };
}

const directoryCursor = z.object({ name: z.string().max(4096), id: z.string().min(1).max(256) });
type DirectoryQuery = { folder: string; after?: string } | { countedPaths: string[] };
type DirectoryEntry = {
  id: string;
  name: string;
  entryType: "FILE" | "DIRECTORY";
  relativePath: string;
  size: bigint | null;
  mimeType: string | null;
  updatedAt: Date;
};

async function listingPath(share: DirectoryShareForList, folder: string, insensitive: boolean) {
  const root = share.path.replace(/^\/+|\/+$/g, "");
  if (!folder) return root;
  const child = root + "/" + folder;
  const normalized = normalizeStorageRelativePath(child);
  if (!normalized.ok || normalized.path !== child) throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  await assertShareTargetNotDeleted(share.storageNodeId, child, share.storageNode?.driver ?? "", insensitive);
  const directory = await prisma.fileEntry.findFirst({
    where: {
      storageNodeId: share.storageNodeId, entryType: "DIRECTORY", isDeleted: false,
      relativePath: insensitive ? { in: [child], mode: "insensitive" } : child,
    },
    select: { id: true },
  });
  if (!directory) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  // As in shareRequestTarget, always open the spelling of the root that was granted.
  return child;
}

/** Browse one level at a time. The flat listing is also used to resume counted downloads across folders. */
export async function listShareDirectoryFiles(share: DirectoryShareForList, query?: DirectoryQuery) {
  assertUnlockedDirectoryShare(share);
  if (share.entryType !== "DIRECTORY") return [];
  const browse = query && "folder" in query ? query : undefined;
  const counted = query && "countedPaths" in query ? query.countedPaths : undefined;
  if (counted?.length === 0) return [];
  const cursor = readPageCursor(browse?.after, directoryCursor);
  const insensitive = share.storageNode?.driver ? shareIgnoresCase({ ...share.storageNode, driver: share.storageNode.driver }) : false;
  const prefix = await listingPath(share, browse?.folder ?? "", insensitive);
  await refreshShareDirectoryIndex(share, prefix);
  const path = insensitive ? Prisma.sql`lower(e."relativePath")` : Prisma.sql`e."relativePath"`;
  const start = (insensitive ? prefix.toLowerCase() : prefix) + "/";
  // Counted paths use the granted root's spelling and the child's original spelling.
  const listedPath = counted && insensitive
    ? Prisma.sql`${prefix} || substr(e."relativePath", length(${prefix}) + 1)`
    : Prisma.sql`e."relativePath"`;
  // Match download-ticket's viewPassPath before LIMIT so a counted file on a later page stays accessible.
  const covered = counted ? Prisma.sql`
    AND left(translate(encode(sha256(convert_to(${listedPath}, 'UTF8')), 'base64'), '+/', '-_'), 22)
      IN (${Prisma.join(counted)})` : Prisma.empty;
  // Filter before the landing page limit. Legacy active children of a recycled directory stay hidden.
  return prisma.$queryRaw<DirectoryEntry[]>(Prisma.sql`
    SELECT e.id, e.name, e."entryType", ${listedPath} AS "relativePath", e.size, e."mimeType", e."updatedAt" FROM file_entries e
    WHERE e."storageNodeId" = ${share.storageNodeId} AND NOT e."isDeleted"
      AND starts_with(${path}, ${start})
      AND ${browse
        ? Prisma.sql`strpos(substr(${path}, length(${start}) + 1), '/') = 0`
        : Prisma.sql`e."entryType" = 'FILE'`}
      ${covered}
      ${cursor ? Prisma.sql`AND (e.name COLLATE "C", e.id) > (${cursor.name}, ${cursor.id})` : Prisma.empty}
      AND ${noRecycledAncestorSql}
      AND ${path} !~ ${storageStagingPathRegex}
      ${insensitive ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM file_entries bin WHERE bin."storageNodeId" = e."storageNodeId" AND bin."isDeleted"
        AND (lower(e."relativePath") = lower(bin."relativePath") OR starts_with(lower(e."relativePath"), lower(bin."relativePath") || '/')))` : Prisma.empty}
      ${share.id ? Prisma.sql`AND EXISTS (SELECT 1 FROM share_links s WHERE s.id = ${share.id}
        AND s."storageNodeId" = e."storageNodeId" AND s.path = ${share.path} AND s."revokedAt" IS NULL
        AND (s."expiresAt" IS NULL OR s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))` : Prisma.empty}
      ${share.agentRootIdentity ? Prisma.sql`AND EXISTS (SELECT 1 FROM agent_file_shares a
        WHERE a."storageNodeId" = e."storageNodeId" AND a."rootIdentity" = ${share.agentRootIdentity})` : Prisma.empty}
    ORDER BY ${browse ? Prisma.sql`e.name COLLATE "C", e.id` : Prisma.sql`e."relativePath"`}
    LIMIT ${SHARE_DIRECTORY_LIST_LIMIT + 1}
  `);
}

/** One extra row determines whether the current folder has a next page. */
export const SHARE_DIRECTORY_LIST_LIMIT = 1000;
