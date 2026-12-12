import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { noRecycledAncestorSql } from "@/lib/storage/archive-access";
import { findStorageDriverCapabilities, storageDirectoryListing } from "@/lib/storage/drivers/capabilities";
import { syncLocalDirectoryEntries } from "@/lib/storage/local-sync";
import { hasCaseInsensitiveLocalPaths, isWindowsStorageBasePath } from "@/lib/storage/path-utils";
import { syncSftpDirectoryEntries } from "@/lib/storage/sftp-sync";
import { usesWindowsOpenSsh, type StorageSshCredentialNode } from "@/lib/storage/ssh-credentials";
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

async function refreshShareDirectoryIndex(share: DirectoryShareForList) {
  assertUnlockedDirectoryShare(share);
  if (share.entryType !== "DIRECTORY") return;
  const listing = storageDirectoryListing(share.storageNode?.driver ?? "");
  if (listing === "filesystem") {
    // Use the file manager’s index writer so share requests preserve MIME types and timestamps.
    if (share.storageNode?.basePath) {
      await syncLocalDirectoryEntries({
        node: { id: share.storageNodeId, driver: "LOCAL", basePath: share.storageNode.basePath },
        relativePath: share.path,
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
    await syncSftpDirectoryEntries({ node, remotePath: share.path, recursive: false, maxDepth: 1 });
  } else if (currentListing === "remote-client") {
    const { syncWebDavDirectoryEntries } = await import("@/lib/storage/webdav-sync");
    const result = await syncWebDavDirectoryEntries({ node: { ...node, expectedRoot: share.agentRootIdentity ?? undefined }, relativePath: share.path });
    if (result.errors.length) throw new ValidationError(result.errors[0]);
  }
}

function activeDirectoryShare(share: DirectoryShareForList) {
  return {
    ...(share.id ? { shareLinks: { some: { id: share.id, path: share.path, revokedAt: null } } } : {}),
    ...(share.agentRootIdentity ? { agentFileShare: { rootIdentity: share.agentRootIdentity } } : {}),
  };
}

export async function listShareDirectoryFiles(share: DirectoryShareForList) {
  assertUnlockedDirectoryShare(share);
  if (share.entryType !== "DIRECTORY") return [];
  await refreshShareDirectoryIndex(share);
  const prefix = share.path.replace(/^\/+|\/+$/g, "");
  const insensitive = share.storageNode?.driver && shareIgnoresCase({ ...share.storageNode, driver: share.storageNode.driver });
  // Filter before the landing page limit. Legacy active children of a recycled directory stay hidden.
  return prisma.$queryRaw<Array<{ id: string; name: string; relativePath: string; size: bigint | null; mimeType: string | null; updatedAt: Date }>>(Prisma.sql`
    SELECT e.id, e.name, e."relativePath", e.size, e."mimeType", e."updatedAt" FROM file_entries e
    WHERE e."storageNodeId" = ${share.storageNodeId} AND e."entryType" = 'FILE' AND NOT e."isDeleted"
      AND ${insensitive
        ? Prisma.sql`(lower(e."relativePath") = ${prefix.toLowerCase()} OR starts_with(lower(e."relativePath"), ${prefix.toLowerCase() + "/"}))`
        : Prisma.sql`(e."relativePath" = ${prefix} OR starts_with(e."relativePath", ${prefix + "/"}))`}
      AND ${noRecycledAncestorSql}
      AND ${insensitive ? Prisma.sql`lower(e."relativePath")` : Prisma.sql`e."relativePath"`} !~ ${storageStagingPathRegex}
      ${insensitive ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM file_entries bin WHERE bin."storageNodeId" = e."storageNodeId" AND bin."isDeleted"
        AND (lower(e."relativePath") = lower(bin."relativePath") OR starts_with(lower(e."relativePath"), lower(bin."relativePath") || '/')))` : Prisma.empty}
      ${share.id ? Prisma.sql`AND EXISTS (SELECT 1 FROM share_links s WHERE s.id = ${share.id}
        AND s."storageNodeId" = e."storageNodeId" AND s.path = ${share.path} AND s."revokedAt" IS NULL
        AND (s."expiresAt" IS NULL OR s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))` : Prisma.empty}
      ${share.agentRootIdentity ? Prisma.sql`AND EXISTS (SELECT 1 FROM agent_file_shares a
        WHERE a."storageNodeId" = e."storageNodeId" AND a."rootIdentity" = ${share.agentRootIdentity})` : Prisma.empty}
    ORDER BY e."relativePath" LIMIT ${SHARE_DIRECTORY_LIST_LIMIT + 1}
  `);
}

/** Files a directory share lists; the page shows a notice beyond this many. */
export const SHARE_DIRECTORY_LIST_LIMIT = 1000;
