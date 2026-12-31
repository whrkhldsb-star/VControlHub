"use client";

import { pickPreferredStorageNode } from "@/lib/storage/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, Copy, File, Folder, RefreshCw, Share2 } from "@/components/icons";
import { InlineLoading, Notice, Spinner } from "@/components/ui-primitives";
import { listedFolderPath, useNodeFolderListing } from "@/components/storage/use-node-folder-listing";
import { useShareResults, type ShareValidity } from "@/components/storage/use-share-results";
import { withRateLimitRetry } from "@/components/storage/rate-limit-retry";
import { shareListText } from "@/components/storage/share-link-client";
import { ShareReceiptNotice, useShareSubmission } from "@/components/storage/share-receipt";
import { createPickerBatch, shareBatches, type SelectedEntry } from "./share-picker-batches";
import type { DraftIdentity } from "@/lib/http/api-client";

import { EmptyState } from "@/components/page-shell";
import { Pagination } from "@/components/pagination";
import { useI18n } from "@/lib/i18n/use-locale";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";

import { ActionButton } from "@/components/action-button";
import { getErrorMessage } from "@/lib/http/error-message";
import { KnownErrorNotice } from "@/components/known-error-notice";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { DEFAULT_SHARE_POLICY, SharePolicyFields, sharePolicyPayload, type SharePolicyDraft } from "@/components/storage/share-policy-fields";
interface StorageNode {
  id: string;
  name: string;
  driver?: string;
  isDefault?: boolean;
  healthStatus?: string | null;
}

type CreatedShare = {
  share: ShareValidity;
  key: string;
  name: string;
  url: string;
  expiresInHours?: number;
  maxDownloads?: number;
  hasPassword: boolean;
  /** A folder share whose subfolders could not all be indexed: its file list may be partial. */
  indexPartial?: boolean;
};

function normalizePath(path: string) {
  return path.replace(/^\/+|\/+$/g, "");
}

function entryKey(input: { storageNodeId: string; path: string; entryType: string }) {
  return `${input.entryType}:${input.storageNodeId}:${normalizePath(input.path)}`;
}

function useSharePicker(nodes: StorageNode[], identity: DraftIdentity) {
  const router = useRouter();
  const { t } = useI18n();
  const [nodeId, setNodeId] = useState(pickPreferredStorageNode(nodes)?.id ?? "");
  const [path, setPath] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Record<string, SelectedEntry>>({});
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [results, setResults] = useShareResults<CreatedShare>();
  // Expiry, password and download limit for the links about to be made: 24 hours unless chosen otherwise.
  const [policy, setPolicy] = useState<SharePolicyDraft>(DEFAULT_SHARE_POLICY);
  const copying = useCopyFeedback(1600);
  const [waiting, setWaiting] = useState(false);
  const submission = useShareSubmission();
  const waitingRef = useRef<AbortController | null>(null);
  const creatingRef = useRef<AbortController | null>(null);
  useEffect(() => () => { waitingRef.current = null; creatingRef.current?.abort(); }, []);

  const selectedItems = useMemo(() => Object.values(selected), [selected]);
  const breadcrumb = useMemo(() => path.split("/").filter(Boolean), [path]);
  const copyText = {
    eyebrow: t("sharesPage.picker.eyebrow"),
    title: t("sharesPage.picker.title"),
    description: t("sharesPage.picker.description"),
    refresh: t("sharesPage.picker.refresh"),
    root: t("sharesPage.picker.root"),
    name: t("sharesPage.picker.name"),
    type: t("sharesPage.picker.type"),
    size: t("sharesPage.picker.size"),
    loading: t("sharesPage.picker.loading"),
    empty: t("sharesPage.picker.noItems"),
    folder: t("sharesPage.picker.folder"),
    file: t("sharesPage.picker.file"),
    selectFolder: t("sharesPage.picker.selectFolder"),
    selectFile: t("sharesPage.picker.selectFile"),
    selectedHint: t("sharesPage.picker.selectedHint"),
    clear: t("sharesPage.picker.clear"),
    selectedEmpty: t("sharesPage.picker.selectedEmpty"),
    creating: t("sharesPage.picker.creating"),
    create: t("sharesPage.picker.create"),
    created: t("sharesPage.picker.created"),
    copy: t("sharesPage.picker.copy"),
    copied: t("sharesPage.picker.copied"),
    loadError: t("sharesPage.picker.loadError"),
    createError: t("sharesPage.picker.createError"),
  };

  const listing = useNodeFolderListing({ nodeId, path, page, errorFallback: copyText.loadError });
  const loading = listing.loading;
  const loadFailed = listing.error !== null;
  // Nothing is known about a folder that failed: neither the listing of the one before it nor "no items here",
  // which under the reason said the opposite of it.
  const data = loadFailed ? null : listing.listing;
  // The refresh button reads the folder from the node again; paging alone does not.
  const refreshListing = () => void listing.refresh();

  const toggleSelection = (entry: SelectedEntry) => {
    setSelected((current) => {
      const next = { ...current };
      if (next[entry.key]) {
        delete next[entry.key];
      } else {
        next[entry.key] = entry;
      }
      return next;
    });
  };

  // Selections and one-time links belong to the node, even while browsing its other folders.
  const openFolder = (nextPath: string) => {
    setPage(1);
    setPath(nextPath);
  };

  const changeNode = (id: string) => {
    setNodeId(id);
    openFolder("");
    setSelected({});
    setResults([]);
    submission.reset();
    setError("");
    copying.clear();
  };

  const createShares = async () => {
    if (selectedItems.length === 0 || creatingRef.current || submission.receipt?.committed) return;
    const checked = sharePolicyPayload(policy);
    if (!checked.ok) {
      setError(t(checked.errorKey));
      return;
    }
    const linkPolicy = checked.payload;
    const controller = new AbortController();
    creatingRef.current = controller;
    const { signal } = controller;
    setCreating(true);
    setError("");
    let createdCount = 0;
    try {
      for (const batch of shareBatches(selectedItems)) {
        const links = await submission.submit(requestId => withRateLimitRetry(() => {
          signal.throwIfAborted();
          return createPickerBatch(batch, { ...linkPolicy, requestId }, { ...identity, signal });
        }, {
          signal,
          onWait: () => { waitingRef.current = controller; setWaiting(true); },
          onResume: () => { waitingRef.current = null; setWaiting(false); },
        }));
        if (signal.aborted) return;
        const created = links.map(({ item, result }) => ({
          share: result.share,
          key: item.key,
          name: item.name,
          url: `${window.location.origin}/share/${result.token}`,
          expiresInHours: linkPolicy.expiresInHours,
          maxDownloads: linkPolicy.maxDownloads,
          hasPassword: Boolean(linkPolicy.password),
          indexPartial: Boolean(result.indexing?.partial),
        }));
        // Keep completed links visible and retry only the unfinished items.
        const completed = new Set(created.map(entry => entry.key));
        copying.clear("all");
        for (const key of completed) copying.clear(key);
        setResults((current) => [...current.filter((entry) => !completed.has(entry.key)), ...created]);
        setSelected((current) => {
          const next = { ...current };
          for (const key of completed) delete next[key];
          return next;
        });
        createdCount += created.length;
      }
      // A retry of the unfinished items must still use the password selected for this batch.
      setPolicy((current) => ({ ...current, password: "" }));
    } catch (err) {
      if (!signal.aborted) setError(getErrorMessage(err, copyText.createError));
    } finally {
      if (createdCount > 0 && (!signal.aborted || waitingRef.current === controller)) router.refresh();
      creatingRef.current = null;
      waitingRef.current = null;
      setWaiting(false);
      setCreating(false);
    }
  };

  return {
    t, nodeId, changeNode, setPage, selected, setSelected, creating, waiting, error, results,
    policy, setPolicy, selectedItems, breadcrumb, copyText, listing, loading,
    loadFailed, data, refreshListing, toggleSelection, openFolder, createShares, copying,
    receipt: submission.receipt, stopWaiting: () => waitingRef.current?.abort(),
    startNew: () => { submission.reset(); setError(""); },
  };
}

export function ShareFilePicker({ nodes, identity }: { nodes: StorageNode[]; identity: DraftIdentity }) {
  const {
    t, nodeId, changeNode, setPage, selected, setSelected, creating, waiting, error, results,
    policy, setPolicy, selectedItems, breadcrumb, copyText, listing, loading,
    loadFailed, data, refreshListing, toggleSelection, openFolder, createShares, copying,
    receipt, stopWaiting, startNew,
  } = useSharePicker(nodes, identity);

  return (
    <section data-i18n-skip className="min-w-0 border-t border-[var(--border)] py-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <p className="text-xs font-semibold text-[var(--color-action-text)]">{copyText.eyebrow}</p>
          <h2 className="ui-title-section mt-1">{copyText.title}</h2>
          <p className="mt-1 max-w-2xl text-sm text-[var(--text-muted)]">
            {copyText.description}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="shareFilePickerNode">{t("sharesPage.picker.storageNodeLabel")}</label>
          <select
            id="shareFilePickerNode"
            value={nodeId}
            disabled={creating}
            onChange={(event) => changeNode(event.target.value)}
            className={cn(UI_INPUT, "min-w-0 max-w-full text-sm")}
          >
            {nodes.map((node) => (
              <option key={node.id} value={node.id}>{node.name}{node.driver ? ` · ${getStorageDriverLabel(t, node.driver)}` : ""}</option>
            ))}
          </select>
          <ActionButton variant="secondary"
            onClick={refreshListing}

            className="!inline-flex !items-center !gap-2"
          >
            <RefreshCw size={15} className={loading ? "animate-spin" : ""} /> {copyText.refresh}
          </ActionButton>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
        <ActionButton size="sm" variant="ghost" disabled={creating} onClick={() => openFolder("")}>{copyText.root}</ActionButton>
        {breadcrumb.map((segment, index) => (
          <span key={`${segment}-${index}`} className="inline-flex items-center gap-2">
            <ChevronRight size={12} />
            <ActionButton size="sm" variant="ghost" disabled={creating} onClick={() => openFolder(breadcrumb.slice(0, index + 1).join("/"))}>{segment}</ActionButton>
          </span>
        ))}
      </div>

      {error || listing.error ? <KnownErrorNotice tone="danger" raw={error || listing.error || ""} /> : null}
      {data?.syncWarning ? <KnownErrorNotice tone="warning" raw={data.syncWarning} /> : null}

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 border-y border-[var(--border)]">
          <div className="grid grid-cols-[2rem_minmax(0,1fr)_4.5rem] gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs font-medium text-[var(--text-muted)] sm:grid-cols-[2rem_minmax(0,1fr)_5rem_6rem]">
            <span />
            <span>{copyText.name}</span>
            <span className="hidden sm:block">{copyText.type}</span>
            <span>{copyText.size}</span>
          </div>
          {loading ? (
            <div className="p-8"><InlineLoading label={copyText.loading} /></div>
          ) : (data?.folders.length || data?.files.length) ? (
            <div className="divide-y divide-[var(--border-subtle)]">
              {data?.folders.map((folder) => {
                const item: SelectedEntry = {
                  key: entryKey({ storageNodeId: folder.storageNodeId || nodeId, path: listedFolderPath(folder), entryType: "DIRECTORY" }),
                  name: folder.name,
                  path: listedFolderPath(folder),
                  storageNodeId: folder.storageNodeId || nodeId,
                  entryType: "DIRECTORY",
                };
                return (
                  // Folder and file rows are the same height: the folder's name is a 44px button, so the
                  // file's name takes that height too (the list alternated tall and short rows).
                  <div key={item.key} className="grid grid-cols-[2rem_minmax(0,1fr)_4.5rem] items-center gap-2 px-3 py-1 text-sm hover:bg-[var(--surface)] light:hover:bg-[var(--surface)] sm:grid-cols-[2rem_minmax(0,1fr)_5rem_6rem]">
                    <input type="checkbox" disabled={creating} checked={Boolean(selected[item.key])} aria-label={`${copyText.selectFolder} ${folder.name}`} onChange={() => toggleSelection(item)} className="h-4 w-4 accent-[var(--color-action)]" />
                    <ActionButton variant="ghost" disabled={creating} onClick={() => openFolder(item.path)} className="!min-h-11 !flex !min-w-0 !items-center !gap-2 !justify-start !px-2 !text-left !text-sm">
                      <Folder size={17} className="shrink-0 text-[var(--color-action-text)]" />
                      <span className="truncate">{folder.name}</span>
                    </ActionButton>
                    <span className="hidden text-xs text-[var(--text-muted)] sm:block">{copyText.folder}</span>
                    <span className="text-xs text-[var(--text-muted)]">—</span>
                  </div>
                );
              })}
              {data?.files.map((file) => {
                const item: SelectedEntry = {
                  key: `FILE:${file.id}`,
                  id: file.id,
                  name: file.name,
                  path: normalizePath(file.relativePath),
                  storageNodeId: file.storageNodeId,
                  entryType: "FILE",
                  sizeLabel: file.sizeLabel,
                };
                return (
                  <label key={item.key} className="grid grid-cols-[2rem_minmax(0,1fr)_4.5rem] items-center gap-2 px-3 py-1 text-sm hover:bg-[var(--surface)] light:hover:bg-[var(--surface)] sm:grid-cols-[2rem_minmax(0,1fr)_5rem_6rem]">
                    <input type="checkbox" disabled={creating} checked={Boolean(selected[item.key])} aria-label={`${copyText.selectFile} ${file.name}`} onChange={() => toggleSelection(item)} className="h-4 w-4 accent-[var(--color-action)]" />
                    <span className="flex min-h-11 min-w-0 items-center gap-2 px-2 text-[var(--text-primary)]"><File size={16} className="shrink-0 text-[var(--text-secondary)]" /><span className="truncate">{file.name}</span></span>
                    <span className="hidden text-xs text-[var(--text-muted)] sm:block">{copyText.file}</span>
                    <span className="truncate text-xs text-[var(--text-muted)]">{file.sizeLabel ?? "—"}</span>
                  </label>
                );
              })}
            </div>
          ) : loadFailed ? null : (
            <EmptyState text={copyText.empty} />
          )}
          {data?.pagination ? <Pagination page={data.pagination.page} pageSize={data.pagination.pageSize} totalItems={data.pagination.totalItems} loading={loading || creating} onPageChange={setPage} /> : null}
        </div>

        <aside className="min-w-0 border-t border-[var(--border)] pt-4 lg:border-l lg:border-t-0 lg:pl-4 lg:pt-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="ui-title-group">{t("sharesPage.picker.selectedCount", { count: selectedItems.length })}</h3>
              <p className="mt-1 text-xs text-[var(--text-muted)]">{copyText.selectedHint}</p>
            </div>
            <ActionButton variant="ghost" disabled={creating} onClick={() => setSelected({})} className="shrink-0 whitespace-nowrap">{copyText.clear}</ActionButton>
          </div>
          <div className="mt-3 max-h-48 space-y-2 overflow-auto pr-1">
            {selectedItems.length ? selectedItems.map((item) => (
              <div data-inset="" key={item.key} className="px-3 py-2 text-xs">
                <div className="truncate font-medium text-[var(--text-primary)]">{item.name}</div>
                <div className="mt-0.5 truncate text-[var(--text-muted)]">{item.entryType === "DIRECTORY" ? copyText.folder : copyText.file} · {item.path}</div>
              </div>
            )) : <p className="rounded-lg border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-muted)]">{copyText.selectedEmpty}</p>}
          </div>
          {selectedItems.some((item) => item.entryType === "DIRECTORY") ? (
            <p className="mt-3 text-xs text-[var(--text-muted)]">{t("sharesPage.picker.folderIndexHint")}</p>
          ) : null}
          <SharePolicyFields value={policy} onChange={setPolicy} disabled={creating} />
          <ActionButton
            type="button"
            onClick={() => void createShares()}
            disabled={creating || selectedItems.length === 0 || receipt?.committed}
            className="mt-4 w-full gap-2"
          >
            {creating ? <Spinner size="sm" label={copyText.creating} /> : <Share2 size={16} />}
            {creating ? copyText.creating : copyText.create}
          </ActionButton>
          {waiting && <Notice tone="info" compact>
            {t("sharesPage.quick.waiting")}
            <ActionButton size="sm" variant="ghost" onClick={stopWaiting}>{t("sharesPage.quick.stop")}</ActionButton>
          </Notice>}
          <ShareReceiptNotice receipt={receipt} onReset={startNew} />

          {results.length ? (
            <div className="mt-4 space-y-2">
              <p className="text-xs font-medium text-[var(--success)]">{copyText.created}</p>
              {results.length > 1 && (
                <ActionButton size="sm" variant="secondary" onClick={() => void copying.copy(shareListText(results), "all")}>
                  {t(copying.feedback?.key === "all" && copying.feedback.outcome === "copied" ? "sharesPage.button.copiedAll" : "sharesPage.button.copyAll")}
                </ActionButton>
              )}
              {copying.feedback?.key === "all" && copying.feedback.outcome === "failed" && (
                <Notice tone="danger" compact>{t("sharesPage.picker.copyError")}</Notice>
              )}
              {results.map((item) => (
                <div key={item.key} data-inset className="p-2 text-xs">
                  <div className="truncate font-medium text-[var(--text-primary)]">{item.name}</div>
                  <div className="mt-1 flex items-center gap-2">
                    <code className="ui-mono min-w-0 flex-1 truncate text-[var(--text-muted)]">{item.url}</code>
                    <ActionButton size="sm" variant="secondary" onClick={() => void copying.copy(item.url, item.key)} icon={<Copy size={14} aria-hidden />}>
                      {copying.feedback?.key === item.key && copying.feedback.outcome === "copied" ? copyText.copied : copyText.copy}
                    </ActionButton>
                  </div>
                  {copying.feedback?.key === item.key && copying.feedback.outcome === "failed" && (
                    <Notice tone="danger" compact>{t("sharesPage.picker.copyError")}</Notice>
                  )}
                  <p className="mt-1 text-[var(--text-muted)]">
                    {[
                      item.expiresInHours
                        ? t("sharesPage.picker.resultExpires", { hours: item.expiresInHours })
                        : t("sharesPage.picker.resultNever"),
                      item.hasPassword ? t("sharesPage.picker.resultPassword") : t("sharesPage.picker.resultNoPassword"),
                      ...(item.maxDownloads ? [t("sharesPage.picker.resultMaxDownloads", { count: item.maxDownloads })] : []),
                    ].join(" · ")}
                  </p>
                  {item.indexPartial ? (
                    <p className="mt-1 text-[var(--warning)]">{t("sharesPage.picker.indexPartial")}</p>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </aside>
      </div>
    </section>
  );
}
