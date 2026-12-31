"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { Check, Copy, Upload } from "@/components/icons";
import { Card } from "@/components/page-shell";
import { normalizeRelativePath } from "@/components/storage/file-upload-helpers";
import { InterruptedQuickShares } from "@/components/storage/interrupted-uploads";
import { useQuickShares } from "@/components/storage/quick-share-provider";
import { UploadQueueItems } from "@/components/storage/storage-upload-provider";
import { ShareReceiptNotice } from "@/components/storage/share-receipt";
import { Notice, Spinner } from "@/components/ui-primitives";
import { useCopyFeedback } from "@/lib/hooks/use-copy-feedback";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { pickPreferredStorageNode } from "@/lib/storage/client";
import { UI_INPUT } from "@/lib/ui/classes";
import { randomId } from "@/lib/ui/random-id";

type UploadNode = { id: string; name: string; isDefault: boolean; healthStatus?: string | null };

export function QuickShare({ nodes, directory }: { nodes: UploadNode[]; directory: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [nodeId, setNodeId] = useState(pickPreferredStorageNode(nodes)?.id);
  const node = nodes.find(item => item.id === nodeId);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const { queue, enqueue, pending, links, retry, hideLinks, stopWaiting, dismiss } = useQuickShares();
  const copying = useCopyFeedback(2000);

  // A batch should refresh the records together, even if one upload has been paused.
  const published = links.filter(result => result.url).length;
  useEffect(() => {
    if (!published) return;
    const timer = setTimeout(() => router.refresh(), 350);
    return () => clearTimeout(timer);
  }, [published, router]);

  function upload(files: File[]) {
    if (!node || !files.length) return;
    if (files.length > SHARE_BATCH_MAX) {
      setError(t("sharesPage.quick.limit", { max: SHARE_BATCH_MAX }));
      return;
    }
    setError("");
    try {
      // A single drop can contain namesakes from different folders. Preserve both original names.
      const requests = files.map(file => {
        const path = normalizeRelativePath(`${directory}/${randomId()}/${file.name}`);
        if (!path.ok) throw new Error(t(`fileUploadDropzone.pathError.${path.reason}`));
        return { file, path: path.path, replace: false };
      });
      enqueue(requests, node.id);
    } catch (cause) {
      const message = getErrorMessage(cause, t("fileUploadDropzone.errorUpload"));
      setError(message.startsWith("storageUpload.") ? t(message) : message);
    }
  }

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
          upload(Array.from(event.currentTarget.files ?? []));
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
          upload(Array.from(event.dataTransfer.files));
        }}
      >
        <Upload aria-hidden />
        <span className="text-sm font-medium">{t("sharesPage.quick.upload")}</span>
      </button>
      {node && <p className="mt-2 break-words text-xs text-[var(--text-muted)]">{t("sharesPage.quick.destination", { node: node.name, directory })}</p>}
      {error && <Notice tone="danger" compact className="mt-2">{error}</Notice>}
      <InterruptedQuickShares queue={queue} nodes={nodes} onShare={enqueue} />
      {pending.length > 0 && <UploadQueueItems queue={queue} ids={pending} />}
      {links.length > 0 && (
        <div aria-live="polite" className="mt-3 max-h-96 space-y-2 overflow-y-auto">
          {published > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[var(--text-secondary)]">{t("sharesPage.quick.copyNow")}</p>
              <ActionButton size="sm" variant="ghost" onClick={() => { hideLinks(); router.refresh(); }}>
                {t("sharesPage.quick.hide")}
              </ActionButton>
            </div>
          )}
          {links.map(({ file, url, error: linkError, waiting, stopped, receipt }) => {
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
                ) : linkError !== undefined || stopped ? (
                  <>
                    <Notice tone={stopped ? "info" : "danger"} compact>
                      <p className="break-all">{stopped ? t("sharesPage.quick.stopped", { path: file.path })
                        : `${t("sharesPage.quick.linkError", { path: file.path })} ${linkError || t("sharesPage.create.errorFallback")}`}</p>
                    </Notice>
                    <ShareReceiptNotice receipt={receipt} />
                    {!receipt?.committed && <ActionButton size="sm" variant="secondary" onClick={() => void retry(file)}>{t("sharesPage.quick.retry")}</ActionButton>}
                    <ActionButton size="sm" variant="ghost" onClick={() => dismiss(file.id)}>{t("sharesPage.quick.dismiss")}</ActionButton>
                  </>
                ) : waiting ? (
                  <div className="text-xs text-[var(--text-secondary)]">
                    {t("sharesPage.quick.waiting")}
                    <ActionButton size="sm" variant="ghost" onClick={() => stopWaiting(file.id)}>{t("sharesPage.quick.stop")}</ActionButton>
                  </div>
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
