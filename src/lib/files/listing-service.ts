import { serializeBigInt, type JsonInteger } from "@/lib/format/bigint-json";
import { pageCount } from "@/lib/http/pagination";
import {
  assertNotRecycled,
  checkStorageNodeHealth,
  directorySyncFor,
  getFileIndexStatisticsCached,
  getReadableStorageScope,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  listFileEntries,
  listStorageNodes,
  queryListingCounts,
  readableStoragePath,
  storageAccessDeniedCopy,
  summarizeStorageNodes,
} from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import { storageDriverCapabilities } from "@/lib/storage/client";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import {
  getStorageNodeGroupKey,
  normalizeFilePath,
  resolveStorageNodeGroupedPath,
} from "./tree";
import type { SerializedTreeFolderDto, SerializedTreeNodeDto } from "./dto";
import type { ListFilesQuery } from "./schema";
import { queryFileListing, type FileListingRow } from "./listing-query";

/** What a storage says when the directory it was asked to list is not there: a file system's word, and SFTP's. */
const DIRECTORY_IS_GONE = /\bENOENT\b|no such file/i;

async function synchronizeDirectory(
  node: { id: string; driver: string },
  path: string,
  session: SessionPayload,
) {
  const directory = await directorySyncFor(node, session);
  if (!directory) return null;
  return (await directory.sync(path)).errors[0] ?? null;
}

async function loadListingPage(
  session: SessionPayload,
  query: ListFilesQuery,
) {
  const [visibleNodes, readable, locale] = await Promise.all([listStorageNodes(session), getReadableStorageScope(session), getServerLocale()]);
  const canManageNodes = sessionHasPermission(session, "storage:manage-node");
  const nodes = visibleNodes.filter((node) => readableStoragePath(readable, node.id, "", true));
  const rawPath = normalizeFilePath(query.path);
  const grouped = resolveStorageNodeGroupedPath(rawPath, nodes);
  const nodeId = query.nodeId || grouped?.node.id || "";
  const currentPath = query.nodeId ? rawPath : (grouped?.remotePath ?? rawPath);
  const segments = currentPath.split("/");
  if (
    segments.some(
      (part) => part === "." || part === ".." || part.includes("\0"),
    ) ||
    segments.length > 128
  ) {
    throw new ValidationError(apiCopy("apiCopy.invalid.directory.path.d0f37ed0"));
  }
  const selectedNode = nodeId
    ? nodes.find((node) => node.id === nodeId)
    : undefined;
  if (nodeId && !selectedNode)
    throw new NotFoundError(apiCopy("apiCopy.storage.node.not.found.3b3ec488"));
  if ((!nodeId && currentPath) || isStorageStagingPath(currentPath)) throw new NotFoundError(apiCopy("apiCopy.directory.not.found.33df1f77"));
  if (selectedNode && !readableStoragePath(readable, nodeId, currentPath, true)) {
    throw new ForbiddenError(storageAccessDeniedCopy("no_access"));
  }
  if (selectedNode && currentPath) await assertNotRecycled(nodeId, currentPath, "read", selectedNode.driver);
  let syncWarning: string | null = null;
  if (selectedNode && query.sync === "1" && readableStoragePath(readable, nodeId, currentPath)) {
    // A first visit can arrive before the background probe. Wait for the
    // default local root to be ready before taking the directory inventory.
    if (!currentPath && selectedNode.isDefault && selectedNode.healthStatus !== "HEALTHY" &&
        storageDriverCapabilities[selectedNode.driver].transport === "filesystem") {
      Object.assign(selectedNode, await checkStorageNodeHealth(selectedNode.id, session));
    }
    syncWarning = await synchronizeDirectory(selectedNode, currentPath, session);
  }
  const scopedNodes = selectedNode ? [selectedNode] : nodes;
  const searchQuery = query.q ?? "";
  const recursive = query.scope === "all" && Boolean(searchQuery);
  const directoryGone = Boolean(currentPath) && syncWarning !== null && DIRECTORY_IS_GONE.test(syncWarning);
  const [indexStats, page] = await Promise.all([
    getFileIndexStatisticsCached(nodes.map((node) => node.id), readable),
    !selectedNode && !recursive
      ? Promise.resolve(null)
      : queryFileListing({
          nodeIds: scopedNodes.map((node) => node.id),
          readable,
          path: currentPath,
          query: searchQuery,
          recursive,
          page: query.page,
          pageSize: query.pageSize,
          sort: query.sort,
          direction: query.direction,
        }),
  ]);
  // A saved link, or somebody deleted it meanwhile: gone on the storage, and nothing of it is left in the index.
  if (directoryGone && page && Number(page.total) === 0) throw new NotFoundError(apiCopy("apiCopy.directory.not.found.33df1f77"));
  let rows: FileListingRow[];
  let total: JsonInteger;
  let currentPage: number;
  if (page) {
    rows = page.rows;
    total = page.total;
    currentPage = page.page;
  } else {
    const matchingNodes = nodes
      .filter((node) =>
        node.name.toLowerCase().includes(searchQuery.toLowerCase()),
      )
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) *
            (query.direction === "desc" ? -1 : 1) || a.id.localeCompare(b.id),
      );
    total = matchingNodes.length;
    currentPage = Math.min(
      query.page,
      Math.max(1, Math.ceil(total / query.pageSize)),
    );
    rows = matchingNodes
      .slice((currentPage - 1) * query.pageSize, currentPage * query.pageSize)
      .map((node) => ({
        storageNodeId: node.id,
        relativePath: "",
        name: node.name,
        entryId: null,
        directory: true,
      }));
  }
  return {
    nodes, selectedNode, scopedNodes, nodeId, currentPath, searchQuery, locale, canManageNodes,
    readable, syncWarning, indexStats, rows, total, currentPage,
  };
}

/** SSR and the refresh API must share normalization, synchronization and serialization. */
export async function getFilesListing(
  session: SessionPayload,
  query: ListFilesQuery,
) {
  const {
    nodes, selectedNode, scopedNodes, nodeId, currentPath, searchQuery, locale, canManageNodes,
    readable, syncWarning, indexStats, rows, total, currentPage,
  } = await loadListingPage(session, query);
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const folderRows = rows.filter((row) => row.directory);
  const ancestorFolders =
    selectedNode && currentPath
      ? currentPath.split("/").map((_, index, parts) => ({
          storageNodeId: nodeId,
          relativePath: parts.slice(0, index + 1).join("/"),
        }))
      : [];
  const fileIds = rows
    .filter((row) => !row.directory && row.entryId)
    .map((row) => row.entryId!);
  const preferenceIds = [
    ...fileIds,
    ...folderRows.flatMap((row) => (row.entryId ? [row.entryId] : [])),
  ];
  const uploadTarget = (node: { id: string }) => ({ storageNodeId: node.id, relativePath: node.id === nodeId ? currentPath : "" });
  const [{ counts: folderCounts, totalEntries }, entries, capabilities, favoriteIds] = await Promise.all([
    queryListingCounts([...folderRows, ...ancestorFolders, ...nodes.map((node) => ({ storageNodeId: node.id, relativePath: "" }))], readable),
    fileIds.length
      ? listFileEntries(
          undefined,
          { ids: fileIds, take: query.pageSize },
          session,
        )
      : Promise.resolve([]),
    getStorageAccessCapabilities({
      session,
      targets: [...rows, ...nodes.map(uploadTarget)],
    }),
    // The viewer's stars on this page, so rows show them without a request each.
    preferenceIds.length
      ? prisma.filePreference
          .findMany({
            where: { userId: session.userId, fileEntryId: { in: preferenceIds }, favorite: true },
            select: { fileEntryId: true },
          })
          .then((rows) => new Set(rows.map((row) => row.fileEntryId)))
      : Promise.resolve(new Set<string>()),
  ]);
  const countedNodes = nodes.map(node => ({ ...node, fileCount: folderCounts.get(`${node.id}:`)?.fileCount ?? 0 }));
  const virtualPath = (row: { storageNodeId: string; relativePath: string }) =>
    selectedNode
      ? row.relativePath
      : [
          getStorageNodeGroupKey(nodeMap.get(row.storageNodeId)!),
          row.relativePath,
        ]
          .filter(Boolean)
          .join("/");
  const folders = folderRows.map((row) => {
    const node = nodeMap.get(row.storageNodeId)!;
    return {
      name: row.relativePath ? row.name : getStorageNodeGroupKey(node),
      displayName: row.relativePath
        ? row.name
        : `${node.name} (${node.driver})`,
      path: virtualPath(row),
      entryId: row.entryId,
      storageNodeId: row.relativePath ? node.id : null,
      relativePath: row.relativePath || null,
      ...(folderCounts.get(`${node.id}:${row.relativePath}`) ?? {
        fileCount: 0,
        folderCount: 0,
      }),
      sourceKeys: [node.id],
      sourceValues: [`${node.name} (${node.driver})`],
      capabilities: row.relativePath
        ? (capabilities.get(getStorageAccessCapabilityKey(row) ?? "") ?? null)
        : null,
      favorite: row.entryId ? favoriteIds.has(row.entryId) : false,
    };
  });
  const entryMap = new Map(entries.map((entry) => [entry.id, entry]));
  const files = fileIds.flatMap((id) => {
    const entry = entryMap.get(id);
    if (!entry) return [];
    return [
      {
        id: entry.id,
        name: entry.name,
        entryType: entry.entryType,
        mimeType: entry.mimeType,
        relativePath: entry.relativePath,
        sizeBytes: serializeBigInt(entry.size),
        sizeLabel: entry.sizeLabel,
        previewable: entry.previewable,
        localEditable: entry.localEditable,
        directAccessMode: entry.directAccess.mode,
        directAccessHref: entry.directAccess.href ?? null,
        directAccessFallbackHref:
          "fallbackHref" in entry.directAccess
            ? entry.directAccess.fallbackHref
            : null,
        directAccessDescription: canManageNodes ? entry.directAccess.description
          : t(entry.directAccess.mode === "direct-url" ? "backend.files.directAccess" : "backend.files.managedDownload", locale),
        storageNodeId: entry.storageNode.id,
        storageNodeName: entry.storageNode.name,
        storageNodeDriver: entry.storageNode.driver,
        storageNodeServerId: canManageNodes ? entry.storageNode.serverId ?? null : null,
        capabilities:
          capabilities.get(
            getStorageAccessCapabilityKey({
              storageNodeId: entry.storageNodeId,
              relativePath: entry.relativePath,
            }) ?? "",
          ) ?? null,
        updatedAt: entry.updatedAt ? String(entry.updatedAt) : null,
        favorite: favoriteIds.has(entry.id),
      },
    ];
  });
  // Only the visible branch is serialized. Opening a child requests its own
  // listing; unrelated descendants never inflate every refresh response.
  const treeChildren = folders.map((folder) => ({ ...folder, children: [] }));
  let branch: SerializedTreeNodeDto[] = treeChildren;
  if (selectedNode && currentPath) {
    const parts = currentPath.split("/");
    for (let index = parts.length - 1; index >= 0; index--) {
      const folder: SerializedTreeFolderDto = {
        name: parts[index]!,
        path: parts.slice(0, index + 1).join("/"),
        entryId: null,
        storageNodeId: nodeId,
        relativePath: parts.slice(0, index + 1).join("/"),
        ...(folderCounts.get(
          `${nodeId}:${parts.slice(0, index + 1).join("/")}`,
        ) ?? { fileCount: 0, folderCount: 0 }),
        sourceKeys: [nodeId],
        sourceValues: [`${selectedNode.name} (${selectedNode.driver})`],
      };
      branch = [{ ...folder, children: branch }];
    }
  }
  return {
    nodes: countedNodes,
    listing: {
      currentPath,
      nodeIdFilter: nodeId,
      folders,
      files,
      tree: { name: "All files", path: "", children: branch },
      stats: {
        ...indexStats,
        totalEntries,
        ...summarizeStorageNodes(nodes),
        totalItems: total,
      },
      pagination: {
        page: currentPage,
        pageSize: query.pageSize,
        totalItems: total,
        totalPages: pageCount(total, query.pageSize),
      },
      sort: query.sort,
      direction: query.direction,
      sourceSummary: scopedNodes.map((node) => `${node.name} (${node.driver})`),
      searchQuery,
      searchScope: query.scope,
      syncWarning: syncWarning && !canManageNodes ? t("api.storage.sftp.syncFailed", locale) : syncWarning,
      permissions: {
        canEditLocalFiles: sessionHasPermission(session, "storage:write"),
        canDelete: sessionHasPermission(session, "storage:delete"),
        canShare: sessionHasPermission(session, "share:create"),
        canReadShares: sessionHasPermission(session, "share:read"),
        canManageNodes,
      },
      nodes: countedNodes.map((node) => ({
        id: node.id,
        canWrite: node.fileAgent?.writable !== false && capabilities.get(getStorageAccessCapabilityKey(uploadTarget(node)) ?? "")?.canWrite === true,
        name: node.name,
        driver: node.driver,
        // A server path: only for whoever manages nodes (nothing in the browser reads it otherwise).
        basePath: canManageNodes && storageDriverCapabilities[node.driver].transport === "filesystem" ? node.basePath : undefined,
        isDefault: node.isDefault,
        healthStatus: node.healthStatus,
        teamName: node.teamName ?? null,
        fileCount: node.fileCount,
      })),
    },
  };
}
