"use client";

import { findStorageDriverCapabilities, isStorageDriverName, pickPreferredStorageNode } from "@/lib/storage/client";
import { useState, useCallback, useRef, type DragEvent, type ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { FileListClient } from "./file-list-client";
import { useFileBrowserListing } from "./use-file-browser-listing";
import { type FilesApiResponse, getCurrentPathDisplay, resolveBrowserLocation } from "./files-browser-helpers";
import { DriveSidebar } from "./drive-sidebar";
import { openFileOperations, type FileOperationState } from "./file-operation-controls";
import { DriveBreadcrumbs, DriveSearchBar, NewFolderDialog, SortMenu, UploadMenu, ViewToggle, type DriveSearchMode } from "./drive-toolbar";
import { ContentSearchResults, useContentSearch } from "./unified-file-search";
import { FileCollectionsDialog, type FileCollectionMode } from "./file-preferences-client";
import { useViewMode } from "./use-view-mode";
import { DriveUploadDialog, UploadConflictDialog, useDriveUploads } from "./drive-uploads";
import { useDriveShortcuts, useRefreshOnFileEvents } from "./use-drive-browser-events";
import { useDriveTreeExpansion } from "./use-drive-tree-expansion";
import { ActionButton } from "@/components/action-button";
import { IconButton, Notice, Spinner } from "@/components/ui-primitives";
import { Pagination } from "@/components/pagination";
import { FolderPlus, RefreshCw, Upload, X } from "@/components/icons";
import { IconPanelLeft } from "@/components/nav-icons";
import { describeKnownError } from "@/lib/ui/known-error-copy";
import { readDroppedFiles } from "@/components/storage/storage-drop-files";

function useDriveBrowser(initialData: FilesApiResponse) {
  const { t } = useI18n();
  const listing = useFileBrowserListing({ initialData });
  const { data, listError, searchInput, setSearchInput, fetchFiles } = listing;
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [tasks, setTasks] = useState<FileOperationState>({ active: 0, percent: null });
  const [uploadOpen, setUploadOpen] = useState(false);
  // Files dropped where no target is set yet; the upload dialog holds them.
  const [pendingUploadFiles, setPendingUploadFiles] = useState<File[]>([]);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [collection, setCollection] = useState<{ mode: FileCollectionMode; key: number } | null>(null);
  const [searchMode, setSearchMode] = useState<DriveSearchMode>(initialData.searchScope === "all" ? "all" : "current");
  const [dragDepth, setDragDepth] = useState(0);
  const [viewMode] = useViewMode();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const contentSearch = useContentSearch({ nodeId: data.nodeIdFilter || undefined, searchPath: data.currentPath || undefined });

  useDriveShortcuts({ searchInputRef, mobileSidebarOpen, setMobileSidebarOpen });

  const selectedNode = data.nodes.find((node) => node.id === data.nodeIdFilter);
  const uploadNodes = data.nodes.filter((node) => isStorageDriverName(node.driver) && node.canWrite !== false);
  const unavailable = Boolean(listError && !data.files.length && !data.folders.length);
  const reason = listError ? describeKnownError(listError, t) : null;
  const canEdit = !unavailable && data.permissions.canEditLocalFiles && (!data.nodeIdFilter || uploadNodes.some(node => node.id === data.nodeIdFilter));
  // Without a node filter, start uploads on a node that can take them: the
  // newest node is often a draft server's storage that has never connected.
  const preferredUploadNode = selectedNode?.id ?? pickPreferredStorageNode(uploadNodes)?.id;
  const currentPathDisplay = getCurrentPathDisplay(t, data.currentPath, data.nodes, data.nodeIdFilter);
  // The node and directory a new folder or upload lands in, also when the user
  // drilled into a node from the "all locations" view.
  const location = resolveBrowserLocation(data.nodes, data.currentPath, data.nodeIdFilter);
  const emptyRoot = !data.searchQuery && !data.currentPath && !data.nodeIdFilter && data.nodes.length === 0;
  const directUpload = Boolean(selectedNode);
  const refreshLabel = findStorageDriverCapabilities(selectedNode?.driver)?.serverBinding === "ssh" ? t("filesBrowserSpa.refreshRemoteFiles") : t("filesBrowserSpa.refreshList");

  const { treeExpansion, toggleTreePath } = useDriveTreeExpansion(initialData, data);

  const refreshCurrentListing = useCallback(
    () => fetchFiles(data.currentPath, data.searchQuery, data.searchScope, data.nodeIdFilter),
    [data.currentPath, data.nodeIdFilter, data.searchQuery, data.searchScope, fetchFiles],
  );
  useRefreshOnFileEvents(data.nodeIdFilter, refreshCurrentListing);

  const navigateToFolder = useCallback((path: string) => {
    void fetchFiles(path, undefined, undefined, undefined, { resetSelection: true, history: "push" });
  }, [fetchFiles]);

  const selectNode = useCallback((nodeId: string) => {
    setUploadOpen(false);
    setPendingUploadFiles([]);
    setMobileSidebarOpen(false);
    setSearchInput("");
    contentSearch.reset();
    void fetchFiles("", undefined, undefined, nodeId, { resetSelection: true, history: "push" });
  }, [fetchFiles, setSearchInput, contentSearch]);

  const treeNavigate = useCallback((path: string) => {
    navigateToFolder(path);
    setMobileSidebarOpen(false);
  }, [navigateToFolder]);

  const uploads = useDriveUploads({ data, canEdit, directUpload, setUploadOpen, setPendingUploadFiles });

  const submitSearch = () => {
    const query = searchInput.trim();
    if (!query) {
      // Enter on an emptied box leaves the search, as the "clear search" button does.
      if (data.searchQuery || contentSearch.state.lastQuery) clearSearch();
      return;
    }
    if (searchMode === "content") {
      contentSearch.run(query);
      return;
    }
    contentSearch.reset();
    void fetchFiles(data.currentPath, query, searchMode, data.nodeIdFilter, { resetSelection: true });
  };
  const clearSearch = () => {
    setSearchInput("");
    contentSearch.reset();
    if (data.searchQuery) void fetchFiles(data.currentPath, undefined, undefined, data.nodeIdFilter, { resetSelection: true });
  };

  const isFileDrag = (event: DragEvent) => event.dataTransfer.types.includes("Files");
  // Only search results can mix nodes; at the root every row is a node already.
  const showSource = Boolean(data.searchQuery) && (!data.nodeIdFilter || data.searchScope === "all");
  const sortKey = data.sort ?? "name";
  const sortDirection = data.direction ?? "asc";
  const changeSort = (sort: typeof sortKey, direction: typeof sortDirection) => {
    void fetchFiles(data.currentPath, data.searchQuery, data.searchScope, data.nodeIdFilter, { sort, direction, page: 1, resetSelection: true });
  };
  const contentActive = searchMode === "content" && (contentSearch.state.loading || Boolean(contentSearch.state.lastQuery));

  return {
    listing, uploads, mobileSidebarOpen, setMobileSidebarOpen, tasks, setTasks, treeExpansion, toggleTreePath,
    selectNode, treeNavigate, navigateToFolder, refreshCurrentListing, emptyRoot, unavailable, reason,
    searchMode, setSearchMode, contentSearch, contentActive, submitSearch, clearSearch, searchInputRef,
    showSource, viewMode, sortKey, sortDirection, changeSort, refreshLabel, canEdit, fileInputRef, folderInputRef,
    directUpload, uploadNodes, preferredUploadNode, location, currentPathDisplay, uploadOpen, setUploadOpen,
    pendingUploadFiles, setPendingUploadFiles, newFolderOpen, setNewFolderOpen, collection, setCollection,
    dragDepth, setDragDepth, isFileDrag,
  };
}

type DriveBrowser = ReturnType<typeof useDriveBrowser>;

function DriveBrowserHeader({ browser }: { browser: DriveBrowser }) {
  const { t } = useI18n();
  const {
    mobileSidebarOpen, setMobileSidebarOpen, navigateToFolder, selectNode, contentActive, unavailable, tasks,
    viewMode, sortKey, sortDirection, changeSort, showSource, refreshLabel, refreshCurrentListing, searchMode,
    setSearchMode, contentSearch, submitSearch, searchInputRef, canEdit, uploadNodes, setNewFolderOpen,
    directUpload, fileInputRef, setUploadOpen, folderInputRef,
  } = browser;
  const { data, loading, searchInput, setSearchInput } = browser.listing;
  return (
    <header data-list-panel-header className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
      {/* Wraps on phones: the location keeps the first line, the view controls move below it. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-[13rem] items-center gap-2">
          <ActionButton
            variant="ghost"
            size="sm"
            square
            onClick={() => setMobileSidebarOpen((value) => !value)}
            aria-expanded={mobileSidebarOpen}
            aria-controls="files-browser-sidebar"
            aria-label={mobileSidebarOpen ? t("filesBrowserSpa.collapseDirectoryTree") : t("filesBrowserSpa.expandDirectoryTree")}
            title={mobileSidebarOpen ? t("filesBrowserSpa.collapseDirectoryTree") : t("filesBrowserSpa.expandDirectoryTree")}
            className="-ml-1.5 lg:hidden"
          >
            <IconPanelLeft aria-hidden />
          </ActionButton>
          <DriveBreadcrumbs
            t={t}
            path={data.currentPath}
            nodes={data.nodes}
            nodeIdFilter={data.nodeIdFilter}
            onNavigate={navigateToFolder}
            onRoot={() => selectNode("")}
          />
          {!contentActive && !unavailable && data.pagination ? (
            <span className="inline-flex min-w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] px-2 py-0.5 text-xs font-medium tabular-nums text-[var(--text-secondary)]">
              {data.pagination.totalItems}
            </span>
          ) : null}
          {loading ? <Spinner size="sm" label={t("filesBrowserSpa.loading")} /> : null}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {/* The panel with the file tasks is folded away on a phone and a tablet: while one runs it is said here. */}
          {tasks.active > 0 ? (
            <ActionButton variant="secondary" size="sm" className="lg:hidden" onClick={openFileOperations}>
              {tasks.percent === null ? t("fileOperations.tasks") : t("fileOperations.tasksPercent", { percent: tasks.percent })}
            </ActionButton>
          ) : null}
          {viewMode === "grid" ? <SortMenu sortKey={sortKey} sortDir={sortDirection} onChange={changeSort} showSource={showSource} /> : null}
          <ViewToggle />
          <IconButton
            label={loading ? t("filesBrowserSpa.refreshing") : refreshLabel}
            onClick={() => void refreshCurrentListing()}
            disabled={loading}
            className="shrink-0 disabled:opacity-60"
          >
            <RefreshCw size={17} className={loading ? "animate-spin" : undefined} aria-hidden />
          </IconButton>
        </div>
      </div>
      <div data-toolbar className="flex flex-wrap items-center gap-2">
        <DriveSearchBar
          value={searchInput}
          onChange={setSearchInput}
          mode={searchMode}
          onModeChange={(mode) => {
            setSearchMode(mode);
            contentSearch.reset();
          }}
          onSubmit={submitSearch}
          inputRef={searchInputRef}
          busy={contentSearch.state.loading}
        />
        {unavailable ? null : !canEdit ? (
          // Two greyed-out buttons did not say why, and on a phone nothing could.
          <p className="text-xs text-[var(--text-muted)] sm:ml-auto">{t("filesBrowserSpa.readOnlyHere")}</p>
        ) : <div className="flex shrink-0 items-center gap-2 sm:ml-auto">
          <ActionButton
            variant="secondary"
            icon={<FolderPlus aria-hidden />}
            disabled={loading}
            blockedReason={uploadNodes.length === 0 ? t("filesBrowserSpa.cannotCreateFolderNoNode") : undefined}
            onClick={() => setNewFolderOpen(true)}
          >
            {t("common.newFolder")}
          </ActionButton>
          <UploadMenu
            disabled={uploadNodes.length === 0 || loading}
            onUploadFiles={() => {
              if (directUpload) fileInputRef.current?.click();
              else setUploadOpen(true);
            }}
            onUploadFolder={() => {
              if (directUpload) folderInputRef.current?.click();
              else setUploadOpen(true);
            }}
          />
        </div>}
      </div>
    </header>
  );
}

function DriveBrowserDialogs({ browser }: { browser: DriveBrowser }) {
  const {
    canEdit, uploadOpen, setUploadOpen, setPendingUploadFiles, uploadNodes, location, preferredUploadNode,
    currentPathDisplay, pendingUploadFiles, newFolderOpen, setNewFolderOpen, refreshCurrentListing,
    collection, setCollection,
  } = browser;
  const {
    uploadConflict, conflictApplyAll, setUploadConflict, setConflictApplyAll, decideUploadConflict,
  } = browser.uploads;
  return (
    <>
      {canEdit ? (
        <DriveUploadDialog
          open={uploadOpen}
          onClose={() => {
            setUploadOpen(false);
            setPendingUploadFiles([]);
          }}
          nodes={uploadNodes}
          nodeId={location.nodeId && uploadNodes.some((node) => node.id === location.nodeId) ? location.nodeId : preferredUploadNode}
          relativeDir={location.nodeId ? location.relativePath : undefined}
          uploadPathLabel={currentPathDisplay.uploadPathLabel}
          pendingFiles={pendingUploadFiles}
          onPendingFilesUsed={() => setPendingUploadFiles([])}
        />
      ) : null}

      {uploadConflict ? (
        <UploadConflictDialog
          uploadConflict={uploadConflict}
          conflictApplyAll={conflictApplyAll}
          setUploadConflict={setUploadConflict}
          setConflictApplyAll={setConflictApplyAll}
          decideUploadConflict={decideUploadConflict}
        />
      ) : null}

      {newFolderOpen && canEdit ? (
        <NewFolderDialog
          onClose={() => setNewFolderOpen(false)}
          nodes={uploadNodes}
          nodeId={location.nodeId}
          currentPath={location.relativePath}
          onCreated={() => void refreshCurrentListing()}
        />
      ) : null}

      {collection ? (
        <FileCollectionsDialog key={collection.key} open initialMode={collection.mode} onClose={() => setCollection(null)} />
      ) : null}
    </>
  );
}

export function FilesBrowserSpa({
  initialData,
  children,
  manageDrives,
}: {
  initialData: FilesApiResponse;
  manageDrives?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const browser = useDriveBrowser(initialData);
  const {
    fileInputRef, folderInputRef, isFileDrag, canEdit, dragDepth, setDragDepth, mobileSidebarOpen,
    treeExpansion, toggleTreePath, selectNode, treeNavigate, setCollection, setTasks, unavailable,
    contentActive, contentSearch, clearSearch, reason, setSearchMode, emptyRoot, uploadNodes, location,
    setUploadOpen, sortKey, sortDirection, changeSort, showSource, navigateToFolder, refreshCurrentListing,
    directUpload, currentPathDisplay,
  } = browser;
  const { data, loading, listError, retryListing, fetchFiles, selectionEpoch } = browser.listing;
  const { startUpload, dropError, setDropError } = browser.uploads;

  return (
    <>
      <input ref={fileInputRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void startUpload(() => files);
        }} />
      <input ref={folderInputRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1}
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void startUpload(() => files);
        }} />

      <div
        data-file-browser
        className="relative grid min-w-0 gap-4 lg:grid-cols-[15.5rem_minmax(0,1fr)] lg:items-start"
        onDragEnter={(event) => {
          if (!isFileDrag(event) || !canEdit) return;
          event.preventDefault();
          setDragDepth((depth) => depth + 1);
        }}
        onDragLeave={(event) => {
          if (!isFileDrag(event)) return;
          setDragDepth((depth) => Math.max(0, depth - 1));
        }}
        onDragOver={(event) => {
          if (isFileDrag(event)) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!isFileDrag(event)) return;
          event.preventDefault();
          setDragDepth(0);
          const transfer = event.dataTransfer;
          void startUpload(() => readDroppedFiles(transfer));
        }}
      >
        <DriveSidebar
          t={t}
          data={data}
          mobileOpen={mobileSidebarOpen}
          expandedTreePaths={treeExpansion.paths}
          onToggleTreePath={toggleTreePath}
          onSelectNode={selectNode}
          onTreeNavigate={treeNavigate}
          onOpenCollection={(mode) => setCollection({ mode, key: Date.now() })}
          onTasks={setTasks}
        />

        <section data-list-panel aria-busy={loading} aria-label={t("filesPage.drive.listAria")} className="flex min-w-0 flex-col">
          <DriveBrowserHeader browser={browser} />

          {(data.searchQuery && !unavailable) || contentActive ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-2 text-xs text-[var(--text-secondary)] sm:px-5">
              {data.searchQuery && !contentActive ? (
                <span>{t("filesBrowserSpa.searchResults", { query: data.searchQuery, scope: data.searchScope === "all" ? t("filesBrowserSpa.searchInAllFiles") : t("filesBrowserSpa.searchInCurrentFolder"), count: data.stats.totalItems })}</span>
              ) : (
                <span>{t("filesPage.drive.contentSearchFor", { query: contentSearch.state.lastQuery })}</span>
              )}
              <ActionButton size="xs" variant="ghost" icon={<X aria-hidden />} onClick={clearSearch}>{t("filesPage.drive.clearSearch")}</ActionButton>
            </div>
          ) : null}

          {dropError || listError ? (
            <div className="flex flex-col gap-2 px-4 pt-3 sm:px-5">
              {dropError ? <Notice tone="danger" onDismiss={() => setDropError("")} dismissLabel={t("common.close")}>{dropError}</Notice> : null}
              {reason ? (
                <Notice
                  tone={unavailable || !data.syncWarning ? "danger" : "warning"}
                  title={unavailable ? t("filesBrowserSpa.directoryUnavailable") : t("filesBrowserSpa.previousListing")}
                  action={{ label: t("common.retry"), onClick: () => void retryListing(), disabled: loading }}
                  className="break-words"
                >
                  {reason.summary ?? reason.detail}
                  {reason.summary && reason.detail && <code className="mt-1 block break-all text-xs">{reason.detail}</code>}
                </Notice>
              ) : null}
            </div>
          ) : null}

          {contentActive ? (
            <div className="flex flex-col gap-3 px-4 py-3 sm:px-5">
              {contentSearch.state.loading ? <Spinner size="sm" label={t("filesBrowserSpa.contentSearching")} /> : null}
              <ContentSearchResults
                state={contentSearch.state}
                onOpen={(hit) => {
                  contentSearch.reset();
                  setSearchMode("current");
                  const folder = hit.relativePath.split("/").slice(0, -1).join("/");
                  void fetchFiles(folder, undefined, undefined, hit.nodeId, { resetSelection: true, history: "push" });
                }}
              />
            </div>
          ) : unavailable ? null : (
            <FileListClient
              emptyDescription={emptyRoot ? t(data.permissions.canManageNodes ? "filesPage.emptyRoot" : "filesPage.emptyRootRead") : undefined}
              emptyAction={data.searchQuery ? <ActionButton onClick={clearSearch}>{t("filesPage.clearSearch")}</ActionButton> : emptyRoot ? manageDrives : canEdit && uploadNodes.length > 0 && (!location.nodeId || uploadNodes.some(node => node.id === location.nodeId)) ? <ActionButton onClick={() => setUploadOpen(true)}>{t("filesPage.uploadHere")}</ActionButton> : undefined}
              selectionScopeSeed={`${selectionEpoch}\u0000${data.currentPath}\u0000${data.searchQuery}\u0000${data.searchScope}\u0000${data.nodeIdFilter ?? ""}`}
              selectionPage={data.pagination?.page}
              serverSort={data.pagination ? { key: sortKey, dir: sortDirection, onChange: changeSort } : undefined}
              folders={data.folders}
              files={data.files}
              canEditLocalFiles={data.permissions.canEditLocalFiles}
              canDelete={data.permissions.canDelete}
              canShare={data.permissions.canShare}
              currentPath={data.currentPath}
              searchQuery={data.searchQuery}
              nodeIdFilter={data.nodeIdFilter}
              showSource={showSource}
              nodes={data.nodes}
              onFolderClick={navigateToFolder}
              onRefresh={refreshCurrentListing}
            />
          )}

          {/* The header counts the items; a footer only appears to page through them. */}
          {!contentActive && data.pagination && (BigInt(data.pagination.totalItems) > data.pagination.pageSize || data.pagination.page > 1) ? (
            <footer className="mt-auto border-t border-[var(--border-subtle)] px-4 py-2 sm:px-5">
              <Pagination page={data.pagination.page} pageSize={data.pagination.pageSize} totalItems={data.pagination.totalItems} loading={loading}
                onPageChange={(page) => { void fetchFiles(data.currentPath, data.searchQuery, data.searchScope, data.nodeIdFilter, { page, history: "push" }); }}
                onPageSizeChange={(pageSize) => { void fetchFiles(data.currentPath, data.searchQuery, data.searchScope, data.nodeIdFilter, { page: 1, pageSize, resetSelection: true }); }}
              />
            </footer>
          ) : null}
        </section>

        {dragDepth > 0 ? (
          <div data-dropzone="" data-drag-over="" aria-hidden="true" className="pointer-events-none absolute inset-2 z-20 !min-h-0 shadow-[var(--shadow-lg)]">
            <Upload aria-hidden />
            <span className="text-sm font-medium">
              {directUpload
                ? t("filesPage.drive.dropToUpload", { path: currentPathDisplay.uploadPathLabel })
                : t("filesPage.drive.dropChooseNode")}
            </span>
          </div>
        ) : null}
      </div>

      {children}

      <DriveBrowserDialogs browser={browser} />
    </>
  );
}
