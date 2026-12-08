"use client";

import { useActionState, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton } from "@/components/action-button";
import { SubmitButton } from "@/components/submit-button";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

import { reverifyServerHostKeyAction, type ServerActionState } from "./actions";

const initialState: ServerActionState = {};

/**
 * Saved and presented SSH host fingerprint side by side, so a changed key is
 * compared against the old one before anyone confirms it.
 */
export function HostKeyComparison({ previous, current }: { previous?: string | null; current: string }) {
	const { t } = useI18n();
	return (
		<dl className="grid gap-2 sm:grid-cols-2" data-testid="host-key-comparison">
			{previous ? (
				<div className="min-w-0">
					<dt className="font-medium text-[var(--text-muted)]">{t("serversPage.hostKey.saved")}</dt>
					<dd>
						<code data-inset="" className="mt-1 block break-all px-3 py-2 text-[var(--text-secondary)] line-through decoration-[var(--danger)]">
							{previous}
						</code>
					</dd>
				</div>
			) : null}
			<div className="min-w-0">
				<dt className="font-medium text-[var(--warning)]">{t(previous ? "serversPage.hostKey.presented" : "serverCardActions.edit.hostKeyObserved")}</dt>
				<dd>
					<code data-inset="" className="mt-1 block break-all border-[var(--warning-border)] px-3 py-2 text-[var(--text-primary)]">
						{current}
					</code>
				</dd>
			</div>
		</dl>
	);
}

/**
 * "Re-verify host fingerprint" on a server card. A reinstalled VPS presents a
 * new host key; every connection is then refused until the pin is replaced.
 * The first click only asks the host for its key, the second one — after the
 * operator ticked the confirmation — replaces the pin.
 */
export function ServerHostKeyReverify({ serverId }: { serverId: string }) {
	const { t } = useI18n();
	const router = useRouter();
	const [state, action] = useActionState(reverifyServerHostKeyAction, initialState);
	// The answer the operator backed out of; a newer answer shows the prompt again.
	const [dismissed, setDismissed] = useState<ServerActionState | null>(null);
	const pending = state !== dismissed && state.hostKeySha256 ? state : null;

	useEffect(() => {
		if (state.success) router.refresh();
	}, [state, router]);

	return (
		<form action={action} className="space-y-2" aria-label={t("serversPage.hostKey.reverify")}>
			<input type="hidden" name="serverId" value={serverId} />
			{pending?.hostKeySha256 ? (
				<Notice tone="warning" role="group" compact>
					<p className="font-medium text-[var(--text-primary)]">
						{t(pending.previousHostKeySha256 ? "serversPage.hostKey.changedTitle" : "serversPage.hostKey.firstTitle")}
					</p>
					<p className="mb-2">{t(pending.previousHostKeySha256 ? "serversPage.hostKey.changedDesc" : "serverCardActions.toggle.hostKeyDesc")}</p>
					<HostKeyComparison previous={pending.previousHostKeySha256} current={pending.hostKeySha256} />
					<input type="hidden" name="approvedHostKeySha256" value={pending.hostKeySha256} />
					<label className="mt-2 flex items-start gap-2 text-[var(--text-primary)]">
						<input type="checkbox" name="confirmHostKey" required className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
						<span>{t("serversPage.hostKey.confirm")}</span>
					</label>
				</Notice>
			) : null}
			<div className="flex gap-2">
				<SubmitButton pendingLabel={t("serversPage.hostKey.pending")} variant="ghost" className="w-full">
					{pending ? t("serversPage.hostKey.confirmAndTrust") : t("serversPage.hostKey.reverify")}
				</SubmitButton>
				{pending ? (
					<ActionButton variant="ghost" onClick={() => setDismissed(state)}>
						{t("common.cancel")}
					</ActionButton>
				) : null}
			</div>
			{state.error && state !== dismissed ? <Notice tone="danger" compact>{state.error}</Notice> : null}
			{state.success ? <Notice tone="success" compact>{state.success}</Notice> : null}
		</form>
	);
}
