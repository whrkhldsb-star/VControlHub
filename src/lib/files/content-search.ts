/** Bounded text search on local files and SSH-backed nodes. */
import {
  assertStorageAccess,
  hasCaseInsensitiveLocalPaths,
  indexedAncestors,
  normalizeRemoteRelativePath,
} from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import {
  type ContentSearchSession,
  logger,
  type ContentSearchResult,
  type ContentSearchResponse,
  MAX_RESULTS,
} from "./content-search-rules";
import { searchSftpNode } from "./content-search-sftp";
import { searchLocalNode } from "./content-search-local";

export { type ContentSearchResult, type ContentSearchResponse, sanitizeSearchQuery } from "./content-search-rules";

/**
 * Unified content search entry point.
 */
export async function searchFileContents(params: {
  query: string;
  nodeId?: string;
  searchPath?: string;
  /** Multi-tenant: limit nodes to caller's team (legacy null still visible). */
  session?: ContentSearchSession | null;
}): Promise<ContentSearchResponse> {
  const { query, nodeId, searchPath, session } = params;

  if (!query.trim()) {
    return { results: [], totalMatches: 0, truncated: false };
  }

  // Fetch storage nodes — always apply team scope when session is present.
  const teamFilter = session ? activeCustomerTeamWhere(session) : {};
  const nodes = await prisma.storageNode.findMany({
    where: {
      ...(nodeId ? { id: nodeId } : {}),
      ...teamFilter,
    },
    select: {
      id: true,
      name: true,
      driver: true,
      basePath: true,
      teamId: true,
    },
  });

  const insensitiveNodes = new Set(nodes.filter(node => hasCaseInsensitiveLocalPaths(node.driver)).map(node => node.id));
  const pathKey = (nodeId: string, path: string) => insensitiveNodes.has(nodeId) ? path.toLowerCase() : path;
  const allResults: ContentSearchResult[] = [];
  let nodeTruncated = false;
  let incomplete = false;

  for (const node of nodes) {
    try {
      const capabilities = storageDriverCapabilities[node.driver];
      const remoteShell = capabilities.serverBinding === "ssh";
      const relativePath = remoteShell ? normalizeRemoteRelativePath(searchPath) : searchPath ?? "";
      if (isStorageStagingPath(pathKey(node.id, relativePath).replace(/\\/g, "/"))) continue;
      // Path-level ACL: activeCustomerTeamWhere only scopes nodes; grants may restrict prefixes.
      if (session) {
        const access = await assertStorageAccess({
          session: session as SessionPayload,
          storageNodeId: node.id,
          relativePath,
          operation: "read",
        });
        if (!access.allowed) {
          continue;
        }
      }
      const deletedAmongForNode = async (relativePaths: string[]) => {
        if (relativePaths.length === 0) return new Set<string>();
        const rows = await prisma.fileEntry.findMany({
          where: { storageNodeId: node.id, isDeleted: true, relativePath: { in: [...new Set(relativePaths.flatMap(indexedAncestors))], ...(insensitiveNodes.has(node.id) && { mode: "insensitive" }) } },
          select: { relativePath: true },
        });
        const hidden = new Set(rows.map(row => pathKey(node.id, row.relativePath)));
        return new Set(relativePaths.filter(path => indexedAncestors(path).some(parent => hidden.has(pathKey(node.id, parent)))));
      };
      if (capabilities.transport !== "filesystem" && !remoteShell) {
        incomplete = true;
        continue;
      }
      const search = remoteShell ? searchSftpNode : searchLocalNode;
      const matches = await search(node, query, relativePath, deletedAmongForNode);
      allResults.push(...matches.results);
      nodeTruncated ||= matches.truncated;
      incomplete ||= Boolean(matches.incomplete);
    } catch (err) {
      incomplete = true;
      logger.error(`Content search failed for node ${node.name}`, err, {
        nodeId: node.id,
      });
    }
  }

  // Deleted files can still be on disk. Check every matched path and its ancestors for tombstones.
  const pathsByNode = new Map<string, Set<string>>();
  for (const result of allResults) {
    const paths = pathsByNode.get(result.nodeId) ?? new Set<string>();
    for (const ancestor of indexedAncestors(result.relativePath)) paths.add(ancestor);
    pathsByNode.set(result.nodeId, paths);
  }
  const tombstoned = new Set<string>();
  if (pathsByNode.size > 0) {
    const rows = await prisma.fileEntry.findMany({
      where: {
        isDeleted: true,
        OR: [...pathsByNode.entries()].map(([nodeId, paths]) => ({
          storageNodeId: nodeId,
          relativePath: { in: [...paths], ...(insensitiveNodes.has(nodeId) && { mode: "insensitive" as const }) },
        })),
      },
      select: { storageNodeId: true, relativePath: true },
    });
    for (const row of rows) {
      tombstoned.add(`${row.storageNodeId}\0${pathKey(row.storageNodeId, row.relativePath)}`);
    }
  }
  const visibleResults = allResults.filter(
    (result) => !indexedAncestors(result.relativePath).some(path => tombstoned.has(`${result.nodeId}\0${pathKey(result.nodeId, path)}`)),
  );

  // Sort: most snippets first
  visibleResults.sort((a, b) => b.snippets.length - a.snippets.length);

  const truncated = nodeTruncated || visibleResults.length > MAX_RESULTS;
  const canSeeBasePath = !session || sessionHasPermission(session as SessionPayload, "storage:manage-node");
  const results = visibleResults.slice(0, MAX_RESULTS).map((item) =>
    canSeeBasePath ? item : { ...item, filePath: item.relativePath },
  );

  return {
    results,
    totalMatches: results.length,
    ...(incomplete && { incomplete }),
    truncated,
  };
}
