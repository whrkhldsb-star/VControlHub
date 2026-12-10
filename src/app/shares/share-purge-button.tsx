"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Trash2 } from "@/components/icons";
import { useToast } from "@/components/toast-provider";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";

/**
 * Delete the records of every revoked and expired link at once (S3-5). Links that no longer open anything
 * could only accumulate in the list, a page of them at a time.
 */
export function SharePurgeButton() {
	const router = useRouter();
	const { t } = useI18n();
	const { addToast } = useToast();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const purge = async () => {
		setBusy(true);
		setError(null);
		try {
			const result = await csrfFetch<{ deleted: number }>("/api/share-links?purge=inactive", { method: "DELETE" });
			setOpen(false);
			addToast(result.deleted > 0 ? "success" : "info", result.deleted > 0 ? t("sharesPage.purge.done", { count: result.deleted }) : t("sharesPage.purge.none"));
			router.refresh();
		} catch (cause) {
			setError(getErrorMessage(cause, t("sharesPage.purge.failed")));
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<ActionButton size="sm" variant="ghost" icon={<Trash2 aria-hidden />} onClick={() => { setError(null); setOpen(true); }}>
				{t("sharesPage.purge.button")}
			</ActionButton>
			<ConfirmDialog
				open={open}
				title={t("sharesPage.purge.title")}
				description={t("sharesPage.purge.description")}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("sharesPage.purge.confirm")}
				confirmVariant="danger"
				busy={busy}
				error={error}
				onCancel={() => { if (!busy) setOpen(false); }}
				onConfirm={() => void purge()}
			/>
		</>
	);
}
