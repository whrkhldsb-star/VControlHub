import { useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/lib/i18n/use-locale";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import {
  entryCanDelete as canDeleteEntry,
  entryCanRead as canReadEntry,
  entryCanWrite as canWriteEntry,
  folderCanWrite as canWriteFolder,
  sortFiles,
  sortFolders,
  type FileListSortKey,
} from "./file-list-model";
import { useFileListSort } from "./use-file-list-sort";
import { buildSearchHref, containingFolderPath } from "@/lib/files/file-links";
import { buildArchiveDownloadHref, type FileProp } from "./file-entry-utils";
import { folderActionTarget } from "./file-entry-menu";
import type { DriveRow } from "./file-list-views";
import { recordFileOpen } from "./file-preferences-client";
import type { FileListClientProps, FileListSelection } from "./use-file-list-selection";

export function useFileListFolders(
  { folders, canEditLocalFiles, canDelete, canShare = false, nodeIdFilter, nodes, onFolderClick, serverSort, searchQuery }: FileListClientProps,
  { visibleFiles, canCopyToDrive, selectionSummary: { effectiveSelectedIdSet } }: FileListSelection,
) {
  const { t } = useI18n();
  const router = useRouter();
  const localSort = useFileListSort();
  const sortKey = serverSort?.key ?? localSort.sortKey;
  const sortDir = serverSort?.dir ?? localSort.sortDir;
  const toggleSort = (key: FileListSortKey) => {
    if (serverSort) serverSort.onChange(key, key === sortKey && sortDir === "asc" ? "desc" : "asc");
    else localSort.toggleSort(key);
  };
  const sortedFolders = useMemo(
    () => (serverSort ? folders : sortFolders(folders, sortKey, sortDir)),
    [folders, sortKey, sortDir, serverSort],
  );
  const sortedFiles = useMemo(
    () => (serverSort ? visibleFiles : sortFiles(visibleFiles, sortKey, sortDir)),
    [visibleFiles, sortKey, sortDir, serverSort],
  );

  const navigateToFolder = useCallback((path: string) => {
    const entryId = folders.find((folder) => folder.path === path)?.entryId;
    if (entryId) recordFileOpen(entryId);
    if (onFolderClick) onFolderClick(path);
    else router.push(buildSearchHref(path), { scroll: false });
  }, [onFolderClick, router, folders]);

  const entryCanRead = useCallback((entry: { capabilities?: FileProp["capabilities"] }) => canReadEntry(entry), []);
  const entryCanWrite = useCallback((entry: { capabilities?: FileProp["capabilities"] }) => canWriteEntry(entry, { canEditLocalFiles }), [canEditLocalFiles]);
  const entryCanDelete = useCallback((entry: { capabilities?: FileProp["capabilities"] }) => canDeleteEntry(entry, { canDelete }), [canDelete]);

  // Name the customer only when locations belong to more than one.
  const manyCustomers = new Set((nodes ?? []).map((item) => item.teamName).filter(Boolean)).size > 1;
  const folderRows = useMemo<DriveRow[]>(() => sortedFolders.map((folder) => {
    const target = folderActionTarget(folder);
    const canRead = entryCanRead(folder);
    const canWrite = canWriteFolder(folder, { canEditLocalFiles });
    const mayDelete = canDelete && entryCanDelete(folder);
    // The all-locations root lists each node as a folder; show it as the location it is.
    const node = !folder.relativePath && !folder.storageNodeId && folder.sourceKeys.length === 1
      ? nodes?.find((item) => item.id === folder.sourceKeys[0])
      : undefined;
    const name = node?.name ?? folder.displayName ?? folder.name;
    const archiveHref = target ? buildArchiveDownloadHref({ storageNodeId: folder.storageNodeId, relativePath: folder.relativePath }) : null;
    const open = () => navigateToFolder(folder.path);
    return {
      key: `folder:${folder.path}`,
      kind: "folder",
      id: folder.entryId ?? null,
      name,
      detail: node
        ? (manyCustomers && node.teamName) || getStorageDriverLabel(t, node.driver)
        : searchQuery ? `/${containingFolderPath(folder.relativePath ?? folder.path)}` : undefined,
      nodeDriver: node?.driver,
      // The index only knows folders that were opened, so a count would say
      // "0 items" for a full folder never visited; show none, like desktop drives.
      sizeLabel: "—",
      modifiedLabel: "—",
      // The listing labels sources "name (DRIVER)"; say the node's name like file rows do.
      sourceLabel: node
        ? getStorageDriverLabel(t, node.driver)
        : nodes?.find((item) => item.id === (folder.storageNodeId ?? folder.sourceKeys[0]))?.name ?? folder.sourceValues[0],
      favorite: Boolean(folder.favorite),
      icon: { entryType: "DIRECTORY", name },
      thumbUrl: null,
      openHref: buildSearchHref(folder.path, nodeIdFilter ? { nodeId: nodeIdFilter } : undefined),
      onOpen: open,
      selectable: Boolean(target) && (entryCanWrite(folder) || entryCanDelete(folder) || ((canShare || canCopyToDrive) && canRead)),
      selected: Boolean(folder.entryId && effectiveSelectedIdSet.has(folder.entryId)),
      draggable: Boolean(target) && entryCanWrite(folder),
      // The move runs on the node, so it needs the folder's path there. In
      // the all-locations search `path` is the browsing path ("Node__id/dir"),
      // and the move created that virtual prefix as a real folder.
      dropPath: target && entryCanWrite(folder) ? folder.relativePath ?? folder.path : undefined,
      nodeId: folder.storageNodeId ?? folder.sourceKeys[0],
      menu: { kind: "folder", target, canRead, canWrite, canDelete: mayDelete, canShare, canCopyToDrive, openLabel: t("fileListClient.open"), onOpen: open, downloadHref: canRead ? archiveHref : null },
      downloadHref: canRead ? archiveHref : null,
    } satisfies DriveRow;
  }), [sortedFolders, entryCanRead, entryCanWrite, entryCanDelete, canEditLocalFiles, canDelete, canShare, canCopyToDrive, navigateToFolder, nodeIdFilter, nodes, manyCustomers, effectiveSelectedIdSet, searchQuery, t]);

  return {
    sortedFiles, folderRows, navigateToFolder, sortKey, sortDir, toggleSort,
    entryCanRead, entryCanWrite, entryCanDelete,
  };
}
