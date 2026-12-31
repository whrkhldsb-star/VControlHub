"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  ChevronRight,
  Pause,
  Play,
  RefreshCw as RotateCcw,
  Upload,
  X,
  Trash2,
} from "@/components/icons";
import { usePathname } from "next/navigation";
import { InterruptedUploadRows, useInterruptedUploads } from "./interrupted-uploads";
import { StorageUploadQueue, type QueuedUpload } from "./storage-upload-queue";
import { endScopeSwitchRelease, getActiveWorkSnapshot, isScopeSwitchReleasing, registerActiveWork } from "@/lib/forms/active-work-guard";
import { useI18n } from "@/lib/i18n/use-locale";
import { IconButton } from "@/components/ui-primitives";
import { ButtonLink } from "@/components/action-button";
import { cn } from "@/lib/ui/cn";
import type { DraftIdentity } from "@/lib/http/api-client";

const Context = createContext<StorageUploadQueue | null>(null);
const EMPTY: ReturnType<StorageUploadQueue["getSnapshot"]> = [];
const serverSnapshot = () => EMPTY;

const ACTIVE_STATES = new Set<QueuedUpload["state"]>(["pending", "uploading", "finalizing", "paused", "cancelling"]);
const FAILED_STATES = new Set<QueuedUpload["state"]>(["error", "cancel-error", "unknown"]);

export function useStorageIdentity() {
  return useContext(Context)?.identity;
}

export function useStorageUploads() {
  const shared = useContext(Context);
  const queue = useMemo(() => shared ?? new StorageUploadQueue(), [shared]);
  const disposal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (shared) return;
    clearTimeout(disposal.current);
    return () => {
      disposal.current = setTimeout(() => queue.dispose(), 0);
    };
  }, [shared, queue]);
  return queue;
}

/**
 * Upload progress, as a floating panel like a desktop drive's: it follows the
 * user across pages, folds to its header, and clears itself on request once
 * nothing is running. It sits bottom-left beside the sidebar so it never
 * covers the toasts in the bottom-right corner.
 */
export function StorageUploadStatus() {
  const queue = useStorageUploads();
  const { t } = useI18n();
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot, serverSnapshot);
  const [collapsed, setCollapsed] = useState(false);
  // Cut-off uploads wait where files are; the panel does not follow the person to every page for them alone.
  const path = usePathname();
  const visible = path === "/files" || path?.startsWith("/files/") || (path !== "/shares" && items.length > 0);
  const { rows: interrupted, remove, loadMore } = useInterruptedUploads(queue, items, visible);
  if (!items.length && !interrupted.length) return null;
  const active = items.filter((item) => ACTIVE_STATES.has(item.state));
  const canClear = items.some((item) => queue.canClear(item));
  const failed = items.filter((item) => FAILED_STATES.has(item.state)).length;
  const done = items.filter((item) => item.state === "success").length;
  const counted = items.filter((item) => item.state !== "cancelled");
  const percent = counted.length
    ? Math.round(counted.reduce((sum, item) => sum + (item.state === "success" ? 100 : item.percent), 0) / counted.length)
    : 100;
  // Paused files are waiting for the person, not uploading: one paused file read "uploading 1 file".
  const paused = active.filter((item) => item.state === "paused").length;
  const running = active.length - paused;
  const title = running
    ? paused
      ? t("storageUpload.activeAndPausedCount", { count: running, paused })
      : t("storageUpload.activeCount", { count: running })
    : paused
      ? t("storageUpload.pausedCount", { count: paused })
      : failed
        ? t("storageUpload.failedCount", { count: failed })
        : items.length
          ? t("storageUpload.doneCount", { count: done })
          : t("storageUpload.interruptedCount", { count: interrupted.length });
  return (
    <section
      role="region"
      aria-label={t("storageUpload.title")}
      data-popover=""
      data-upload-panel=""
      className="fixed inset-x-2 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] w-auto !p-0 sm:right-auto sm:w-[23rem] lg:bottom-5 lg:left-[calc(var(--sidebar-current)+1.25rem)]"
    >
      <div className="flex items-center gap-2 px-3 py-2.5">
        <span aria-hidden="true" className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-full", failed && !active.length ? "bg-[var(--danger-bg)] text-[var(--danger)]" : "bg-[var(--accent-bg)] text-[var(--accent)]")}>
          <Upload size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-[var(--text-primary)]">{title}</p>
          {items.length ? (
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]" role="progressbar" aria-label={t("storageUpload.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className={cn("h-full rounded-full transition-[width]", failed && !active.length ? "bg-[var(--danger)]" : "bg-[var(--color-action)]")} style={{ width: `${percent}%` }} />
            </div>
          ) : null}
        </div>
        <IconButton label={t(collapsed ? "storageUpload.expand" : "storageUpload.collapse")} aria-expanded={!collapsed} onClick={() => setCollapsed((value) => !value)} className="h-8 w-8 shrink-0">
          <ChevronRight size={16} className={cn("transition-transform", collapsed ? "-rotate-90" : "rotate-90")} aria-hidden />
        </IconButton>
        {canClear && !active.length ? (
          <IconButton label={t("storageUpload.clear")} onClick={() => queue.clearFinished()} className="h-8 w-8 shrink-0">
            <X size={16} aria-hidden />
          </IconButton>
        ) : null}
      </div>
      {collapsed ? null : (
        <div className="border-t border-[var(--border-subtle)] px-3">
          {interrupted.length ? <InterruptedUploadRows queue={queue} rows={interrupted} onRemove={remove} loadMore={loadMore} /> : null}
          {items.length ? <UploadQueueItems queue={queue} /> : null}
          {canClear && active.length > 0 ? (
            <div className="flex justify-end border-t border-[var(--border-subtle)] py-1.5">
              <button type="button" onClick={() => queue.clearFinished()} className="inline-flex items-center gap-1.5 rounded-[var(--radius-control)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]">
                <Trash2 size={13} aria-hidden />
                {t("storageUpload.clear")}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}

function retryLabel(item: QueuedUpload) {
  if (item.state === "paused") return "storageUpload.resume";
  if (item.state === "unknown") return "storageUpload.retryUnknown";
  return item.conflict ? "storageUpload.replace" : "storageUpload.retry";
}

export function UploadQueueItems({
  queue,
  ids,
}: {
  queue: StorageUploadQueue;
  ids?: string[];
}) {
  const items = useSyncExternalStore(
    queue.subscribe,
    queue.getSnapshot,
    serverSnapshot,
  );
  const { t } = useI18n();
  const visible = ids ? items.filter((item) => ids.includes(item.id)) : items;
  return (
    <ul className="max-h-72 divide-y divide-[var(--border-subtle)] overflow-y-auto text-sm">
      {visible.map((item) => (
        <li key={item.id} className="flex min-w-0 items-center gap-3 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[var(--text-primary)]" title={item.path}>{item.name}</p>
            <p className={cn("break-words text-xs", FAILED_STATES.has(item.state) ? "text-[var(--danger)]" : "text-[var(--text-secondary)]")}>
              {t(`fileUploadDropzone.status.${item.state}`)}
              {item.state === "uploading" ? ` ${item.percent}%` : ""}
            </p>
            {item.error ? (
              <p className="break-words text-xs text-[var(--danger)]">
                {item.error.startsWith("storageUpload.") ? t(item.error) : item.error}
              </p>
            ) : null}
            {item.recycleBinEntryId ? (
              <ButtonLink
                size="sm"
                variant="ghost"
                className="mt-1"
                href={`/files/recycle-bin?${new URLSearchParams({ nodeId: item.nodeId, entry: item.recycleBinEntryId })}`}
                icon={<Trash2 aria-hidden />}
              >
                {t("storageUpload.openRecycleBin")}
              </ButtonLink>
            ) : null}
            {item.notice && !item.error ? (
              <p className="break-words text-xs text-[var(--text-secondary)]">{t(item.notice)}</p>
            ) : null}
            {ACTIVE_STATES.has(item.state) ? (
              <progress
                aria-label={item.name}
                value={item.percent}
                max={100}
                className="mt-1 h-1 w-full accent-[var(--color-action)]"
              />
            ) : null}
          </div>
          <div className="flex shrink-0 gap-0.5">
            {["pending", "uploading"].includes(item.state) ? (
              <IconButton label={t("storageUpload.pause")} title={t("storageUpload.pause")} className="h-8 w-8" onClick={() => queue.pause(item.id)}>
                <Pause size={15} aria-hidden />
              </IconButton>
            ) : null}
            {["paused", "error", "cancel-error", "unknown"].includes(item.state) ? (
              <IconButton
                label={t(retryLabel(item))}
                title={t(retryLabel(item))}
                disabled={queue.isSettling(item.id)}
                className="h-8 w-8 disabled:opacity-40"
                onClick={() => (item.state === "unknown" ? queue.retryUnknown(item.id) : queue.resume(item.id))}
              >
                {item.state === "paused" ? <Play size={15} aria-hidden /> : <RotateCcw size={15} aria-hidden />}
              </IconButton>
            ) : null}
            {["pending", "uploading", "paused", "error"].includes(item.state) ? (
              <IconButton label={t("storageUpload.cancel")} title={t("storageUpload.cancel")} className="h-8 w-8" onClick={() => queue.cancel(item.id)}>
                <X size={15} aria-hidden />
              </IconButton>
            ) : null}
            {item.state === "unknown" ? (
              <IconButton label={t("storageUpload.dismiss")} title={t("storageUpload.dismiss")} disabled={queue.isSettling(item.id)} className="h-8 w-8 disabled:opacity-40" onClick={() => queue.dismiss(item.id)}>
                <X size={15} aria-hidden />
              </IconButton>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function StorageUploadProvider({
  children,
  scope,
  identity,
}: {
  children: ReactNode;
  scope: string;
  identity?: DraftIdentity;
}) {
  const [queue] = useState(() => new StorageUploadQueue(scope, identity));
  const disposal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(disposal.current);
    // StorageUploadProvider is keyed by `userId:currentTeamId` in the workspace:
    // mounting a new instance means the incoming customer scope is live, so
    // re-arm unload/navigation guards immediately rather than waiting for the timer.
    if (isScopeSwitchReleasing()) {
      queueMicrotask(() => endScopeSwitchRelease());
    }
    const countIncomplete = () =>
      queue
        .getSnapshot()
        .filter(
          (item) => !["success", "cancelled", "unknown"].includes(item.state),
        ).length;
    let unregisterWork = registerActiveWork("upload", countIncomplete());
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (isScopeSwitchReleasing()) return;
      // A quick share may still be publishing its link after the last byte was written.
      if (getActiveWorkSnapshot().activeUploads > 0) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    const completed = new Set<string>();
    const unsubscribe = queue.subscribe(() => {
      unregisterWork();
      unregisterWork = registerActiveWork("upload", countIncomplete());
      for (const item of queue.getSnapshot())
        if (item.state === "success" && !completed.has(item.id)) {
          completed.add(item.id);
          window.dispatchEvent(
            new CustomEvent("storage-upload-completed", {
              detail: { nodeId: item.nodeId },
            }),
          );
        }
    });
    return () => {
      unregisterWork();
      unsubscribe();
      window.removeEventListener("beforeunload", beforeUnload);
      disposal.current = setTimeout(() => queue.dispose(), 0);
    };
  }, [queue]);
  return <Context.Provider value={queue}>{children}</Context.Provider>;
}
