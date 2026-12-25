"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Trash2 } from "@/components/icons";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * Delete one finished backup and its file, after saying what goes. Only the retention clean-up used
 * to remove a backup.
 */
export function DeleteBackupRecordButton({ backupId, filePath }: { backupId: string; filePath: string }) {
  const router = useRouter();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const remove = async () => {
    await api.delete(`/api/backups?id=${encodeURIComponent(backupId)}`);
    setOpen(false);
    router.refresh();
  };

  return (
    <>
      <ActionButton size="sm" variant="ghost" icon={<Trash2 aria-hidden />} onClick={() => setOpen(true)} className="w-fit hover:text-[var(--danger)]">
        {t("backupsPage.records.delete")}
      </ActionButton>
      <ConfirmDialog
        open={open}
        title={t("backupsPage.records.deleteTitle")}
        description={t("backupsPage.records.deleteDesc", { path: filePath })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("backupsPage.records.deleteConfirm")}
        confirmVariant="danger"
        errorFallback={t("backupsPage.records.deleteFailed")}
        onCancel={() => setOpen(false)}
        onConfirm={remove}
      />
    </>
  );
}
