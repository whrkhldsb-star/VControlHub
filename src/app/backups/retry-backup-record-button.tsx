"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { Notice } from "@/components/ui-primitives";
import { operationTaskHref } from "@/lib/ui/deep-links";

type Props = {
  backupId: string;
  status: string;
};

export function RetryBackupRecordButton({ backupId, status }: Props) {
  const router = useRouter();
  const { t } = useI18n();
  const retry = useAsyncAction();
  const pending = retry.busyKey !== null;
  const { error } = retry;
  const [taskId, setTaskId] = useState<string | null>(null);
  const disabled = pending || status !== "FAILED";

  const handleRetry = async () => {
    if (disabled) return;
    setTaskId(null);
    await retry.run("retry", async () => {
      const result = await api.post<{ taskId?: string }>(`/api/backups/${backupId}/retry`);
      setTaskId(result?.taskId ?? null);
      router.refresh();
    }, { fallback: t("backupsPage.retry.errorFallback") });
  };

  return (
    <div className="grid gap-1">
      <ActionButton size="sm"
        type="button"
        variant="secondary"
        disabled={disabled}
        onClick={handleRetry}
        className="w-fit"
      >
        {pending ? t("backupsPage.retry.pending") : t("backupsPage.retry.submit")}
      </ActionButton>
      {taskId && (
        <Notice tone="success" compact>
          {t("backupsPage.retry.success", { taskId })}{" "}
          <Link href={operationTaskHref(taskId)} className="underline">
            {t("backupsPage.retry.taskCenter")}
          </Link>
        </Notice>
      )}
      {error && <Notice tone="danger" compact>{error}</Notice>}
    </div>
  );
}
