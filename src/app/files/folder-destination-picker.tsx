"use client";

import { useRouter } from "next/navigation";
import { redirectForSession } from "@/lib/http/redirect-for-session";
import { useEffect, useId, useRef, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ChevronRight, Folder, FolderPlus, HardDrive, Home } from "@/components/icons";
import { Pagination } from "@/components/pagination";
import { listedFolderPath, useNodeFolderListing } from "@/components/storage/use-node-folder-listing";
import { IconButton, InlineLoading, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { thrownActionMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { useSessionGate } from "@/lib/auth/session-context";

/**
 * Browse one storage node's folders to pick a destination (move / copy).
 * The caller owns the current path, so the dialog's confirm button always
 * acts on the folder that is on screen.
 */
export function FolderBrowser({ nodeId, nodeName, path, onPathChange, disabledPaths, onReadyChange, allowCreate, onLocations }: {
  nodeId: string;
  /** Shown as the root of the location bar. */
  nodeName?: string;
  path: string;
  onPathChange: (path: string) => void;
  /** Folders that cannot be a destination (the folders being moved). */
  disabledPaths?: ReadonlySet<string>;
  /** True once the listing of `path` loaded, false while loading or failed. */
  onReadyChange?: (ready: boolean) => void;
  /** Offer "New folder" in the folder on screen, and open the folder once it is made. */
  allowCreate?: boolean;
  /** A first crumb above the node's root, and "up" from it, go back to the list of storage nodes. */
  onLocations?: () => void;
}) {
  const { t } = useI18n();
  const createId = useId();
  const { currentTeamId } = useSessionGate();
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (creating) nameRef.current?.focus();
  }, [creating]);
  const [page, setPage] = useState(1);
  const folder = useNodeFolderListing({ nodeId, path, page, errorFallback: t("filesBrowserSpa.fileListRefreshFailed") });
  const { loading } = folder;
  // A folder that failed shows its reason only: nothing of the one before it.
  const error = folder.error ?? "";
  const data = loading || error ? null : folder.listing;
  const retryFolder = () => void folder.reload();

  useEffect(() => {
    onReadyChange?.(!loading && !error && data !== null);
  }, [loading, error, data, onReadyChange]);

  const navigate = (next: string) => {
    setPage(1);
    setCreating(false);
    setFolderName("");
    setCreateError("");
    onPathChange(next);
  };
  async function createFolder() {
    const name = folderName.trim();
    if (!name || createBusy) return;
    setCreateBusy(true);
    setCreateError("");
    try {
      await api.post("/api/files/folders", {
        storageNodeId: nodeId, currentPath: path, folderName: name,
      }, { expectedTeamId: currentTeamId });
      // The new folder is where the items are most likely headed.
      navigate(path ? `${path}/${name}` : name);
    } catch (cause) {
      if (redirectForSession(cause, router)) return;
      setCreateError(thrownActionMessage(cause, t, t("storagePage.action.folderCreateFailed")));
    } finally {
      setCreateBusy(false);
    }
  }
  const segments = path ? path.split("/") : [];

  return (
    <div className="flex flex-col gap-3">
      <nav aria-label={t("filesBrowserSpa.breadcrumbAria")} className="flex min-w-0 items-center gap-1 text-sm">
        <IconButton label={t("fileListClient.upLevel")} disabled={(!path && !onLocations) || loading}
          onClick={() => (path ? navigate(segments.slice(0, -1).join("/")) : onLocations?.())}>
          <ChevronRight size={18} className="-rotate-90" aria-hidden />
        </IconButton>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {onLocations ? (
            <span className="flex items-center gap-1">
              <button type="button" onClick={onLocations}
                className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]">
                <HardDrive size={14} aria-hidden />
                <span>{t("filesPage.transfer.locations")}</span>
              </button>
              <ChevronRight size={14} className="shrink-0 text-[var(--text-muted)]" aria-hidden />
            </span>
          ) : null}
          <button type="button" onClick={() => navigate("")} disabled={!path}
            className="inline-flex max-w-[12rem] items-center gap-1.5 truncate rounded-md px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:text-[var(--text-primary)]">
            <Home size={14} aria-hidden />
            <span className="truncate">{nodeName ?? t("filesBrowserSpa.allFiles")}</span>
          </button>
          {segments.map((segment, index) => {
            const target = segments.slice(0, index + 1).join("/");
            const last = index === segments.length - 1;
            return (
              <span key={target} className="flex min-w-0 items-center gap-1">
                <ChevronRight size={14} className="shrink-0 text-[var(--text-muted)]" aria-hidden />
                <button type="button" onClick={() => navigate(target)} disabled={last} aria-current={last ? "location" : undefined}
                  className="max-w-[10rem] truncate rounded-md px-1.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:pointer-events-none disabled:font-medium disabled:text-[var(--text-primary)]">
                  {segment}
                </button>
              </span>
            );
          })}
        </div>
      </nav>
      {error ? <Notice tone="danger" action={{ label: t("common.retry"), onClick: retryFolder }}>{error}</Notice> : null}
      {data?.syncWarning ? <Notice tone="warning">{data.syncWarning}</Notice> : null}
      <div data-inset aria-busy={loading} className="max-h-72 min-h-40 overflow-y-auto">
        {loading ? <InlineLoading label={t("common.loading")} className="p-3" /> : !error && data?.folders.length === 0 ?
          <p className="p-3 text-sm text-[var(--text-muted)]">{t("filesPage.move.noFoldersOnPage")}</p> : null}
        {!loading && !error ? data?.folders.map((folder) => {
          const target = listedFolderPath(folder);
          const blocked = disabledPaths?.has(target) ?? false;
          return (
            <button key={target} type="button" disabled={blocked}
              className="flex min-h-11 w-full items-center gap-2.5 border-b border-[var(--border-subtle)] px-3 text-left text-sm last:border-b-0 hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => navigate(target)}>
              <Folder size={18} className="shrink-0 text-[var(--accent)]" aria-hidden />
              <span className="min-w-0 flex-1 break-all">{folder.displayName ?? folder.name}</span>
              <ChevronRight size={16} className="shrink-0 text-[var(--text-muted)]" aria-hidden />
            </button>
          );
        }) : null}
      </div>
      {data?.pagination && BigInt(data.pagination.totalItems) > data.pagination.pageSize ? (
        <Pagination {...data.pagination} loading={loading} onPageChange={(next) => setPage(next)} />
      ) : null}
      {allowCreate ? (
        creating ? (
          <form
            className="flex flex-col gap-2"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              // The picker sits inside the dialog of the move or copy: only the folder is created here.
              event.stopPropagation();
              void createFolder();
            }}
          >
            <label htmlFor={createId} className="text-xs font-medium text-[var(--text-secondary)]">{t("common.folderName")}</label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id={createId}
                className={`${UI_INPUT} min-w-0 flex-1`}
                value={folderName}
                maxLength={255}
                disabled={createBusy}
                autoComplete="off"
                ref={nameRef}
                placeholder={t("common.folderNamePlaceholder")}
                onChange={(event) => setFolderName(event.currentTarget.value)}
              />
              <ActionButton type="submit" size="sm" loading={createBusy} disabled={!folderName.trim()}>{t("common.create")}</ActionButton>
              <ActionButton size="sm" variant="secondary" disabled={createBusy} onClick={() => { setCreating(false); setCreateError(""); }}>{t("common.cancel")}</ActionButton>
            </div>
            {createError ? <p role="alert" className="text-xs text-[var(--danger)]">{createError}</p> : null}
          </form>
        ) : (
          <div>
            <ActionButton size="sm" variant="secondary" icon={<FolderPlus aria-hidden />} disabled={loading || Boolean(error)} onClick={() => setCreating(true)}>
              {t("common.newFolder")}
            </ActionButton>
          </div>
        )
      ) : null}
    </div>
  );
}
