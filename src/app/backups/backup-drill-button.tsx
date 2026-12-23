"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { operationTaskHref } from "@/lib/ui/deep-links";

export function BackupDrillButton({ backupId, disabled, label }: { backupId: string; disabled: boolean; label?: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const drill = useAsyncAction();
  const pending = drill.busyKey !== null;
  const { error } = drill;
  const [message, setMessage] = useState<string | null>(null);
  const [taskId, setTaskId] = useState<string | null>(null);
  async function run() {
    setMessage(null); setTaskId(null);
    await drill.run("drill", async () => {
      const result = await api.post<{ taskId: string; deduped: boolean }>(`/api/backups/${encodeURIComponent(backupId)}/drill`);
      setTaskId(result.taskId);
      router.refresh();
      setMessage(t(result.deduped ? "backupsPage.drill.deduped" : "backupsPage.drill.queued", { taskId: result.taskId }));
    }, { fallback: t("backupsPage.drill.error") });
  }
  return <div>
    <ActionButton size="sm" variant="secondary" disabled={disabled} loading={pending} onClick={run}>{pending ? t("backupsPage.drill.pending") : label ?? t("backupsPage.drill.submit")}</ActionButton>
    {message ? <p className="mt-1 text-xs text-[var(--success)]">{message} <Link href={taskId ? operationTaskHref(taskId) : "/operation-tasks"} className="underline">{t("backupsPage.drill.openTasks")}</Link></p> : null}
    {error ? <p className="mt-1 text-xs text-[var(--danger)]">{error}</p> : null}
  </div>;
}
