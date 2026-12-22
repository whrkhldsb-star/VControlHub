"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { formatBytes } from "@/lib/format/bytes";
import type { previewPlatformRetention } from "@/lib/backup/service";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { NumberInput } from "@/components/ui/number-input";
import { operationTaskHref } from "@/lib/ui/deep-links";

type Preview = Awaited<ReturnType<typeof previewPlatformRetention>>;

export function RetentionButton() {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  // Busy from the first click: a second click in the same frame still sees the old `pending`.
  const inFlight = useRef(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [olderThanDays, setOlderThanDays] = useState(30);
  const [keepLatestPerType, setKeepLatestPerType] = useState(3);
  const [preview, setPreview] = useState<Preview | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || preview?.total === 0) return;
    inFlight.current = true;
    setPending(true);
    setTaskId(null);
    setError(null);
    try {
      if (!preview) {
        const query = new URLSearchParams({ olderThanDays: String(olderThanDays), keepLatestPerType: String(keepLatestPerType) });
        setPreview(await api.get<Preview>(`/api/backups/retention?${query}`));
        return;
      }
      setPreview(null);
      const result = await api.post<{ taskId?: string }>("/api/backups/retention", { olderThanDays, keepLatestPerType });
      setTaskId(result?.taskId ?? null);
      router.refresh();
    } catch (submitError) {
      setError(getErrorMessage(submitError, t("backupsPage.retention.error")));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="grid gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="ui-label grid gap-1">
          <span>{t("backupsPage.retention.daysLabel")}</span>
          <NumberInput
            min={1}
            max={3650}
            integer
            value={olderThanDays}
            onValueChange={(next) => { setPreview(null); setOlderThanDays(next); }}
            className="w-24 text-sm"
            disabled={pending}
          />
        </label>
        <label className="ui-label grid gap-1">
          <span>{t("backupsPage.retention.keepLatestLabel")}</span>
          <NumberInput
            min={0}
            max={1000}
            integer
            value={keepLatestPerType}
            onValueChange={(next) => { setPreview(null); setKeepLatestPerType(next); }}
            className="w-24 text-sm"
            disabled={pending}
          />
        </label>
        <ActionButton size="sm" variant={preview ? "warning" : "outline"}
          type="submit"
          disabled={pending || preview?.total === 0}>
          {pending ? t("backupsPage.retention.pending") : preview ? t("backupsPage.retention.confirmSubmit") : t("backupsPage.retention.submit")}
        </ActionButton>
        {preview ? (
          <ActionButton size="sm" variant="secondary" type="button" onClick={() => setPreview(null)}>
            {t("common.cancel")}
          </ActionButton>
        ) : null}
      </div>
      <p className="text-xs leading-5 text-[var(--text-secondary)]">
        {t("backupsPage.retention.matchInfo", { days: olderThanDays, keep: keepLatestPerType })}
      </p>
      {preview && (
        <p role="alert" className="text-xs leading-5 text-[var(--warning)]">
          {t("backupsPage.retention.confirmWarning", {
            completed: preview.counts.COMPLETED, failed: preview.counts.FAILED,
            voided: preview.counts.VOIDED, pruning: preview.counts.PRUNING, size: formatBytes(preview.bytes),
          })}
        </p>
      )}
      {taskId && (
        <p role="status" className="text-xs text-[var(--success)]">
          {t("backupsPage.retention.queued", { taskId })} <Link href={operationTaskHref(taskId)} className="underline">{t("backupsPage.retry.taskCenter")}</Link>
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">{t("backupsPage.retention.error")}{t("common.colon")}{error}</p>
      )}
    </form>
  );
}
