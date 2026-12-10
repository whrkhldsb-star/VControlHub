"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Pencil, Trash2 } from "@/components/icons";

import { ShareEditDialog, type EditableShare } from "./share-edit-dialog";

export function ShareRowActions({
	id,
	revoked,
	expired = false,
	share,
}: {
	id: string;
	revoked: boolean;
	/** Past its expiry: like a revoked link, its record can only be deleted. */
	expired?: boolean;
	/** What the edit dialog shows and changes; without it an active link can only be revoked. */
	share?: EditableShare;
}) {
	const router = useRouter();
	const { t } = useI18n();
	const [busy, setBusy] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [editing, setEditing] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function handleRevoke() {
		if (busy) return;
		if (!confirming) {
			setError(null);
			setConfirming(true);
			return;
		}

		setBusy(true);
		setError(null);
		try {
			await csrfFetch(`/api/share-links?id=${encodeURIComponent(id)}`, { method:"DELETE" });
			setConfirming(false);
			router.refresh();
		} catch (err) {
			setError(getErrorMessage(err, t("sharesPage.rowActions.fallback")));
		} finally {
			setBusy(false);
		}
	}

	/** The record of a revoked or expired link, with its access log (S3-5): they used to pile up. */
	async function handleDelete() {
		setBusy(true);
		setError(null);
		try {
			await csrfFetch(`/api/share-links?id=${encodeURIComponent(id)}&remove=1`, { method: "DELETE" });
			setDeleting(false);
			// The refreshed list no longer has the row: that is the confirmation.
			router.refresh();
		} catch (err) {
			setError(getErrorMessage(err, t("sharesPage.rowActions.deleteFailed")));
		} finally {
			setBusy(false);
		}
	}

	if (revoked || expired) {
		return (
			<div className="flex flex-wrap items-center gap-2">
				{revoked ? <span className="text-xs text-[var(--text-muted)]">{t("sharesPage.rowActions.revokedLabel")}</span> : null}
				<ActionButton size="sm" variant="ghost" icon={<Trash2 aria-hidden />} disabled={busy} onClick={() => { setError(null); setDeleting(true); }}>
					{t("sharesPage.rowActions.delete")}
				</ActionButton>
				<ConfirmDialog
					open={deleting}
					title={t("sharesPage.rowActions.deleteTitle")}
					description={t("sharesPage.rowActions.deleteDesc")}
					cancelLabel={t("sharesPage.rowActions.cancel")}
					confirmLabel={t("sharesPage.rowActions.delete")}
					confirmVariant="danger"
					busy={busy}
					error={error}
					onCancel={() => { if (!busy) setDeleting(false); }}
					onConfirm={() => void handleDelete()}
				/>
			</div>
		);
	}

	return (
		<div className="flex flex-wrap items-center gap-2">
			{share && !confirming ? (
				<ActionButton size="sm" variant="secondary" icon={<Pencil aria-hidden />} disabled={busy} onClick={() => setEditing(true)}>
					{t("sharesPage.rowActions.edit")}
				</ActionButton>
			) : null}
			{confirming ? (
				<span className="text-xs text-[var(--danger)]">{t("sharesPage.rowActions.warning")}</span>
			) : null}
			<ActionButton variant="danger"
				onClick={handleRevoke}
				disabled={busy}
				aria-describedby={confirming ? `revoke-share-${id}-warning` : undefined}
				size="sm"
			>
				{busy ? t("sharesPage.rowActions.submitting") : confirming ? t("sharesPage.rowActions.confirm") : t("sharesPage.rowActions.revoke")}
			</ActionButton>
			{confirming ? (
				<ActionButton
					size="sm"
					variant="secondary"
					onClick={() => {
						setConfirming(false);
						setError(null);
					}}
					disabled={busy}
				>
					{t("sharesPage.rowActions.cancel")}
				</ActionButton>
			) : null}
			{confirming ? <span id={`revoke-share-${id}-warning`} className="sr-only">{t("sharesPage.rowActions.confirmAria")}</span> : null}
			{error ? <span role="alert" className="text-xs text-[var(--danger)]">{error}</span> : null}
			{share && editing ? (
				<ShareEditDialog
					share={share}
					onClose={() => setEditing(false)}
					onSaved={() => {
						setEditing(false);
						router.refresh();
					}}
				/>
			) : null}
		</div>
	);
}
