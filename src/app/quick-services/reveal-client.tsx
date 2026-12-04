"use client";

import { useEffect, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { QuickServiceInstallNotice } from "@/lib/quick-service/install-notice";

export function InstallReveal({ token, slug, serverId }: { token: string; slug: string; serverId: string | null }) {
	const { t } = useI18n();
	const [notice, setNotice] = useState<QuickServiceInstallNotice | null>(null);
	const [state, setState] = useState<"ready" | "loading" | "used">("ready");
	useEffect(() => {
		if (!notice) return;
		const clear = () => setNotice(null);
		const timer = setTimeout(clear, 60_000);
		window.addEventListener("pagehide", clear);
		return () => { clearTimeout(timer); window.removeEventListener("pagehide", clear); };
	}, [notice]);
	async function reveal() {
		setState("loading");
		try {
			const result = await csrfFetch<{ notice: QuickServiceInstallNotice }>(`/api/quick-services/${encodeURIComponent(slug)}`, {
				method: "PATCH", body: JSON.stringify({ action: "reveal", ref: token, serverId }), cache: "no-store",
			});
			setNotice(result.notice);
		} finally { setState("used"); }
	}
	return <section data-card className="space-y-2 p-4">
		{notice ? <><p>{notice.accessUrl}</p><dl>{notice.credentials.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd><code>{value}</code></dd></div>)}</dl>
			{notice.notes.map(note => <p key={note}>{note}</p>)}<ActionButton onClick={() => setNotice(null)}>{t("qsPage.reveal.hide")}</ActionButton></>
			: state === "used" ? <p role="status">{t("qsPage.reveal.unavailable")}</p> : <ActionButton loading={state === "loading"} onClick={() => void reveal().catch(() => undefined)}>{t("qsPage.reveal.show")}</ActionButton>}
	</section>;
}
