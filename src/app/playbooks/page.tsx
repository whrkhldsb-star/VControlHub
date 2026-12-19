import Link from "next/link";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { firstSearchParam } from "@/lib/http/first-search-param";
import { getPlaybook, listPlaybooks, listRecentPlaybookRunsForPlaybooks } from "@/lib/playbook/service";
import { listServerProfiles } from "@/lib/server/service";
import { getServerLocale, t } from "@/lib/i18n/translations";

import { PageShell } from "@/components/page-shell";
import { runSource } from "./playbook-types";
import { PlaybookListClient } from "./playbook-list-client";

export const dynamic = "force-dynamic";

/** A playbook id as the search links carry it: anything else in the address is not looked up. */
const PLAYBOOK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export default async function PlaybooksPage({ searchParams }: { searchParams?: Promise<{ after?: string; highlight?: string | string[] }> }) {
	// Reading playbooks admits to the page (and decides whether the sidebar offers it); managing and running
	// are controls inside it. With a bare session check, an account without it saw "no playbooks yet".
	const session = await requirePagePermission("playbook:read", { redirectTo: "/playbooks" });
	const canManage = sessionHasPermission(session, "playbook:manage");
	const canRun = sessionHasPermission(session, "playbook:run");
	const canReadServers = sessionHasPermission(session, "server:read");
	const canReadCommands = sessionHasPermission(session, "command:read");
	const canManageAlerts = sessionHasPermission(session, "notification:manage");
	const locale = await getServerLocale();

	// listPlaybooks projects webhook configuration for this reader before steps enter RSC props.
	const params = await searchParams;
	const after = params?.after;
	const rows = await listPlaybooks(session, { after, take: 101 });
	const playbooks = rows.slice(0, 100);
	// A search hit names the playbook it found (`highlight`): it is shown even when it sits past this page of 100,
	// read with the same scope and projection as the list (none when it is gone or not this reader's).
	const highlightId = firstSearchParam(params?.highlight);
	if (highlightId && PLAYBOOK_ID_RE.test(highlightId) && !playbooks.some((playbook) => playbook.id === highlightId)) {
		const linked = await getPlaybook(highlightId, session).catch(() => null);
		if (linked) playbooks.unshift(linked);
	}
	// Team-scoped VPS options for run_command step target picker (create form).
	const serverOptions = canManage && canReadServers
		? (await listServerProfiles(session)).map((s) => ({
				id: s.id,
				name: s.name,
				host: s.host,
				enabled: s.enabled,
				operatingSystem: s.operatingSystem,
			}))
		: [];

	// Fetch run history for each playbook in parallel; empty array per playbook
	// is fine for the M04 plan (limit to 5 per playbook, latest first).
	const runsByPlaybook: Record<string, Array<{
		id: string;
		status: string;
		dryRun: boolean;
		source?: string;
		startedAt: string | null;
		completedAt: string | null;
		errorMessage: string | null;
		stepResults: Array<{ stepId: string; status: string; summary?: string; summaryCode?: string; error?: string; commandRequestId?: string }>;
	}>> = {};
	if (playbooks.length > 0) {
		const batch = await listRecentPlaybookRunsForPlaybooks(
			playbooks.map((p) => p.id),
			session,
			5,
		);
		for (const p of playbooks) {
			const runs = batch[p.id] ?? [];
			runsByPlaybook[p.id] = runs.map((r) => ({
				id: r.id,
				status: r.status,
				dryRun: r.dryRun,
				source: runSource(r.triggerContext),
				startedAt: r.startedAt ? r.startedAt.toISOString() : null,
				completedAt: r.completedAt ? r.completedAt.toISOString() : null,
				errorMessage: r.errorMessage,
				stepResults: r.stepResults,
			}));
		}
	}

	const serialized = playbooks.map((p) => ({
		id: p.id,
		name: p.name,
		description: p.description,
		triggerType: p.triggerType,
		triggerConfig: p.triggerConfig,
		steps: p.steps,
		chainRetry: p.chainRetry,
		enabled: p.enabled,
		nextRunAt: p.nextRunAt ? p.nextRunAt.toISOString() : null,
		lastTriggeredAt: p.lastTriggeredAt ? p.lastTriggeredAt.toISOString() : null,
		ownerActive: p.ownerActive,
		createdAt: p.createdAt.toISOString(),
	}));

	return (
		<PageShell>
			<PlaybookListClient
				key={JSON.stringify([after, highlightId])}
				header={{
					eyebrow: t("playbooksPage.eyebrow", locale),
					title: t("playbooksPage.title", locale),
					description: t("playbooksPage.desc", locale),
				}}
				playbooks={serialized}
				runsByPlaybook={runsByPlaybook}
				servers={serverOptions}
				canManage={canManage}
				canRun={canRun}
				canReadCommands={canReadCommands}
				canManageAlerts={canManageAlerts}
			/>
			{(after || rows.length > 100) && (
				<nav className="flex flex-wrap items-center gap-4">
					{after && <Link href="/playbooks">{t("common.pagination.firstPage", locale)}</Link>}
					{rows.length > 100 && <Link href={`/playbooks?after=${encodeURIComponent(playbooks.at(-1)!.id)}`}>{t("common.pagination.next", locale)}</Link>}
				</nav>
			)}
		</PageShell>
	);
}
