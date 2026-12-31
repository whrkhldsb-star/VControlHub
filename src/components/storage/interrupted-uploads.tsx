"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { ActionButton } from "@/components/action-button";
import { discardInterruptedUpload, listInterruptedUploads, matchInterruptedUpload, type InterruptedUpload } from "@/components/upload/interrupted-uploads";
import { formatBytes } from "@/lib/format/bytes";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { QueuedUpload, StorageUploadQueue, UploadRequest } from "./storage-upload-queue";

/**
 * Uploads that a reload or a closed tab cut off. The page lost the files, so each one is chosen again; what had
 * arrived stays and only the rest is sent. An upload of the same place that is in the queue by now replaces its row.
 */
export function useInterruptedUploads(queue: StorageUploadQueue, items: readonly QueuedUpload[], visible: boolean, quickOnly = false) {
  const [uploads, setUploads] = useState<InterruptedUpload[]>([]);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    listInterruptedUploads(queue.scope, controller.signal, quickOnly)
      .then((found) => {
        if (!controller.signal.aborted) setUploads((previous) => previous.length || found.length ? found : previous);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [queue, visible, quickOnly]);
  const rows = visible ? uploads.filter((upload) => !items.some((item) => item.nodeId === upload.nodeId && item.path === upload.path)) : [];
  return { rows, remove: (upload: InterruptedUpload) => setUploads((current) => current.filter((row) => row.key !== upload.key)) };
}

type ResumeShare = (files: UploadRequest[], nodeId: string) => void;

export function InterruptedQuickShares({ queue, nodes, onShare }: {
  queue: StorageUploadQueue;
  nodes: { id: string }[];
  onShare: ResumeShare;
}) {
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const { rows, remove } = useInterruptedUploads(queue, items, true, true);
  const available = rows.filter(row => row.quickShare && nodes.some(node => node.id === row.nodeId));
  if (!available.length) return null;
  return <InterruptedUploadRows queue={queue} rows={available} onShare={onShare} onRemove={remove} />;
}

export function InterruptedUploadRows({ queue, rows, onRemove, onShare }: {
  queue: StorageUploadQueue;
  rows: InterruptedUpload[];
  onRemove: (upload: InterruptedUpload) => void;
  onShare?: ResumeShare;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const chosen = useRef<InterruptedUpload | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ key: string; text: string } | null>(null);

  const run = async (upload: InterruptedUpload, action: () => Promise<string | null>) => {
    setBusyKey(upload.key);
    setProblem(null);
    try {
      const text = await action();
      if (text) setProblem({ key: upload.key, text });
      else onRemove(upload);
    } catch (error) {
      setProblem({ key: upload.key, text: getErrorMessage(error, t("storageUpload.interruptedFailed")) });
    } finally {
      setBusyKey(null);
    }
  };
  const choose = (upload: InterruptedUpload) => {
    chosen.current = upload;
    input.current?.click();
  };
  const resume = (upload: InterruptedUpload, file: File) => run(upload, async () => {
    const same = await matchInterruptedUpload(upload, file);
    if (!same) return t("storageUpload.interruptedOther", { name: upload.filename, size: formatBytes(upload.size) });
    const requests = [{ file: same, path: upload.path, replace: upload.replace }];
    if (onShare && upload.quickShare) onShare(requests, upload.nodeId);
    else queue.enqueue(requests, upload.nodeId);
    return null;
  });

  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file && chosen.current) void resume(chosen.current, file);
        }}
      />
      <ul className="max-h-72 divide-y divide-[var(--border-subtle)] overflow-y-auto text-sm">
        {rows.map((upload) => (
          <li key={upload.key} className="min-w-0 py-2.5">
            <p className="truncate text-[var(--text-primary)]" title={`/${upload.path}`}>{upload.filename}</p>
            <p className="text-xs leading-5 text-[var(--text-secondary)]">{t("storageUpload.interrupted", { percent: upload.percent })}</p>
            {problem?.key === upload.key ? <p role="alert" className="break-words text-xs text-[var(--danger)]">{problem.text}</p> : null}
            <div className="mt-1.5 flex flex-wrap gap-2">
              <ActionButton size="sm" variant="secondary" loading={busyKey === upload.key} disabled={busyKey !== null} onClick={() => choose(upload)}>
                {t(onShare ? "sharesPage.quick.resume" : "storageUpload.interruptedChoose")}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" disabled={busyKey !== null} onClick={() => void run(upload, async () => { await discardInterruptedUpload(upload); return null; })}>
                {t("storageUpload.interruptedDiscard")}
              </ActionButton>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
