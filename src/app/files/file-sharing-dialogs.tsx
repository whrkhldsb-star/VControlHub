"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { Copy, LinkIcon } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { CheckboxField, FormField, Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { copyText } from "@/lib/ui/clipboard";
import { QUICK_SHARE_DEFAULT_EXPIRY_HOURS, SHARE_BATCH_MAX } from "@/lib/share-link/policy";
import { UI_INPUT } from "@/lib/ui/classes";
import { parseTagInput } from "./file-entry-utils";
import type { FileActionTarget } from "./file-actions";

type CreatedShare = { name: string; url: string };

/**
 * A temporary public link for one file, or one each for several selected
 * files: asked for in one request, so nothing is created when one of them
 * cannot be shared.
 */
export function ShareDialog({ targets, onClose }: { targets: FileActionTarget[]; onClose: () => void }) {
	const { t } = useI18n();
	const [busy, setBusy] = useState(false);
	const [created, setCreated] = useState<CreatedShare[]>([]);
	/** What the clipboard holds: "all", the URL of one link, or nothing. */
	const [copied, setCopied] = useState("");
	const [error, setError] = useState("");
	const single = targets.length === 1 ? targets[0]! : null;
	const tooMany = targets.length > SHARE_BATCH_MAX;
	const count = targets.length;

	async function copy(text: string, what: string) {
		// Not copied (a browser that refuses): the links stay on screen to copy by hand.
		setCopied((await copyText(text)) ? what : "");
	}

	/** Every link under the name of its file, as it reads when pasted into a message. */
	const everything = (shares: CreatedShare[]) => shares.map((share) => `${share.name}\n${share.url}`).join("\n\n");

	async function create() {
		if (busy || tooMany) return;
		setBusy(true);
		setError("");
		try {
			const link = (token: string) => `${window.location.origin}/share/${token}`;
			if (single) {
				const data = await api.post<{ token: string }>("/api/share-links", { fileEntryId: single.id, quick: true });
				const share = { name: single.name, url: link(data.token) };
				setCreated([share]);
				await copy(share.url, "all");
			} else {
				const data = await api.post<{ shares: Array<{ fileEntryId: string; token: string }> }>("/api/share-links", {
					fileEntryIds: targets.map((target) => target.id),
					quick: true,
				});
				const names = new Map(targets.map((target) => [target.id, target.name]));
				const shares = data.shares.map((share) => ({ name: names.get(share.fileEntryId) ?? share.fileEntryId, url: link(share.token) }));
				setCreated(shares);
				await copy(everything(shares), "all");
			}
		} catch (cause) {
			setError(getErrorMessage(cause, t("sharesPage.button.errorFallback")));
		} finally {
			setBusy(false);
		}
	}

	const done = created.length > 0;
	return (
		<Dialog
			open
			onClose={onClose}
			busy={busy}
			// A question while there is something to decide, then the name of what is shown.
			title={done
				? (created.length === 1 ? t("sharesPage.button.resultTitle") : t("sharesPage.button.resultTitleMany", { count: created.length }))
				: (single ? t("sharesPage.button.quickConfirmTitle") : t("sharesPage.button.quickConfirmTitleMany", { count }))}
			description={single ? <span className="break-all">{single.name}</span> : undefined}
			footer={done ? (
				<>
					{created.length > 1 ? (
						<ActionButton variant="secondary" icon={<Copy aria-hidden />} onClick={() => void copy(everything(created), "all")}>
							{t(copied === "all" ? "sharesPage.button.copiedAll" : "sharesPage.button.copyAll")}
						</ActionButton>
					) : null}
					<ActionButton onClick={onClose}>{t("filesPage.drive.done")}</ActionButton>
				</>
			) : <>
				<ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("sharesPage.button.quickConfirmCancel")}</ActionButton>
				{tooMany ? null : (
					<ActionButton loading={busy} icon={<LinkIcon aria-hidden />} onClick={() => void create()}>
						{single ? t("sharesPage.button.quickConfirmAction") : t("sharesPage.button.quickConfirmActionMany", { count })}
					</ActionButton>
				)}
			</>}
		>
			{done ? (
				<div className="flex flex-col gap-3">
					<p className="text-sm text-[var(--success)]">
						{created.length === 1
							? t(copied === "all" ? "sharesPage.button.generatedAndCopied" : "sharesPage.button.generated")
							: t(copied === "all" ? "sharesPage.button.generatedManyAndCopied" : "sharesPage.button.generatedMany", { count: created.length })}
					</p>
					<ul className="flex max-h-[45vh] min-w-0 flex-col gap-2 overflow-y-auto">
						{created.map((share) => (
							<li key={share.url} className="flex min-w-0 flex-col gap-1">
								{created.length > 1 ? <span className="truncate text-xs font-medium text-[var(--text-primary)]" title={share.name}>{share.name}</span> : null}
								<div className="flex min-w-0 items-center gap-2">
									<code className="min-w-0 flex-1 break-all rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)]">{share.url}</code>
									<ActionButton variant="secondary" icon={<Copy aria-hidden />} onClick={() => void copy(share.url, created.length === 1 ? "all" : share.url)}>
										{t((created.length === 1 ? copied === "all" : copied === share.url) ? "sharesPage.button.copied" : "sharesPage.button.copy")}
									</ActionButton>
								</div>
							</li>
						))}
					</ul>
					<p className="text-xs text-[var(--text-muted)]">
						{t("filesPage.drive.shareManageHint")}{" "}
						<Link href="/shares" className="text-[var(--accent)] hover:underline">{t("filesPage.drive.shareManageLink")}</Link>
					</p>
				</div>
			) : (
				<div className="flex flex-col gap-3">
					{single ? null : (
						<ul className="flex max-h-40 min-w-0 flex-col gap-1 overflow-y-auto rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-3 py-2 text-sm text-[var(--text-primary)]">
							{targets.map((target) => <li key={target.id} className="truncate" title={target.name}>{target.name}</li>)}
						</ul>
					)}
					{tooMany ? (
						<Notice tone="warning">{t("sharesPage.button.tooMany", { max: SHARE_BATCH_MAX, count })}</Notice>
					) : (
						<p className="text-sm text-[var(--text-secondary)]">
							{single
								? t("sharesPage.button.quickConfirmDescription", { hours: QUICK_SHARE_DEFAULT_EXPIRY_HOURS })
								: t("sharesPage.button.quickConfirmDescriptionMany", { hours: QUICK_SHARE_DEFAULT_EXPIRY_HOURS })}
						</p>
					)}
					{error ? <Notice tone="danger">{error}</Notice> : null}
				</div>
			)}
		</Dialog>
	);
}

type PreferencePage = { items: Array<{ favorite: boolean; tags: string[] }> };

export function TagsDialog({ target, onClose, onDone }: { target: FileActionTarget; onClose: () => void; onDone: () => void }) {
	const { t } = useI18n();
	const formId = useId();
	const [favorite, setFavorite] = useState(Boolean(target.favorite));
	const [tags, setTags] = useState("");
	const [loaded, setLoaded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [reload, setReload] = useState(0);

	useEffect(() => {
		const controller = new AbortController();
		void api.get<PreferencePage>("/api/files/preferences", { params: { mode: "entry", fileEntryId: target.id }, signal: controller.signal })
			.then((page) => {
				setFavorite(page.items[0]?.favorite ?? false);
				setTags(page.items[0]?.tags.join(", ") ?? "");
				setLoaded(true);
				setError("");
			})
			.catch((cause: unknown) => {
				if (!controller.signal.aborted) setError(getErrorMessage(cause, t("filePreferences.failed")));
			});
		return () => controller.abort();
	}, [target.id, reload, t]);

	return (
		<Dialog
			open
			onClose={onClose}
			busy={busy}
			title={t("filePreferences.edit")}
			description={<span className="break-all">{target.name}</span>}
			footer={<>
				<ActionButton variant="secondary" disabled={busy} onClick={onClose}>{t("common.cancel")}</ActionButton>
				<ActionButton type="submit" form={formId} loading={busy} disabled={!loaded}>{t("common.save")}</ActionButton>
			</>}
		>
			{error ? (
				<Notice tone="danger" className="mb-4" action={{ label: t("storageUpload.retry"), onClick: () => setReload((value) => value + 1) }}>{error}</Notice>
			) : null}
			<form
				id={formId}
				className="grid gap-4"
				onSubmit={async (event) => {
					event.preventDefault();
					if (busy || !loaded) return;
					setBusy(true);
					setError("");
					try {
						await api.patch("/api/files/preferences", {
							fileEntryId: target.id,
							favorite,
							tags: parseTagInput(tags),
						});
						window.dispatchEvent(new Event("file-preferences-changed"));
						onClose();
						onDone();
					} catch (cause) {
						setError(getErrorMessage(cause, t("filePreferences.failed")));
					} finally {
						setBusy(false);
					}
				}}
			>
				<CheckboxField label={t("filePreferences.favorite")} checked={favorite} disabled={busy || !loaded}
					onChange={(event) => setFavorite(event.currentTarget.checked)} />
				<FormField label={t("filePreferences.tags")} htmlFor={`${formId}-tags`} hint={t("filesPage.drive.tagsHint")}>
					<input
						id={`${formId}-tags`}
						className={UI_INPUT}
						value={tags}
						disabled={busy || !loaded}
						maxLength={406}
						placeholder={t("filePreferences.tagsPlaceholder")}
						onChange={(event) => setTags(event.currentTarget.value)}
					/>
				</FormField>
			</form>
		</Dialog>
	);
}
