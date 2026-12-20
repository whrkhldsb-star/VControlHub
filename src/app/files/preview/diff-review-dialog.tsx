"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { ModalShell } from "@/components/modal-shell";
import { Notice } from "@/components/ui-primitives";
import type { DiffRow } from "./text-preview-types";
import { ActionButton } from "@/components/action-button";

type DiffReviewDialogProps = {
	diffRows: DiffRow[];
	diffSummary: { added: number; removed: number; changed: number };
	saveStatus: string;
	saveMessage: string;
	canReloadAfterSave: boolean;
	reloadKind?: "systemd" | "compose";
	reloadUnit: string | undefined;
	onClose: () => void;
	onSave: () => void;
	onSaveAndReload: () => void;
};

export function DiffReviewDialog({
	diffRows,
	diffSummary,
	saveStatus,
	saveMessage,
	canReloadAfterSave,
	reloadKind,
	reloadUnit,
	onClose,
	onSave,
	onSaveAndReload,
}: DiffReviewDialogProps) {
	const { t } = useI18n();
	const busy = saveStatus === "saving" || saveStatus === "reloading";
	return (
		<ModalShell
			open
			onClose={onClose}
			labelledBy="diff-review-dialog-title"
			size="full"
			className="max-h-[calc(100dvh-2rem)] min-w-0 overflow-y-auto"
			busy={busy}
			closeOnBackdrop={false}
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div>
					<h3 id="diff-review-dialog-title" className="ui-title-dialog text-[var(--warning)]">{t("textPreview.diffDialog.title")}</h3>
					<p className="mt-1 text-xs text-[var(--warning)]/80">
						{t("textPreview.diffDialog.summary", { added: diffSummary.added, removed: diffSummary.removed, changed: diffSummary.changed })}
					</p>
					<p className="mt-1 text-xs text-[var(--warning)]/70">
						{t("textPreview.diffDialog.note")}
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<ActionButton
						size="sm"
						variant="secondary"
						onClick={onClose}
						disabled={busy}
					>
						{t("textPreview.button.backToEdit")}
					</ActionButton>
					<ActionButton size="sm" variant="success"
						onClick={onSave}
						disabled={busy || diffRows.length === 0}>
						{saveStatus === "saving" ? t("textPreview.button.saving") : t("textPreview.button.confirmSave")}
					</ActionButton>
					{canReloadAfterSave ? (
						<ActionButton
							size="sm"
							variant="warning"
							onClick={onSaveAndReload}
							disabled={busy || diffRows.length === 0}
							title={reloadKind === "systemd"
								? t("textPreview.reloadHint.systemdConfirm", { unit: reloadUnit ?? "" })
								: reloadUnit
									? t("textPreview.reloadHint.dockerConfirm", { unit: reloadUnit })
									: t("textPreview.reloadHint.dockerProject")}
						>
							{saveStatus === "saving"
								? t("textPreview.button.saving")
								: saveStatus === "reloading"
									? t("textPreview.button.reloading")
									: reloadKind === "compose" && !reloadUnit
										? t("textPreview.button.saveAndUpdateProject")
										: t("textPreview.button.saveAndReload", { unit: reloadUnit ?? "" })}
						</ActionButton>
					) : null}
				</div>
			</div>
			{saveStatus === "error" && saveMessage ? <Notice tone="danger" className="mt-3">{saveMessage}</Notice> : null}
			<div data-inset="" className="mt-3 max-h-72 overflow-auto">
				{diffRows.length === 0 ? (
					<p className="px-3 py-2 text-xs text-[var(--text-secondary)]">{t("textPreview.diffEmpty")}</p>
				) : (
					<ul className="divide-y divide-[var(--border-subtle)]">
						{diffRows.slice(0, 80).map((row) => (
							<li key={`${row.line}-${row.kind}`} className="grid grid-cols-1 gap-1 px-3 py-2 text-xs md:grid-cols-[80px_minmax(0,1fr)_minmax(0,1fr)]">
								<span className="font-mono text-[var(--text-muted)]">L{row.line} · {row.kind === "added" ? t("textPreview.diffKind.added") : row.kind === "removed" ? t("textPreview.diffKind.removed") : t("textPreview.diffKind.changed")}</span>
								<code className="min-h-5 whitespace-pre-wrap break-all rounded-lg bg-[var(--danger-bg)]/20 px-2 py-1 text-[var(--danger)]">- {row.before}</code>
								<code className="min-h-5 whitespace-pre-wrap break-all rounded-lg bg-[var(--success-bg)] px-2 py-1 text-[var(--success)]">+ {row.after}</code>
							</li>
						))}
						{diffRows.length > 80 ? <li className="px-3 py-2 text-xs text-[var(--text-muted)]">{t("textPreview.diffMore", { count: diffRows.length - 80 })}</li> : null}
					</ul>
				)}
			</div>
		</ModalShell>
	);
}
