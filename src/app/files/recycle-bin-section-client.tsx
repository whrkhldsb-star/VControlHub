"use client";

import { redirectForSession } from "@/lib/http/redirect-for-session";
import { deletionGeneration } from "@/lib/files/deletion-generation";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatBytes } from "@/lib/format/bytes";
import { serializeBigInt } from "@/lib/format/bigint-json";
import type { PageInfo } from "@/lib/http/pagination";
import { Pagination } from "@/components/pagination";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RotateCcw, Trash2, X } from "@/components/icons";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { useToast } from "@/components/toast-provider";
import { thrownActionMessage } from "@/lib/http/error-message";
import { useSessionGate } from "@/lib/auth/session-context";
import { api } from "@/lib/http/api-client";
import { mutateRecycledEntry, type EmptyRecycleBinState } from "./recycle-bin-mutations";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { FileTypeIcon } from "./file-entry-icons";
import { formatEntryTime } from "./file-entry-utils";
import { RestoreButton } from "./restore-button";
import { PermanentDeleteButton } from "./permanent-delete-button";

export type DeletedEntryProp = {
  id: string;
  name: string;
  entryType: string;
  relativePath: string;
  size: number | string | bigint | null;
  mimeType?: string | null;
  /** When it went to the recycle bin (the entry's last change). */
  deletedAt?: string | Date | null;
  storageNodeName?: string | null;
  storageNodeId?: string;
  /** The delete operation it went to the recycle bin with. */
  deleteBatchId?: string | null;
  /** A folder: how many items went to the bin inside it (they are restored and deleted with it). */
  childCount?: number | string;
};

/** A storage node that holds something in the bin. */
export type RecycleBinNode = { id: string; name: string };

type BulkState = { action: "restore" | "delete"; done: number; total: number } | null;

type RecycleBinProps = {
  deletedEntries: DeletedEntryProp[];
  canDelete: boolean;
  onRefresh?: () => void;
  pagination?: Omit<PageInfo, "totalPages">;
  /** Nodes to narrow the bin to; the filter shows once there is a choice. */
  nodes?: RecycleBinNode[];
  /** The node the bin is narrowed to. */
  nodeId?: string | null;
  /** The one entry the bin is narrowed to (opened from the upload panel). */
  entryId?: string | null;
};

function useRecycleBin({ deletedEntries, onRefresh, pagination, nodes = [], nodeId = null }: RecycleBinProps) {
  const { t } = useI18n();
  const router = useRouter();
  const { currentTeamId } = useSessionGate();
  const { addToast } = useToast();
  const [loading, startTransition] = useTransition();
  const [dismissedEntryIds, setDismissedEntryIds] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulk, setBulk] = useState<BulkState>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  /** Entries deleted so far while the bin is being emptied. */
  const [emptying, setEmptying] = useState<number | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const activeNode = nodes.find((node) => node.id === nodeId) ?? null;
  const visibleEntries = deletedEntries.filter((entry) => !dismissedEntryIds.has(deletionGeneration(entry)));
  // Only entries the server still lists are subtracted: once a refresh drops
  // them, its total already leaves them out.
  const pendingDismissals = deletedEntries.length - visibleEntries.length;
  const remaining = BigInt(pagination?.totalItems ?? deletedEntries.length) - BigInt(pendingDismissals);
  const totalItems = remaining > 0 ? serializeBigInt(remaining) : 0;
  const selectedEntries = visibleEntries.filter((entry) => selected.has(entry.id));
  const allSelected = visibleEntries.length > 0 && selectedEntries.length === visibleEntries.length;

  const refresh = () => {
    onRefresh?.();
    startTransition(() => router.refresh());
  };
  const handleEntryCompleted = (entry: DeletedEntryProp) => {
    setDismissedEntryIds((current) => new Set(current).add(deletionGeneration(entry)));
    setSelected((current) => {
      const next = new Set(current);
      next.delete(entry.id);
      return next;
    });
    refresh();
  };
  const navigate = (page: number, pageSize = pagination?.pageSize ?? 50) => {
    const params = new URLSearchParams(window.location.search);
    params.set("page", String(page));
    params.set("pageSize", String(pageSize));
    setSelected(new Set());
    startTransition(() => router.push(`${window.location.pathname}?${params}`, { scroll: false }));
  };
  const filterByNode = (next: string | null) => {
    const params = new URLSearchParams(window.location.search);
    params.delete("entry");
    if (next) params.set("nodeId", next);
    else params.delete("nodeId");
    params.set("page", "1");
    setSelected(new Set());
    startTransition(() => router.push(`${window.location.pathname}?${params}`, { scroll: false }));
  };

  /** Empty the bin (of the node it is narrowed to) round by round, so thousands of entries need one confirmation. */
  async function emptyBin() {
    if (emptying !== null || bulk) return;
    setEmptying(0);
    setErrors([]);
    const failures: string[] = [];
    let deleted = 0;
    let failed = 0;
    let cursor: string | null = null;
    try {
      // Each round is bounded on the server; the limit only stops a reply that never advances.
      for (let round = 0; round < 10_000; round++) {
        const result: EmptyRecycleBinState = await api.delete<EmptyRecycleBinState>("/api/files/recycle-bin", {
          expectedTeamId: currentTeamId,
          body: JSON.stringify({ storageNodeId: nodeId || undefined, cursor: cursor ?? undefined }),
        });
        deleted += result.deleted;
        failed += result.failed;
        failures.push(...result.failures);
        setEmptying(deleted);
        if (!result.cursor || result.cursor === cursor) break;
        cursor = result.cursor;
      }
    } catch (error) {
      if (redirectForSession(error, router)) {
        setEmptying(null);
        return;
      }
      const why = thrownActionMessage(error, t, t("recycleBinSection.emptyBin.failed"));
      if (why) failures.push(why);
    }
    setEmptying(null);
    setSelected(new Set());
    setErrors(failures.slice(0, 50));
    if (deleted || failed) {
      addToast(
        failed || failures.length ? "warning" : "success",
        failed ? t("recycleBinSection.emptyBin.partial", { count: deleted, failed }) : t("recycleBinSection.emptyBin.done", { count: deleted }),
      );
    }
    refresh();
  }

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  /** Restore or purge the selection one entry at a time, keeping what failed selected. */
  async function runBulk(action: "restore" | "delete") {
    const targets = selectedEntries;
    if (!targets.length || bulk) return;
    const contains = (folder: DeletedEntryProp, entry: DeletedEntryProp) =>
      folder.entryType === "DIRECTORY" && folder.id !== entry.id
      && (folder.storageNodeId ?? folder.storageNodeName) === (entry.storageNodeId ?? entry.storageNodeName)
      && entry.relativePath.startsWith(folder.relativePath + "/");
    const ordered = targets.map(entry => {
      const parents = targets.filter(folder => contains(folder, entry)).sort((a, b) => a.relativePath.length - b.relativePath.length);
      const ancestors = parents.filter(folder => Boolean(folder.deleteBatchId) && folder.deleteBatchId === entry.deleteBatchId);
      const chain = [...parents, entry];
      const independent = parents.filter((folder, index) => !folder.deleteBatchId || folder.deleteBatchId !== chain[index + 1]!.deleteBatchId).length;
      return { entry, ancestors, depth: parents.length, independent };
    }).sort((a, b) => (action === "delete" ? b.independent - a.independent : 0) || a.depth - b.depth);
    setBulk({ action, done: 0, total: targets.length });
    setErrors([]);
    const failures: string[] = [];
    // Restored beside their old place, a file of their name being there: said by name, as one restore says it.
    const renamed: string[] = [];
    const finished = new Set<string>();
    const covered = new Set<string>();
    for (const [index, { entry, ancestors }] of ordered.entries()) {
      if (ancestors.some((folder) => finished.has(folder.id))) {
        covered.add(entry.id);
        setBulk({ action, done: index + 1, total: targets.length });
        continue;
      }
      const formData = new FormData();
      formData.set("fileEntryId", entry.id);
      if (entry.deletedAt) formData.set("deletedAt", new Date(entry.deletedAt).toISOString());
      formData.set("deleteBatchId", entry.deleteBatchId ?? "");
      try {
        const result = await mutateRecycledEntry(action === "restore" ? "restore" : "delete", formData, currentTeamId);
        if (result.renamedTo) renamed.push(t("recycleBinSection.bulk.renamedPair", { name: entry.name, newName: result.renamedTo }));
        finished.add(entry.id);
      } catch (error) {
        const why = redirectForSession(error, router) ? "" : thrownActionMessage(error, t, t(action === "restore" ? "storagePage.action.fileRestoreFailed" : "storagePage.action.filePermanentlyDeleteFailed"));
        if (!why) {
          setBulk(null);
          return;
        }
        failures.push(`${entry.name}: ${why}`);
      }
      setBulk({ action, done: index + 1, total: targets.length });
    }
    const dismissed = targets.filter(entry => finished.has(entry.id) || covered.has(entry.id)).map(deletionGeneration);
    setDismissedEntryIds((current) => new Set([...current, ...dismissed]));
    setSelected(new Set(targets.filter((entry) => !finished.has(entry.id) && !covered.has(entry.id)).map((entry) => entry.id)));
    setErrors(failures);
    setBulk(null);
    if (finished.size) {
      const done = t(action === "restore" ? "recycleBinSection.bulk.restored" : "recycleBinSection.bulk.deleted", { count: finished.size });
      const tone = failures.length ? "warning" : "success";
      if (!renamed.length) addToast(tone, done);
      else addToast(tone, `${done}${t("common.sentenceSeparator")}${t("recycleBinSection.bulk.restoredRenamed", { list: renamed.join(t("common.listSeparator")) })}`, { duration: 12_000 });
      refresh();
    }
  }

  return {
    handleEntryCompleted, selected, toggle, remaining, filterByNode, activeNode, selectedEntries,
    setSelected, runBulk, totalItems, errors, setErrors, visibleEntries, allSelected, navigate, emptyBin,
    bulk, emptying, loading, confirmDelete, setConfirmDelete, confirmEmpty, setConfirmEmpty,
    working: bulk !== null || emptying !== null,
  };
}

function RecycleBinRows({ bin, canDelete }: { bin: ReturnType<typeof useRecycleBin>; canDelete: boolean }) {
  const { t, locale } = useI18n();
  const {
    handleEntryCompleted, selected, toggle, allSelected, selectedEntries, setSelected, visibleEntries, working,
  } = bin;
  const actions = (entry: DeletedEntryProp) => canDelete ? (
    <div className="flex flex-wrap items-start gap-2">
      <RestoreButton deletedAt={entry.deletedAt} deleteBatchId={entry.deleteBatchId} fileEntryId={entry.id} onRefresh={() => handleEntryCompleted(entry)} />
      <PermanentDeleteButton deletedAt={entry.deletedAt} deleteBatchId={entry.deleteBatchId} fileEntryId={entry.id} entryName={entry.name} onRefresh={() => handleEntryCompleted(entry)} />
    </div>
  ) : <span className="text-xs text-[var(--text-muted)]">{t("recycleBinSection.noPermission")}</span>;
  const typeLabel = (entry: DeletedEntryProp) => t(entry.entryType === "DIRECTORY" ? "recycleBinSection.entryType.directory" : "recycleBinSection.entryType.file");
  const sizeLabel = (entry: DeletedEntryProp) => entry.entryType === "DIRECTORY" ? "—" : formatBytes(entry.size);
  const deletedLabel = (entry: DeletedEntryProp) => formatEntryTime(entry.deletedAt ?? null, locale);
  const location = (entry: DeletedEntryProp) => [entry.storageNodeName, `/${entry.relativePath}`].filter(Boolean).join(" · ");
  const contents = (entry: DeletedEntryProp) => entry.entryType === "DIRECTORY" && entry.childCount
    ? <p className="text-xs text-[var(--text-secondary)]">{t("recycleBinSection.contains", { count: entry.childCount })}</p>
    : null;
  const checkbox = (entry: DeletedEntryProp) => canDelete ? (
    <input
      type="checkbox"
      checked={selected.has(entry.id)}
      onChange={() => toggle(entry.id)}
      disabled={working}
      aria-label={t("fileListClient.selectFileAria", { name: entry.name })}
      className="h-4 w-4 cursor-pointer accent-[var(--color-action)]"
    />
  ) : null;

  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[820px] table-fixed text-left text-sm">
          <thead className="border-y border-[var(--border)] bg-[var(--surface-subtle)] text-xs text-[var(--text-muted)]">
            <tr>
              <th scope="col" className="w-10 px-3 py-3">
                {canDelete ? (
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(element) => {
                      if (element) element.indeterminate = selectedEntries.length > 0 && !allSelected;
                    }}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(visibleEntries.map((entry) => entry.id)))}
                    disabled={working}
                    aria-label={t("recycleBinSection.bulk.selectAll")}
                    className="h-4 w-4 cursor-pointer accent-[var(--color-action)]"
                  />
                ) : null}
              </th>
              <th scope="col" className="w-[34%] px-3 py-3 font-medium">{t("recycleBinSection.table.name")}</th>
              <th scope="col" className="w-[16%] px-3 py-3 font-medium">{t("recycleBinSection.table.deletedAt")}</th>
              <th scope="col" className="w-[10%] px-3 py-3 font-medium">{t("recycleBinSection.table.size")}</th>
              <th scope="col" className="w-[40%] px-3 py-3 font-medium">{t("recycleBinSection.table.actions")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border)]">
            {visibleEntries.map((entry) => (
              <tr key={entry.id} className={selected.has(entry.id) ? "bg-[var(--accent-bg)]" : "hover:bg-[var(--surface-hover)]"}>
                <td className="px-3 py-3 align-middle">{checkbox(entry)}</td>
                <td className="px-3 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <FileTypeIcon entry={{ entryType: entry.entryType, mimeType: entry.mimeType, name: entry.name }} size={24} className="shrink-0" />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[var(--text-primary)]" title={entry.name}>{entry.name}</p>
                      <p className="truncate text-xs text-[var(--text-muted)]" title={location(entry)}>{location(entry)}</p>
                      {contents(entry)}
                    </div>
                  </div>
                </td>
                <td className="px-3 py-3 text-xs tabular-nums text-[var(--text-secondary)]">{deletedLabel(entry)}</td>
                <td className="px-3 py-3 text-xs tabular-nums text-[var(--text-secondary)]">{sizeLabel(entry)}</td>
                <td className="px-3 py-2.5">{actions(entry)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="divide-y divide-[var(--border)] border-t border-[var(--border)] md:hidden">
        {visibleEntries.map((entry) => (
          <li key={entry.id} className="flex min-w-0 gap-3 py-4">
            <div className="pt-1">{checkbox(entry)}</div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2.5">
                <FileTypeIcon entry={{ entryType: entry.entryType, mimeType: entry.mimeType, name: entry.name }} size={22} className="shrink-0" />
                <p className="min-w-0 break-words font-medium text-[var(--text-primary)]">{entry.name}</p>
              </div>
              <p className="mt-1 break-all text-xs text-[var(--text-muted)]">{location(entry)}</p>
              {contents(entry)}
              <p className="my-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
                <span>{typeLabel(entry)}</span>
                <span>{sizeLabel(entry)}</span>
                <span>{deletedLabel(entry)}</span>
              </p>
              {actions(entry)}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

export function RecycleBinSectionClient(props: RecycleBinProps) {
  const { canDelete, pagination, nodes = [], nodeId = null, entryId = null } = props;
  const { t } = useI18n();
  const bin = useRecycleBin(props);
  const {
    loading, working, remaining, filterByNode, activeNode, emptying, setConfirmEmpty, selectedEntries,
    setSelected, bulk, runBulk, setConfirmDelete, totalItems, errors, setErrors, visibleEntries,
    navigate, confirmDelete, confirmEmpty, emptyBin,
  } = bin;

  return (
    <section aria-label={t("recycleBinSection.title")} aria-busy={loading || working} className="mt-6 flex min-w-0 flex-col gap-4">
      {nodes.length > 1 || nodeId || (canDelete && remaining > 0) ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {nodes.length > 1 || nodeId ? (
            <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
              <span>{t("recycleBinSection.filter.node")}</span>
              <select
                className={cn(UI_INPUT, "h-9 w-auto max-w-[16rem]")}
                value={nodeId ?? ""}
                disabled={working}
                onChange={(event) => filterByNode(event.currentTarget.value)}
              >
                <option value="">{t("recycleBinSection.filter.allNodes")}</option>
                {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
                {nodeId && !activeNode ? <option value={nodeId}>{nodeId}</option> : null}
              </select>
            </label>
          ) : <span />}
          {canDelete && remaining > 0 ? (
            <ActionButton size="sm" variant="danger" icon={<Trash2 aria-hidden />} loading={emptying !== null} disabled={working} onClick={() => setConfirmEmpty(true)}>
              {emptying !== null ? t("recycleBinSection.emptyBin.progress", { count: emptying }) : t("recycleBinSection.emptyBin.action")}
            </ActionButton>
          ) : null}
        </div>
      ) : null}
      {entryId ? (
        <Notice tone="info" title={t("recycleBinSection.oneEntry.title")}>
          <ActionButton size="sm" variant="secondary" disabled={working} onClick={() => filterByNode(nodeId)}>
            {t("recycleBinSection.oneEntry.showAll")}
          </ActionButton>
        </Notice>
      ) : null}
      <div className="flex min-h-9 flex-wrap items-center gap-2">
        {selectedEntries.length > 0 ? (
          <div role="region" aria-label={t("recycleBinSection.bulk.region")} className="flex flex-wrap items-center gap-2">
            <ActionButton size="sm" variant="ghost" square aria-label={t("filesPage.batchToolbar.clearSelection")} disabled={working} onClick={() => setSelected(new Set())}>
              <X aria-hidden />
            </ActionButton>
            <span className="text-sm font-medium text-[var(--text-primary)]">{t("filesPage.batchToolbar.selectedCount", { count: selectedEntries.length })}</span>
            <ActionButton size="sm" variant="secondary" icon={<RotateCcw aria-hidden />} loading={bulk?.action === "restore"} disabled={working} onClick={() => void runBulk("restore")}>
              {bulk?.action === "restore" ? t("recycleBinSection.bulk.progress", { done: bulk.done, total: bulk.total }) : t("recycleBinSection.bulk.restore")}
            </ActionButton>
            <ActionButton size="sm" variant="danger" icon={<Trash2 aria-hidden />} loading={bulk?.action === "delete"} disabled={working} onClick={() => setConfirmDelete(true)}>
              {bulk?.action === "delete" ? t("recycleBinSection.bulk.progress", { done: bulk.done, total: bulk.total }) : t("recycleBinSection.bulk.delete")}
            </ActionButton>
          </div>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">{t("recycleBinSection.summary", { count: totalItems })}</p>
        )}
      </div>
      {errors.length ? (
        <Notice tone="warning" title={t("recycleBinSection.bulk.failures", { count: errors.length })} onDismiss={() => setErrors([])} dismissLabel={t("common.close")}>
          <ul className="max-h-32 overflow-y-auto text-xs">
            {errors.map((error) => <li key={error} className="break-all">{error}</li>)}
          </ul>
        </Notice>
      ) : null}
      {visibleEntries.length === 0 ? (
        totalItems === 0 ? (
          <div data-empty-state className="flex flex-col items-center gap-3 border-y border-[var(--border)] px-6 py-14 text-center">
            <span aria-hidden="true" className="grid h-14 w-14 place-items-center rounded-full bg-[var(--surface-subtle)] text-[var(--text-muted)]"><Trash2 size={24} /></span>
            <p className="text-sm text-[var(--text-muted)]">{t("recycleBinSection.empty")}</p>
          </div>
        ) : (
          <InlineLoading label={t("common.loading")} className="border-y border-[var(--border)] py-8" />
        )
      ) : (
        <RecycleBinRows bin={bin} canDelete={canDelete} />
      )}
      {pagination ? <Pagination {...pagination} loading={loading} onPageChange={navigate} onPageSizeChange={(size) => navigate(1, size)} /> : null}
      <ConfirmDialog
        open={confirmDelete}
        title={t("recycleBinSection.bulk.delete")}
        description={t("recycleBinSection.bulk.confirmDelete", { count: selectedEntries.length })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("filesPage.actions.permanentDelete")}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          void runBulk("delete");
        }}
      />
      <ConfirmDialog
        open={confirmEmpty}
        title={t("recycleBinSection.emptyBin.action")}
        description={activeNode
          ? t("recycleBinSection.emptyBin.confirmNode", { count: totalItems, node: activeNode.name })
          : t("recycleBinSection.emptyBin.confirmAll", { count: totalItems })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("recycleBinSection.emptyBin.action")}
        onCancel={() => setConfirmEmpty(false)}
        onConfirm={() => {
          setConfirmEmpty(false);
          void emptyBin();
        }}
      />
    </section>
  );
}
