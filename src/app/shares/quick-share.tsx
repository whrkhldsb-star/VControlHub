"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { Check, Copy, Upload } from "@/components/icons";
import { Card } from "@/components/page-shell";
import { normalizeRelativePath } from "@/components/storage/file-upload-helpers";
import { UploadQueueItems, useStorageUploads } from "@/components/storage/storage-upload-provider";
import { Notice, Spinner } from "@/components/ui-primitives";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { pickPreferredStorageNode } from "@/lib/storage/client";
import { UI_INPUT } from "@/lib/ui/classes";
import { randomId } from "@/lib/ui/random-id";

type UploadNode = { id: string; name: string; isDefault: boolean; healthStatus?: string | null };
type UploadedFile = { id: string; nodeId: string; path: string };
type ShareResult = { file: UploadedFile; url?: string; error?: string };

function useQuickShares() {
  const { t } = useI18n();
  const router = useRouter();
  const queue = useStorageUploads();
  const [ids, setIds] = useState<string[]>([]);
  const [results, setResults] = useState<Record<string, ShareResult>>({});
  const [error, setError] = useState("");
  const started = useRef(new Set<string>());

  const createLink = useCallback(async (file: UploadedFile) => {
    if (started.current.has(file.id)) return;
    started.current.add(file.id);
    const show = (result: ShareResult) => setResults(current => ({ ...current, [file.id]: result }));
    show({ file });
    try {
      const { token } = await api.post<{ token: string }>("/api/share-links", {
        storageNodeId: file.nodeId, path: file.path, entryType: "FILE", quick: true,
      });
      show({ file, url: `${window.location.origin}/share/${token}` });
    } catch (cause) {
      show({ file, error: getErrorMessage(cause, t("sharesPage.create.errorFallback")) });
    }
  }, [t]);

  // A batch should refresh the records together, even if one upload has been paused.
  const published = Object.values(results).filter(result => result.url).length;
  useEffect(() => {
    if (!published) return;
    const timer = setTimeout(() => router.refresh(), 350);
    return () => clearTimeout(timer);
  }, [published, router]);

  useEffect(() => {
    if (!ids.length) return;
    const tracked = new Set(ids);
    // The queue also carries uploads from Files. Only a confirmed write from this panel can publish a link.
    const check = () => {
      for (const item of queue.getSnapshot()) {
        if (item.state === "success" && tracked.delete(item.id)) void createLink(item);
      }
    };
    const unsubscribe = queue.subscribe(check);
    check();
    return unsubscribe;
  }, [queue, ids, createLink]);

  function upload(files: File[], nodeId: string, directory: string) {
    if (!files.length) return;
    if (files.length > SHARE_BATCH_MAX) {
      setError(t("sharesPage.quick.limit", { max: SHARE_BATCH_MAX }));
      return;
    }
    setError("");
    try {
      // Separate batches keep the original download names without ever reusing a previous link's target.
      const folder = `${directory}/${randomId()}`;
      const requests = files.map(file => {
        const path = normalizeRelativePath(`${folder}/${file.name}`);
        if (!path.ok) throw new Error(t(`fileUploadDropzone.pathError.${path.reason}`));
        return { file, path: path.path, replace: false };
      });
      const next = queue.enqueue(requests, nodeId);
      setIds(current => [...next, ...current]);
    } catch (cause) {
      const message = getErrorMessage(cause, t("fileUploadDropzone.errorUpload"));
      setError(message.startsWith("storageUpload.") ? t(message) : message);
    }
  }

  function retry(file: UploadedFile) {
    started.current.delete(file.id);
    void createLink(file);
  }

  return {
    queue, upload, retry, error, setError,
    pending: ids.filter(id => !results[id]),
    links: ids.flatMap(id => results[id] ?? []),
  };
}

export function QuickShare({ nodes, directory }: { nodes: UploadNode[]; directory: string }) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [nodeId, setNodeId] = useState(pickPreferredStorageNode(nodes)?.id);
  const node = nodes.find(item => item.id === nodeId);
  const [dragging, setDragging] = useState(false);
  const { queue, upload, retry, error, setError, pending, links } = useQuickShares();
  const copying = useCopyFeedback(2000);

  return (
    <Card
      as="section" className="mb-5" aria-label={t("sharesPage.quick.title")}
      title={t("sharesPage.quick.title")}
      description={t("sharesPage.quick.description", { hours: QUICK_SHARE_DEFAULT_EXPIRY_HOURS })}
      actions={nodes.length > 1 || !node ? (
        <select
          aria-label={t("fileUploadDropzone.uploadToNode")}
          value={node?.id ?? ""} onChange={event => setNodeId(event.target.value)}
          className={`${UI_INPUT} max-w-full sm:max-w-xs`}
        >
          {!node && <option value="">{t("fileUploadDropzone.selectStorageNode")}</option>}
          {nodes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      ) : undefined}
    >
      <input
        ref={input} type="file" multiple hidden aria-label={t("sharesPage.quick.upload")}
        onChange={event => {
          if (node) upload(Array.from(event.currentTarget.files ?? []), node.id, directory);
          event.currentTarget.value = "";
        }}
      />
      <button
        type="button" data-dropzone="" data-drag-over={dragging ? "" : undefined}
        className="sm:flex-row" disabled={!node}
        onClick={() => input.current?.click()}
        onDragOver={event => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={event => {
          event.preventDefault();
          setDragging(false);
          if (!node) return;
          if (Array.from(event.dataTransfer.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
            setError(t("sharesPage.quick.filesOnly"));
            return;
          }
          upload(Array.from(event.dataTransfer.files), node.id, directory);
        }}
      >
        <Upload aria-hidden />
        <span className="text-sm font-medium">{t("sharesPage.quick.upload")}</span>
      </button>
      {node && <p className="mt-2 break-words text-xs text-[var(--text-muted)]">{t("sharesPage.quick.destination", { node: node.name, directory })}</p>}
      {error && <Notice tone="danger" compact className="mt-2">{error}</Notice>}
      {pending.length > 0 && <UploadQueueItems queue={queue} ids={pending} />}
      {links.length > 0 && (
        <div aria-live="polite" className="mt-3 max-h-96 space-y-2 overflow-y-auto">
          {links.some(link => link.url) && <p className="text-xs text-[var(--text-secondary)]">{t("shares.copyNow")}</p>}
          {links.map(({ file, url, error: linkError }) => {
            const feedback = copying.feedback?.key === file.id ? copying.feedback.outcome : null;
            return (
              <div key={file.id} data-inset="" className="min-w-0 space-y-2 p-3">
                <p className="truncate text-sm font-medium" title={file.path}>{file.path.split("/").pop()}</p>
                {url ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <a href={url} target="_blank" rel="noreferrer" className="ui-mono min-w-0 flex-1 basis-48 select-all break-all text-xs text-[var(--accent)] hover:underline">{url}</a>
                    <ActionButton size="sm" variant="secondary" icon={feedback === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />} onClick={() => void copying.copy(url, file.id)}>
                      {t(feedback === "copied" ? "sharesPage.button.copied" : "sharesPage.button.copy")}
                    </ActionButton>
                  </div>
                ) : linkError ? (
                  <Notice tone="danger" compact>
                    <p className="break-all">{t("sharesPage.quick.linkError", { path: file.path })} {linkError}</p>
                    <ActionButton className="mt-2" size="sm" variant="secondary" onClick={() => retry(file)}>{t("sharesPage.quick.retry")}</ActionButton>
                  </Notice>
                ) : <Spinner size="sm" label={t("sharesPage.picker.creating")} />}
                {feedback === "failed" && <Notice tone="danger" compact>{t("sharesPage.picker.copyError")}</Notice>}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
