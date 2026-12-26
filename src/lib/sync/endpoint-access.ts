import { apiCopy } from "@/lib/i18n/api-copy";
import posixPath from "node:path/posix";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { prisma } from "@/lib/db";
import { getPermissionsFromRoles, type Permission } from "@/lib/auth/rbac";
import { serverTeamWhere, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import {
  assertNotRecycled,
  assertStorageAccess,
  expandStorageBasePath,
  isCaseInsensitiveStorageNode,
  resolveStorageRemotePath,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { sshBoundDrivers } from "@/lib/storage/client";
import { atSyncEndpoint } from "./endpoint-failure";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { effectiveDeleteOrphans, isProtectedDeleteTarget, syncEndpointsOverlap } from "./bidirectional";
import { t } from "@/lib/i18n/service-translations";

/** The caller's scope and, when known, its effective permissions (an identity template or API token may grant fewer than its roles). */
export type SyncSessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & { permissions?: Permission[] };

export type SyncJobInput = {
  name: string;
  sourceServerId: string;
  sourcePath: string;
  targetServerId: string;
  targetPath: string;
  syncType?: "MIRROR" | "BACKUP" | "INCREMENTAL" | "BIDIRECTIONAL";
  schedule?: string;
  deleteOrphans?: boolean;
  compress?: boolean;
  createdBy?: string;
  session?: SyncSessionScope;
};

export function assertDisjointSyncEndpoints(input: Pick<SyncJobInput, "sourceServerId" | "targetServerId" | "sourcePath" | "targetPath">) {
  if (syncEndpointsOverlap(input)) {
    throw new ValidationError(t("backend.sync.sourceAndTargetEndpointsMustDiffer"));
  }
}

/**
 * Ensure source/target servers are visible under the caller's activeCustomerTeamWhere.
 * Prevents storage:write users from stamping foreign VPS into a SyncJob
 * (and later rsyncing their files) after Server list/CRUD became team-scoped.
 */
export async function assertSyncServersInScope(
  serverIds: string[],
  session?: SyncSessionScope | null,
): Promise<void> {
  const unique = Array.from(new Set(serverIds.filter(Boolean)));
  if (unique.length === 0) {
    throw new ValidationError(t("backend.sync.sourceAndTargetServersAreRequired"));
  }
  const scope = session ? serverTeamWhere(session, "connect") : {};
  const servers = await prisma.server.findMany({
    where: { id: { in: unique }, ...scope },
    select: { id: true, operatingSystem: true },
  });
  if (servers.some(server => server.operatingSystem === "WINDOWS")) throw new ValidationError(t("backend.server.linuxOnly"));
  if (servers.length !== unique.length) {
    throw new ValidationError(
      apiCopy("apiCopy.one.or.more.source.target.servers.were.not.found.or.are.outside..cf44bdaa"),
    );
  }
}

/** Whether `path` (absolute) is `root` or lies below it; a relative path is resolved by the SSH user's shell, so it is never provably inside. */
export function syncPathWithinRoot(path: string, root: string): boolean {
  if (!path.startsWith("/")) return false;
  const normalizedRoot = posixPath.normalize(root).replace(/\/+$/, "") || "/";
  const normalizedPath = posixPath.normalize(path).replace(/\/+$/, "") || "/";
  if (normalizedRoot === "/") return true;
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

/**
 * A sync job reads and writes as the server's SSH user, anywhere on the machine — the reach of a terminal. A caller
 * who may not open a terminal there (no `server:ssh`) is therefore confined to the server's storage root, where
 * `storage:write` already lets it read and write through the file pages; a server without a storage node has no such
 * root to confine it to.
 */
type SyncReachEndpoint = {
  serverId: string;
  path: string;
  unmeteredTreeWrite?: boolean;
  operations: Array<"read" | "write" | "delete">;
  /** Snapshot the runner will actually use for rsync and for credential cleanup. */
  server?: { host: string; port: number; username: string; hostKeySha256: string | null };
};

async function assertSyncTreeAvailable(
  node: { id: string; driver: string; basePath: string; server: { operatingSystem: string } | null },
  relativePath: string,
  write: boolean,
) {
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(node.id, relativePath, write ? "write" : "read", node.driver, caseInsensitive);
  const deleted = await prisma.fileEntry.findFirst({
    where: { storageNodeId: node.id, isDeleted: true,
      ...(relativePath ? { relativePath: { startsWith: escapeLikeLiteral(`${relativePath}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) } } : {}) },
    select: { id: true },
  });
  if (deleted) throw new ForbiddenError(t("backend.webdav.destinationHeldByRecycleBin", { path: `/${relativePath}` }));
}

/**
 * Return the canonical paths used by a storage-confined transfer, in endpoint order.
 *
 * `authorizeOnly` checks just the caller's rights (storage root confinement and the
 * per-operation path grants) without probing the remote paths or the recycle bin —
 * for managing an existing job (edit metadata, delete, pre-claim of a manual run).
 */
export async function assertSyncEndpointsWithinReach(
  endpoints: SyncReachEndpoint[],
  session: SyncSessionScope | null | undefined,
  options: { authorizeOnly?: boolean } = {},
): Promise<Awaited<ReturnType<typeof resolveStorageRemotePath>>[] | undefined> {
  if (!session) return;
  const permissions = session.permissions ?? getPermissionsFromRoles(session.roles);
  const confined = !permissions.includes("server:ssh");
  if (options.authorizeOnly && !confined) return;
  const nodes = await prisma.storageNode.findMany({
    where: { driver: { in: sshBoundDrivers }, serverId: { in: Array.from(new Set(endpoints.map((endpoint) => endpoint.serverId))) }, ...activeCustomerTeamWhere(session) },
    select: { id: true, driver: true, serverId: true, basePath: true, teamId: true, host: true, port: true, username: true, hostKeySha256: true,
      server: { select: { ...SSH_CONNECTION_SERVER_SELECT, name: true } } },
  });
  const paths: Awaited<ReturnType<typeof resolveStorageRemotePath>>[] = [];
  for (const endpoint of endpoints) {
    const node = nodes.find(node => node.serverId === endpoint.serverId);
    const root = node && expandStorageBasePath(node.basePath);
    const inside = root && syncPathWithinRoot(endpoint.path, root);
    if (confined && !inside) {
      throw new ForbiddenError(root
        ? t("backend.sync.endpointOutsideStorageRoot", { path: endpoint.path, root })
        : t("backend.sync.endpointNeedsSshPermission", { path: endpoint.path }));
    }
    if (!node || !root) continue;
    const operations = endpoint.operations;
    const relativePath = inside ? posixPath.relative(root, posixPath.normalize(endpoint.path)) : "";
    if (confined) {
      for (const operation of operations) {
        const access = await assertStorageAccess({ session: { ...session, username: "", mustChangePassword: false }, storageNodeId: node.id, relativePath, operation, ...(endpoint.unmeteredTreeWrite ? { unmeteredTreeWrite: true } : {}) });
        if (!access.allowed) throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
      }
    }
    if (options.authorizeOnly) continue;
    // A shell-capable caller can name a parent of an indexed root, which includes its whole recycle bin.
    if (inside || syncPathWithinRoot(root, endpoint.path)) {
      await assertSyncTreeAvailable(node, relativePath, operations.some(operation => operation !== "read"));
    }
    if (confined) {
      const credentials = resolveStorageSshCredentials(node);
      const server = endpoint.server ?? node.server;
      // Sync opens a server-to-server shell and reclaims secrets through the server records. A node
      // with an independent SSH endpoint cannot safely use that transport.
      if (!server || credentials.host !== server.host || credentials.port !== server.port ||
        credentials.username !== server.username || (credentials.hostKeySha256 ?? null) !== server.hostKeySha256) {
        throw new ForbiddenError(t("backend.command.connectionChanged"));
      }
      if (node.server?.operatingSystem !== "LINUX") throw new ForbiddenError(t("backend.server.linuxOnly"));
      const side = endpoint === endpoints[0] ? "source" : "target";
      paths.push(await atSyncEndpoint({ side, server: node.server.name, directory: endpoint.path }, resolveStorageRemotePath({ ...node, basePath: root }, relativePath, { allowRoot: true, credentials })));
    }
  }
  return confined && !options.authorizeOnly ? paths : undefined;
}

/** A job that deletes what the source lacks may not target a system directory. */
export function assertSafeDeleteTarget(syncType: string | null | undefined, deleteOrphans: boolean, targetPath: string) {
  if (effectiveDeleteOrphans(syncType, deleteOrphans) && isProtectedDeleteTarget(targetPath)) {
    throw new ValidationError(t("backend.sync.deleteTargetIsSystemDirectory"));
  }
}
