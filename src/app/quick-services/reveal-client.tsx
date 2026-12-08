"use client";

import { useCallback, useEffect, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Notice } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { QuickServiceInstallNotice } from "@/lib/quick-service/install-notice";
import { copyText } from "@/lib/ui/clipboard";
import { replaceBrowserUrl } from "@/lib/browser-history";

/** The details leave the screen after this long; they can be shown again until confirmed or expired. */
const AUTO_HIDE_MS = 5 * 60_000;

type Reveal = { token: string; slug: string; serverId: string | null };
type RevealResponse = { notice: QuickServiceInstallNotice; expiresAt?: string };

/** "23 h 59 min" style remainder; null once the deadline has passed. */
export function remainingParts(expiresAt: string | null, now: number): { hours: number; minutes: number } | null {
	if (!expiresAt) return null;
	const left = Date.parse(expiresAt) - now;
	if (!Number.isFinite(left) || left <= 0) return null;
	const minutes = Math.max(1, Math.ceil(left / 60_000));
	return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

/**
 * Initial sign-in details of an installed quick service.
 *
 * They can be opened again and again until the operator confirms having saved
 * them (or 24 hours pass): a failed request, a closed tab or a missed copy no
 * longer costs a generated password. The link's token is taken out of the
 * address bar as soon as the page has it, so it stays out of history and
 * screenshots; the notification keeps the link.
 */
export function InstallReveal({ token, slug, serverId }: { token: string | null; slug: string | null; serverId: string | null }) {
	const { t } = useI18n();
	// The token lives here once the address no longer carries it: a later re-render without the query keeps it.
	const [reveal, setReveal] = useState<Reveal | null>(() => (token && slug ? { token, slug, serverId } : null));
	const [seenToken, setSeenToken] = useState(token);
	const [notice, setNotice] = useState<QuickServiceInstallNotice | null>(null);
	const [expiresAt, setExpiresAt] = useState<string | null>(null);
	const [state, setState] = useState<"idle" | "loading" | "acknowledging" | "acknowledged">("idle");
	const [error, setError] = useState<string | null>(null);
	const [confirmSaved, setConfirmSaved] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());

	// Another reveal link opened in the same tab replaces the one held.
	if (token !== seenToken) {
		setSeenToken(token);
		if (token && slug) {
			setReveal({ token, slug, serverId });
			setNotice(null);
			setExpiresAt(null);
			setError(null);
			setState("idle");
		}
	}

	useEffect(() => {
		if (!token || typeof window === "undefined") return;
		const url = new URL(window.location.href);
		if (!url.searchParams.has("reveal")) return;
		url.searchParams.delete("reveal");
		url.searchParams.delete("service");
		// Through the helper, so that the router adopts the address: a later refresh must not bring the token back.
		replaceBrowserUrl(`${url.pathname}${url.search}${url.hash}`);
	}, [token]);

	useEffect(() => {
		if (!notice) return;
		const clear = () => setNotice(null);
		const timer = setTimeout(clear, AUTO_HIDE_MS);
		const tick = setInterval(() => setNow(Date.now()), 30_000);
		window.addEventListener("pagehide", clear);
		return () => { clearTimeout(timer); clearInterval(tick); window.removeEventListener("pagehide", clear); };
	}, [notice]);

	const show = useCallback(async () => {
		if (!reveal) return;
		setState("loading");
		setError(null);
		try {
			const result = await csrfFetch<RevealResponse>(`/api/quick-services/${encodeURIComponent(reveal.slug)}`, {
				method: "PATCH", body: JSON.stringify({ action: "reveal", ref: reveal.token, serverId: reveal.serverId }), cache: "no-store",
			});
			setNotice(result.notice);
			setExpiresAt(result.expiresAt ?? null);
			setNow(Date.now());
		} catch (err) {
			// The server's own reason (expired, already confirmed, no access, network): nothing is used up, so retry is offered.
			setError(getErrorMessage(err, t("qsPage.reveal.loadFailed")));
		} finally {
			setState("idle");
		}
	}, [reveal, t]);

	const acknowledge = useCallback(async () => {
		if (!reveal) return;
		setState("acknowledging");
		setError(null);
		try {
			await csrfFetch(`/api/quick-services/${encodeURIComponent(reveal.slug)}`, {
				method: "PATCH", body: JSON.stringify({ action: "reveal_ack", ref: reveal.token, serverId: reveal.serverId }), cache: "no-store",
			});
			setNotice(null);
			setConfirmSaved(false);
			setState("acknowledged");
		} catch (err) {
			setError(getErrorMessage(err, t("qsPage.reveal.ackFailed")));
			setState("idle");
		}
	}, [reveal, t]);

	async function copy(id: string, value: string) {
		const ok = await copyText(value);
		setCopied(ok ? id : null);
		if (!ok) setError(t("qsPage.reveal.copyFailed"));
	}

	if (!reveal) return null;
	const left = remainingParts(expiresAt, now);
	return <section data-card className="space-y-3 p-4" aria-label={t("qsPage.reveal.title")} data-testid="install-reveal">
		<h2 className="ui-title-group">{t("qsPage.reveal.title")}</h2>
		{state === "acknowledged" ? <Notice tone="success" compact>{t("qsPage.reveal.acknowledged")}</Notice> : notice ? <>
			<Notice tone="warning" compact>
				{left ? t("qsPage.reveal.expiresIn", { hours: left.hours, minutes: left.minutes }) : t("qsPage.reveal.expiresSoon")}
				{" "}{t("qsPage.reveal.keepHint")}
			</Notice>
			{notice.accessUrl ? <div className="flex flex-wrap items-center gap-2 text-sm">
				<span className="text-[var(--text-muted)]">{t("qsPage.reveal.accessUrl")}</span>
				<a href={notice.accessUrl} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-[var(--accent)] underline underline-offset-2">{notice.accessUrl}</a>
				<ActionButton size="xs" variant="ghost" onClick={() => void copy("url", notice.accessUrl!)}>{t(copied === "url" ? "qsPage.reveal.copied" : "qsPage.reveal.copy")}</ActionButton>
			</div> : null}
			{notice.credentials.length > 0 ? <dl className="grid gap-2">
				{notice.credentials.map(({ label, value }, index) => <div key={`${label}-${index}`} className="flex flex-wrap items-center gap-2 text-sm">
					<dt className="min-w-28 text-[var(--text-muted)]">{label}</dt>
					<dd className="flex min-w-0 flex-1 items-center gap-2">
						<code data-inset="" className="min-w-0 flex-1 break-all px-2 py-1">{value}</code>
						<ActionButton size="xs" variant="ghost" aria-label={t("qsPage.reveal.copyField", { label })} onClick={() => void copy(`cred-${index}`, value)}>
							{t(copied === `cred-${index}` ? "qsPage.reveal.copied" : "qsPage.reveal.copy")}
						</ActionButton>
					</dd>
				</div>)}
			</dl> : null}
			{notice.notes.map(note => <p key={note} className="text-xs leading-5 text-[var(--text-secondary)]">{note}</p>)}
			<div className="flex flex-wrap gap-2">
				<ActionButton variant="primary" onClick={() => setConfirmSaved(true)}>{t("qsPage.reveal.saved")}</ActionButton>
				<ActionButton variant="secondary" onClick={() => setNotice(null)}>{t("qsPage.reveal.hide")}</ActionButton>
			</div>
		</> : <>
			<p className="text-xs leading-5 text-[var(--text-secondary)]">{t("qsPage.reveal.intro")}</p>
			<ActionButton loading={state === "loading"} onClick={() => void show()}>{t(error ? "common.retry" : "qsPage.reveal.show")}</ActionButton>
		</>}
		{error ? <Notice tone="danger" compact>{error}</Notice> : null}
		<ConfirmDialog
			open={confirmSaved}
			title={t("qsPage.reveal.savedConfirmTitle")}
			description={t("qsPage.reveal.savedConfirmDesc")}
			cancelLabel={t("common.cancel")}
			confirmLabel={t("qsPage.reveal.savedConfirmButton")}
			busy={state === "acknowledging"}
			error={confirmSaved ? error : null}
			closeOnBackdrop={false}
			onCancel={() => { if (state !== "acknowledging") setConfirmSaved(false); }}
			onConfirm={() => void acknowledge()}
		/>
	</section>;
}
