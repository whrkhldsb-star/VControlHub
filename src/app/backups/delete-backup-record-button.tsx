"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Trash2 } from "@/components/icons";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/** States the API deletes (lib/backup/record-actions.ts): a finished backup, or an interrupted clean-up. */
export const DELETABLE_BACKUP_STATUSES = new Set(["COMPLETED", "FAILED", "VOIDED", "PRUNING"]);

/**
 * Delete one finished backup and its file (S4-10), after saying what goes. Only the retention clean-up used
 * to remove a backup.
 */
export function DeleteBackupRecordButton({ backupId, filePath }: { backupId: string; filePath: string }) {
	const router = useRouter();
	const { t } = useI18n();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const remove = async () => {
		setBusy(true);
		setError(null);
		try {
			await csrfFetch(`/api/backups?id=${encodeURIComponent(backupId)}`, { method: "DELETE" });
			setOpen(false);
			router.refresh();
		} catch (cause) {
			setError(getErrorMessage(cause, t("backupsPage.records.deleteFailed")));
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<ActionButton size="sm" variant="ghost" icon={<Trash2 aria-hidden />} onClick={() => { setError(null); setOpen(true); }} className="w-fit hover:text-[var(--danger)]">
				{t("backupsPage.records.delete")}
			</ActionButton>
			<ConfirmDialog
				open={open}
				title={t("backupsPage.records.deleteTitle")}
				description={t("backupsPage.records.deleteDesc", { path: filePath })}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("backupsPage.records.deleteConfirm")}
				confirmVariant="danger"
				busy={busy}
				error={error}
				onCancel={() => { if (!busy) setOpen(false); }}
				onConfirm={() => void remove()}
			/>
		</>
	);
}
