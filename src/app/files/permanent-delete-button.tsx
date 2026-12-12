"use client";

import { useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { useRecycleForm } from "./recycle-bin-mutations";
import { ActionButton } from "@/components/action-button";

export function PermanentDeleteButton({
  fileEntryId,
  deleteBatchId,
  deletedAt,
  entryName,
  onRefresh,
}: {
  fileEntryId: string;
  deletedAt?: string | Date | null;
  deleteBatchId?: string | null;
  entryName: string;
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const { state, submit, pending } = useRecycleForm("delete", onRefresh);

  if (!confirming) {
    return (
      <ActionButton variant="danger"
        onClick={() => setConfirming(true)}
        data-tone="rose"
      >
        {t("filesPage.actions.permanentDelete")}
      </ActionButton>
    );
  }

  return (
    <form action={submit} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="deletedAt" value={deletedAt ? new Date(deletedAt).toISOString() : ""} />
      <input type="hidden" name="deleteBatchId" value={deleteBatchId ?? ""} />
      <input type="hidden" name="fileEntryId" value={fileEntryId} />
      <span className="text-sm text-[var(--danger)]">
        {t("filesPage.actions.permanentDeleteWarning", { name: entryName })}
      </span>
      <ActionButton variant="danger"
        type="submit"
        disabled={pending}
        data-tone="rose">
        {pending ? t("common.executing") : t("common.confirmDelete")}
      </ActionButton>
      <ActionButton variant="secondary"
        onClick={() => setConfirming(false)}
        disabled={pending}>
        {t("common.cancel")}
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
