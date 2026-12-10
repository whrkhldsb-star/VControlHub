"use client";

import { startTransition, useActionState, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { deleteStorageNodeAction, type StorageActionState } from "./actions";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Trash2 } from "@/components/icons";

const initialState: StorageActionState = {};

/**
 * Removing a node is an unmount (S3-P1-7): its index rows go, the files stay on
 * the disk or remote. The dialog says how many indexed entries are dropped and
 * that nothing is deleted where the files live, so the operator is not left to
 * guess whether "delete" means their data.
 */
export function StorageNodeDeleteButton({
	storageNodeId,
	nodeName,
	fileCount = 0,
}: {
	storageNodeId: string;
	nodeName: string;
	/** Indexed (not recycled) entries of the node, as the list shows them. */
	fileCount?: number;
}) {
	const { t } = useI18n();
	const [confirming, setConfirming] = useState(false);
	// `pending` holds the dialog's buttons while the action runs; the dialog
	// folds away once the node is gone (A4-38).
	const [state, formAction, pending] = useActionState(deleteStorageNodeAction, initialState);
	const cancelRef = useRef<HTMLButtonElement>(null);

	function confirm() {
		const formData = new FormData();
		formData.set("storageNodeId", storageNodeId);
		startTransition(() => formAction(formData));
	}

	return (
		<>
			<ActionButton
				variant="danger"
				square
				onClick={() => setConfirming(true)}
				title={t("common.delete")}
				aria-label={t("common.delete")}
			>
				<Trash2 size={14} aria-hidden />
			</ActionButton>
			<ConfirmDialog
				// After a successful removal the row is gone with the node; never leave a stale dialog behind.
				open={confirming && !state.success}
				title={t("storagePage.delete.confirmNode", { name: nodeName })}
				description={
					<>
						<span className="block" data-testid="storage-node-unmount-count">{t("storagePage.delete.unmountIndexed", { count: fileCount })}</span>
						<span className="mt-2 block font-medium text-[var(--text-primary)]" data-testid="storage-node-unmount-keeps">{t("storagePage.delete.unmountKeepsBytes")}</span>
						<span className="mt-2 block">{t("storagePage.delete.unmountHubData")}</span>
						<span className="mt-2 block">{t("storagePage.delete.unmountShares")}</span>
					</>
				}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("storagePage.delete.confirmAction")}
				busy={pending}
				error={state.error}
				cancelButtonRef={cancelRef}
				onCancel={() => setConfirming(false)}
				onConfirm={confirm}
			/>
		</>
	);
}
