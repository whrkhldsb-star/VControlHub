import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { PageShell, PageHeader } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { QuickServicesClient } from "./quick-services-client";
import { InstallReveal } from "./reveal-client";

export const dynamic = "force-dynamic";

export default async function QuickServicesPage({ searchParams }: { searchParams?: Promise<{ server?: string | string[]; service?: string; reveal?: string }> }) {
	// Every quick-service action needs docker:manage; without it the page
	// would only render buttons whose requests the API refuses.
	const session = await requirePagePermission("docker:manage", { redirectTo: "/quick-services" });
	const query = await searchParams;
	const requested = query?.server;
	const server = Array.isArray(requested) ? requested[0] : requested;
	const locale = await getServerLocale();

	return (
		<PageShell>
			<PageHeader eyebrow={t("qsPage.eyebrow", locale)} title={t("qsPage.title", locale)} description={t("qsPage.description", locale)} />
			{/* Always mounted: once it has taken the reveal token out of the address, a re-render without the query must not drop it. */}
			<InstallReveal
				key={JSON.stringify([session.userId, session.currentTeamId])}
				token={typeof query?.reveal === "string" && typeof query.service === "string" ? query.reveal : null}
				slug={typeof query?.service === "string" ? query.service : null}
				serverId={server ?? null}
			/>
			<QuickServicesClient
				key={session.currentTeamId ?? "global"}
				requestedServer={server}
				canManage
				canManageHubHost={isGlobalTeamManager(session)}
				canReadTasks={sessionHasPermission(session, "task:read")}
				canReadServers={sessionHasPermission(session, "server:read")}
			/>
		</PageShell>
	);
}
