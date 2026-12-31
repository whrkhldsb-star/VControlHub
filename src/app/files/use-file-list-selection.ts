import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { MAX_OPERATION_ENTRIES } from "@/lib/files/operation-limits";
import {
  getSelectableFiles,
  getSelectionSummary,
  getVisibleFiles,
  type FolderProp,
  type FileListSortKey,
  type FileListSortDir,
} from "./file-list-model";
import { useFileSelection } from "./use-file-selection";
import type { FileProp } from "./file-entry-utils";
import { useFileActions, type FileActionTarget } from "./file-actions";
import type { EntryMenuModel } from "./file-entry-menu";
import type { DriveRow, DriveRowHandlers } from "./file-list-views";

export type FileListClientProps = {
  emptyAction?: React.ReactNode;
  emptyDescription?: string;
  folders: FolderProp[];
  files: FileProp[];
  canEditLocalFiles: boolean;
  canDelete: boolean;
  canShare?: boolean;
  currentPath: string;
  searchQuery: string;
  /** The node the listing is filtered to; folder links carry it. */
  nodeIdFilter?: string;
  /** Show the storage node of each entry (all-nodes and search listings). */
  showSource?: boolean;
  /** Storage nodes, to show node roots as locations rather than folders. */
  nodes?: Array<{ id: string; name: string; driver: string; teamName?: string | null; canWrite?: boolean; healthStatus?: string | null }>;
  selectionScopeSeed?: string;
  selectionPage?: number;
  onFolderClick?: (path: string) => void;
  onRefresh?: () => void;
  serverSort?: {key:FileListSortKey;dir:FileListSortDir;onChange:(key:FileListSortKey,dir:FileListSortDir) => void};
};

export function useFileListSelection(props: FileListClientProps) {
  const {
    folders,
    files,
    canEditLocalFiles,
    canShare,
    canDelete,
    currentPath,
    searchQuery,
    selectionScopeSeed,
    selectionPage,
  } = props;

  // A copy reads the source. Only its destination needs a write grant.
  const canCopyToDrive = canEditLocalFiles && Boolean(props.nodes?.some(node => node.canWrite));
  const capabilityFallbacks = useMemo(
    () => ({ canEditLocalFiles, canDelete, canShare, canCopyToDrive }),
    [canEditLocalFiles, canDelete, canShare, canCopyToDrive],
  );
  const visibleFiles = useMemo(() => getVisibleFiles(files), [files]);
  const currentSelectionScopeKey = selectionScopeSeed ?? `${currentPath}\u0000${searchQuery}`;

  // Directories are selectable too: the selection is a list of file entries.
  const selectionEntries = useMemo(() => [...visibleFiles, ...folders.flatMap((folder): FileProp[] => {
    const nodeId = folder.storageNodeId ?? (folder.sourceKeys.length === 1 ? folder.sourceKeys[0] : undefined);
    if (!folder.entryId || !nodeId) return [];
    // The node's driver: a folder on a LOCAL node can be archived; it read "" and never could.
    const storageNodeDriver = props.nodes?.find((node) => node.id === nodeId)?.driver ?? "";
    return [{ id: folder.entryId, name: folder.name, entryType: "DIRECTORY", relativePath: folder.relativePath ?? folder.path,
      storageNodeId: nodeId, storageNodeName: folder.sourceValues[0] ?? "", storageNodeDriver, sizeLabel: "", previewable: false,
      directAccessMode: "", directAccessDescription: "", capabilities: folder.capabilities, favorite: folder.favorite }];
  })], [visibleFiles, folders, props.nodes]);
  const selectableFiles = useMemo(() => getSelectableFiles(selectionEntries, capabilityFallbacks), [selectionEntries, capabilityFallbacks]);

  const selection = useFileSelection({ currentSelectionScopeKey });
  const { selectedIds, selectedScopeMatches } = selection;
  const [selectionCache, setSelectionCache] = useState(() => ({ scope: currentSelectionScopeKey, page: selectionPage, visible: selectionEntries, entries: selectionEntries }));
  let knownFiles = selectionCache.entries;
  if (selectionCache.scope !== currentSelectionScopeKey || selectionCache.visible !== selectionEntries || selectionCache.page !== selectionPage) {
    const oldVisibleIds = new Set(selectionCache.visible.map((file) => file.id));
    const retained = selectionCache.scope === currentSelectionScopeKey && selectionPage !== undefined
      ? selectionCache.entries.filter((file) => selectedIds.has(file.id) && (selectionCache.page !== selectionPage || !oldVisibleIds.has(file.id))) : [];
    knownFiles = [...new Map([...retained, ...selectionEntries].map((file) => [file.id, file])).values()];
    setSelectionCache({ scope: currentSelectionScopeKey, page: selectionPage, visible: selectionEntries, entries: knownFiles });
  }

  const selectionSummary = useMemo(
    () => getSelectionSummary({
      visibleFiles: selectionEntries,
      knownFiles,
      selectableFiles,
      selectedIds,
      selectedScopeMatches,
      fallbacks: capabilityFallbacks,
    }),
    [selectionEntries, knownFiles, selectableFiles, selectedIds, selectedScopeMatches, capabilityFallbacks],
  );
  const { selectedFileEntries } = selectionSummary;
  const selectedTargets = useMemo<FileActionTarget[]>(() => selectedFileEntries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    entryType: entry.entryType === "DIRECTORY" ? "DIRECTORY" : "FILE",
    relativePath: entry.relativePath,
    storageNodeId: entry.storageNodeId,
    storageNodeName: entry.storageNodeName,
    favorite: entry.favorite,
  })), [selectedFileEntries]);

  return { visibleFiles, knownFiles, selection, selectionSummary, currentSelectionScopeKey, selectedTargets, canCopyToDrive };
}

export type FileListSelection = ReturnType<typeof useFileListSelection>;

export function useFileListInteractions(
  rows: DriveRow[],
  model: FileListSelection,
  canDelete: boolean,
  isPending: boolean,
) {
  const { t } = useI18n();
  const { selection, selectionSummary, currentSelectionScopeKey, selectedTargets } = model;
  const { toggleAll: toggleAllRaw, toggleOne, setSelectedIds, setSelectedScopeKey, clearSelection } = selection;
  const { effectiveSelectedIds, selectedCount } = selectionSummary;
  const actions = useFileActions();
  const [contextMenu, setContextMenu] = useState<{ model: EntryMenuModel; label: string; point: { x: number; y: number } } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const anchorId = useRef<string | null>(null);
  const allFileIds = selectionSummary.selectableFileIds;
  const selectableOrder = useMemo(() => rows.filter((row) => row.selectable && row.id).map((row) => row.id!), [rows]);

  const allSelected = selectionSummary.allSelected;
  const toggleAll = useCallback(() => {
    toggleAllRaw(allFileIds, allSelected);
  }, [toggleAllRaw, allFileIds, allSelected]);

  const handlers = useMemo<DriveRowHandlers>(() => ({
    onToggle: (row) => {
      if (!row.id) return;
      anchorId.current = row.id;
      toggleOne(row.id);
    },
    onRowClick: (row, event) => {
      if (!row.id || !row.selectable) return;
      if (event.metaKey || event.ctrlKey) {
        anchorId.current = row.id;
        toggleOne(row.id);
        return;
      }
      if (event.shiftKey && anchorId.current && selectableOrder.includes(anchorId.current)) {
        const from = selectableOrder.indexOf(anchorId.current);
        const to = selectableOrder.indexOf(row.id);
        const range = selectableOrder.slice(Math.min(from, to), Math.max(from, to) + 1);
        setSelectedScopeKey(currentSelectionScopeKey);
        setSelectedIds(new Set([...effectiveSelectedIds, ...range].slice(0, MAX_OPERATION_ENTRIES)));
        return;
      }
      anchorId.current = row.id;
      setSelectedScopeKey(currentSelectionScopeKey);
      setSelectedIds(new Set([row.id]));
    },
    onContextMenu: (row, event: MouseEvent) => {
      event.preventDefault();
      setContextMenu({ model: row.menu, label: `${t("fileMoreActions.more")} ${row.name}`, point: { x: event.clientX, y: event.clientY } });
    },
  }), [toggleOne, selectableOrder, setSelectedIds, setSelectedScopeKey, currentSelectionScopeKey, effectiveSelectedIds, t]);

  // Selection shortcuts belong to the focused list, never to an open dialog.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const editing = target?.closest('input:not([type="checkbox"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
      if (editing || event.defaultPrevented || event.isComposing || event.altKey || isPending) return;
      if (!listRef.current?.contains(target) || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        toggleAllRaw(allFileIds, false);
      } else if (event.key === "Escape" && selectedCount > 0) {
        event.preventDefault();
        clearSelection();
      } else if ((event.key === "Delete" || (event.key === "Backspace" && event.metaKey)) && selectedCount > 0 && canDelete && selectionSummary.selectedEntriesCanDelete) {
        event.preventDefault();
        actions.remove(selectedTargets);
      } else if (event.key === "F2" && selectedTargets.length === 1 && selectionSummary.selectedEntriesCanMove) {
        event.preventDefault();
        actions.rename(selectedTargets[0]!);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleAllRaw, allFileIds, selectedCount, clearSelection, isPending, canDelete, selectionSummary, selectedTargets, actions]);

  return { listRef, handlers, toggleAll, contextMenu, setContextMenu };
}
