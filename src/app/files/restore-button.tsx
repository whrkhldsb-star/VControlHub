"use client";


import { useI18n } from "@/lib/i18n/use-locale";
import { useRecycleForm } from "./recycle-bin-mutations";
import { ActionButton } from "@/components/action-button";

export function RestoreButton({
  fileEntryId,
  deleteBatchId,
  deletedAt,
  onRefresh,
}: {
  fileEntryId: string;
  deleteBatchId?: string | null;
  deletedAt?: string | Date | null;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const { state, submit, pending } = useRecycleForm("restore", onRefresh);

  return (
    <form action={submit} className="inline-flex items-center gap-3">
      <input type="hidden" name="fileEntryId" value={fileEntryId} />
      <input type="hidden" name="deletedAt" value={deletedAt ? new Date(deletedAt).toISOString() : ""} />
      <input type="hidden" name="deleteBatchId" value={deleteBatchId ?? ""} />
      <ActionButton variant="success"
        type="submit"
        disabled={pending}
        aria-busy={pending || undefined}>
        {pending ? t("common.restoring") : t("common.restore")}
      </ActionButton>
      {state.error ? (
        <span className="text-xs text-[var(--danger)]">{state.error}</span>
      ) : null}
      {state.success ? (
        <span className="text-xs text-[var(--success)]">{state.success}</span>
      ) : null}
    </form>
  );
}
