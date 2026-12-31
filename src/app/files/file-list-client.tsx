"use client";

/**
 * FileListClient — the entry area of the drive: list or grid of the current
 * folder, selection with its action bar, the right-click menu, drag-to-folder
 * moves, the details drawer and the image viewer.
 *
 * Selection rules (unchanged from the dense table it replaces): only entries
 * the viewer may change are selectable; a selection belongs to one
 * folder/search scope and survives paging within it; batch actions act on the
 * entries the server said the viewer may change.
 */
import { useState, useMemo } from "react";
import { useRouter } from "next/navigation";

import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { Copy, Download, FolderInput, LinkIcon, Trash2, X } from "@/components/icons";
import { IconArchive } from "@/components/nav-icons";
import { useToast } from "@/components/toast-provider";
import { AnchoredMenu } from "@/components/ui/menu";
import { defaultArchiveName, entryCanRead as canReadEntry } from "./file-list-model";
import { getParentPath } from "./files-browser-helpers";
import { useFileListFolders } from "./use-file-list-folders";
import { useViewMode } from "./use-view-mode";
import { FileDetailPanelLazy } from "./file-detail-panel-lazy";
import {
  buildForcedDownloadHref,
  formatEntryDay,
  formatEntryTime,
  getArchiveExtractionOptions,
  getPreviewActionCopy,
  getPreviewHref,
  isRemoteArchive,
  getThumbnailUrl,
  toStorageEntry,
} from "./file-entry-utils";
import { containingFolderPath } from "@/lib/files/file-links";
import { MAX_ARCHIVE_ENTRIES } from "@/lib/files/operation-limits";
import { getFileKind } from "./file-entry-icons";
import { FileActionsProvider, useFileActions } from "./file-actions";
import { EntryMenuItems, fileActionTarget, triggerDownload } from "./file-entry-menu";
import { FileGridView, FileListView, type DriveRow } from "./file-list-views";
import { FileListEmptyState } from "./file-list-empty-state";
import { ImageLightbox } from "./image-lightbox";
import { recordFileOpen } from "./file-preferences-client";
import {
  useFileListSelection, useFileListInteractions, type FileListClientProps, type FileListSelection,
} from "./use-file-list-selection";
import { ArchiveDialog, DropMoveDialog, useFileListOperations } from "./file-list-operations";

export type { FileProp } from "./file-entry-utils";
export type { FolderProp } from "./file-list-model";

export function FileListClient(props: FileListClientProps) {
  const model = useFileListSelection(props);
  return (
    <FileActionsProvider onChanged={props.onRefresh} onCleared={model.selection.clearSelection} nodes={props.nodes}>
      <FileListBody {...props} model={model} />
    </FileActionsProvider>
  );
}

type BodyProps = FileListClientProps & { model: FileListSelection };

function useDriveRows(props: BodyProps) {
  const { model, canDelete, canShare = false, searchQuery } = props;
  const { visibleFiles, canCopyToDrive, selectionSummary: { effectiveSelectedIdSet } } = model;
  const folders = useFileListFolders(props, model);
  const { sortedFiles, folderRows, entryCanRead, entryCanWrite, entryCanDelete } = folders;
  const { locale, t } = useI18n();
  const router = useRouter();
  const actions = useFileActions();

  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);
  const detailEntry = useMemo(() => {
    const file = visibleFiles.find((item) => item.id === detailEntryId);
    return file ? toStorageEntry(file) : null;
  }, [detailEntryId, visibleFiles]);
  const [lightboxId, setLightboxId] = useState<string | null>(null);

  // Images of this page, in display order, for the viewer's previous / next.
  const images = useMemo(() => sortedFiles.filter((file) => {
    const entry = toStorageEntry(file);
    return getFileKind(file) === "image" && entry.previewable && canReadEntry(file);
  }), [sortedFiles]);

  const fileRows = useMemo<DriveRow[]>(() => sortedFiles.map((file) => {
    const entry = toStorageEntry(file);
    const target = fileActionTarget(file);
    const canRead = entryCanRead(file);
    const canWrite = entryCanWrite(file);
    const mayDelete = canDelete && entryCanDelete(file);
    const previewHref = entry.previewable && canRead && !isRemoteArchive(entry) ? getPreviewHref(entry, { canWrite }) : null;
    const isImage = Boolean(previewHref) && getFileKind(file) === "image";
    const openDetails = () => {
      recordFileOpen(file.id);
      setDetailEntryId(file.id);
    };
    const open = isImage
      ? () => { recordFileOpen(file.id); setLightboxId(file.id); }
      : previewHref
        ? () => { recordFileOpen(file.id); router.push(previewHref); }
        : openDetails;
    const downloadHref = canRead ? buildForcedDownloadHref(entry) : null;
    const folderPath = containingFolderPath(file.relativePath);
    const previewCopy = getPreviewActionCopy(entry, t);
    return {
      key: `file:${file.id}`,
      kind: "file",
      id: file.id,
      name: file.name,
      detail: searchQuery ? `/${folderPath}` : undefined,
      sizeLabel: file.sizeLabel,
      modifiedLabel: formatEntryTime(file.updatedAt, locale),
      modifiedDay: formatEntryDay(file.updatedAt, locale),
      sourceLabel: file.storageNodeName,
      favorite: Boolean(file.favorite),
      icon: { entryType: file.entryType, mimeType: file.mimeType, name: file.name },
      thumbUrl: canRead ? getThumbnailUrl(entry) : null,
      openHref: previewHref,
      onOpen: open,
      selectable: canWrite || entryCanDelete(file) || ((canShare || canCopyToDrive) && canRead),
      selected: effectiveSelectedIdSet.has(file.id),
      draggable: canWrite,
      nodeId: file.storageNodeId,
      menu: {
        kind: "file",
        target,
        canRead,
        canWrite,
        canDelete: mayDelete,
        canShare,
        canCopyToDrive,
        openLabel: previewHref ? t("filesPage.preview.defaultTitle") : undefined,
        openDescription: previewHref && previewCopy.title !== t("filesPage.preview.defaultTitle") ? previewCopy.title : undefined,
        onOpen: open,
        downloadHref,
        onDetails: openDetails,
        ...getArchiveExtractionOptions(file, canWrite),
      },
      downloadHref,
      onShare: canShare && canRead ? () => actions.share([target]) : undefined,
    } satisfies DriveRow;
  }), [sortedFiles, entryCanRead, entryCanWrite, entryCanDelete, canDelete, canShare, canCopyToDrive, searchQuery, effectiveSelectedIdSet, router, actions, locale, t]);

  const rows = useMemo(() => [...folderRows, ...fileRows], [folderRows, fileRows]);
  return {
    ...folders, rows, detailEntry, setDetailEntryId, lightboxId, setLightboxId, images,
  };
}

function SelectionBar({ model, canDelete, canShare, isPending, setArchiveName }: {
  model: FileListSelection;
  canDelete: boolean;
  canShare: boolean;
  isPending: boolean;
  setArchiveName: (name: string) => void;
}) {
  const { t } = useI18n();
  const actions = useFileActions();
  const { selection, selectionSummary, selectedTargets } = model;
  const { selectedFileEntries, selectedCount } = selectionSummary;
  const { clearSelection } = selection;
  const singleNode = new Set(selectedTargets.map((target) => target.storageNodeId)).size === 1;
  const selectionReadable = selectedFileEntries.every((entry) => canReadEntry(entry));
  const singleFile = selectedFileEntries.length === 1 && selectedFileEntries[0]!.entryType !== "DIRECTORY" ? selectedFileEntries[0]! : null;
  const batchBusy = isPending || selection.compressing;
  const tooManyToArchive = selectedCount > MAX_ARCHIVE_ENTRIES;
  const archiveBlock = !singleNode ? t("fileOperations.sameNode")
    : selectionSummary.selectedEntriesCompressLocalOnly ? t("filesPage.drive.compressLocalOnlyHint")
    : tooManyToArchive ? t("filesPage.batch.compressLimit", { max: MAX_ARCHIVE_ENTRIES }) : undefined;
  return (
    <div role="region" aria-label={t("filesPage.batchToolbar.regionTitle")} className="flex min-w-0 flex-wrap items-center gap-1.5 py-1.5">
      <ActionButton size="sm" variant="ghost" square aria-label={t("filesPage.batchToolbar.clearSelection")} title={t("filesPage.batchToolbar.clearSelection")} onClick={clearSelection}>
        <X aria-hidden />
      </ActionButton>
      <span className="mr-1 text-sm font-medium text-[var(--text-primary)]">{t("filesPage.batchToolbar.selectedCount", { count: selectedCount })}</span>
      {singleFile && canReadEntry(singleFile) ? (
        <ActionButton size="sm" variant="ghost" icon={<Download aria-hidden />} onClick={() => triggerDownload(buildForcedDownloadHref(toStorageEntry(singleFile)))}>
          {t("fileListClient.downloadTitle")}
        </ActionButton>
      ) : null}
      {selectionSummary.selectedEntriesCanMove ? (
        <ActionButton size="sm" variant="ghost" icon={<FolderInput aria-hidden />} disabled={batchBusy} blockedReason={!singleNode ? t("fileOperations.sameNode") : undefined} onClick={() => actions.move(selectedTargets)}>
          {t("filesPage.drive.moveToEllipsis")}
        </ActionButton>
      ) : null}
      {(selectionSummary.selectedEntriesCanMove || model.canCopyToDrive) && selectionReadable ? (
        <ActionButton size="sm" variant="ghost" icon={<Copy aria-hidden />} disabled={batchBusy} blockedReason={!singleNode ? t("fileOperations.sameNode") : undefined} onClick={() => actions.copy(selectedTargets)}>
          {t("filesPage.drive.copyToEllipsis")}
        </ActionButton>
      ) : null}
      {canShare && selectionReadable && (selectedTargets.length === 1 || selectedTargets.every(target => target.entryType === "FILE")) ? (
        <ActionButton size="sm" variant="ghost" icon={<LinkIcon aria-hidden />} disabled={batchBusy} onClick={() => actions.share(selectedTargets)}>
          {t("sharesPage.button.compact")}
        </ActionButton>
      ) : null}
      {selectionSummary.selectedEntriesCanCompress || (selectionSummary.selectedEntriesCanMove && archiveBlock) ? (
        <ActionButton
          size="sm"
          variant="ghost"
          icon={<IconArchive size={16} aria-hidden />}
          loading={selection.compressing}
          disabled={batchBusy}
          blockedReason={archiveBlock}
          onClick={() => setArchiveName(defaultArchiveName(selectedFileEntries.map((entry) => entry.name)))}
        >
          {selection.compressing ? t("filesPage.batchToolbar.compressing") : t("filesPage.drive.compress")}
        </ActionButton>
      ) : null}
      {canDelete && selectionSummary.selectedEntriesCanDelete ? (
        <ActionButton size="sm" variant="danger" icon={<Trash2 aria-hidden />} disabled={batchBusy} onClick={() => actions.remove(selectedTargets)}>
          {t("common.delete")}
        </ActionButton>
      ) : null}
    </div>
  );
}

function FileListBody(props: BodyProps) {
  const { model, emptyDescription, emptyAction, showSource = false, searchQuery,
    canDelete, canShare = false, currentPath, onRefresh } = props;
  const { selectionSummary, visibleFiles } = model;
  const { allSelected, selectableFileIds } = selectionSummary;
  const { t } = useI18n();
  const { addToast: showToast } = useToast();
  const [viewMode] = useViewMode();
  const {
    rows, navigateToFolder, sortKey, sortDir, toggleSort, entryCanRead, entryCanWrite, entryCanDelete,
    detailEntry, setDetailEntryId, lightboxId, setLightboxId, images,
  } = useDriveRows(props);
  const { move, archive, isPending, onDragStartCapture, onDragOver, onDrop } = useFileListOperations(props, model);
  const { listRef, handlers, toggleAll, contextMenu, setContextMenu } = useFileListInteractions(rows, model, canDelete, isPending);

  const parentPath = useMemo(() => getParentPath(currentPath), [currentPath]);
  const emptyMessage = searchQuery
    ? t("fileListClient.searchEmpty", { query: searchQuery })
    : t("fileListClient.emptyFolder");
  const empty = (
    <FileListEmptyState
      emptyMessage={emptyDescription ?? emptyMessage}
      action={emptyAction}
      onGoUp={parentPath !== null ? () => navigateToFolder(parentPath) : undefined}
    />
  );
  const selectionBar = selectionSummary.selectedCount > 0 ? (
    <SelectionBar
      model={model}
      canDelete={canDelete}
      canShare={canShare}
      isPending={isPending}
      setArchiveName={archive.setArchiveName}
    />
  ) : undefined;

  const lightboxIndex = lightboxId ? images.findIndex((file) => file.id === lightboxId) : -1;
  const View = viewMode === "grid" ? FileGridView : FileListView;

  return (
    <>
      <div
        ref={listRef}
        data-file-list
        tabIndex={-1}
        className="min-w-0 outline-none"
        onDragStartCapture={onDragStartCapture}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <View
          rows={rows}
          handlers={handlers}
          empty={empty}
          showSource={showSource}
          header={{
            allSelected,
            someSelected: selectionSummary.someSelected,
            selectableCount: selectableFileIds.length,
            onToggleAll: toggleAll,
            sortKey,
            sortDir,
            onSort: toggleSort,
            selectionBar,
          }}
        />
      </div>

      <AnchoredMenu
        anchor={contextMenu ? contextMenu.point : null}
        label={contextMenu?.label ?? ""}
        onClose={() => setContextMenu(null)}
      >
        {contextMenu ? <EntryMenuItems model={contextMenu.model} /> : null}
      </AnchoredMenu>

      <DropMoveDialog {...move} />
      <ArchiveDialog {...archive} />

      {detailEntry ? (
        <FileDetailPanelLazy
          detailEntry={detailEntry}
          favorite={Boolean(visibleFiles.find((file) => file.id === detailEntry.id)?.favorite)}
          onClose={() => setDetailEntryId(null)}
          canShare={canShare}
          canCopyToDrive={model.canCopyToDrive}
          canDelete={canDelete}
          onRefresh={onRefresh}
          onNotify={showToast}
          entryCanRead={entryCanRead}
          entryCanWrite={entryCanWrite}
          entryCanDelete={entryCanDelete}
        />
      ) : null}

      {lightboxIndex >= 0 ? (
        <ImageLightbox
          images={images}
          index={lightboxIndex}
          onIndexChange={(next) => setLightboxId(images[next]?.id ?? null)}
          onClose={() => setLightboxId(null)}
          onDetails={(id) => {
            setLightboxId(null);
            setDetailEntryId(id);
          }}
        />
      ) : null}
    </>
  );
}
