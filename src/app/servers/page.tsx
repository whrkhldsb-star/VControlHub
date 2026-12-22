import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getServerInventory } from "@/lib/server/inventory";
import { currentCustomerLabel } from "@/lib/team/service";
import { listLiveCustomerOptions } from "@/lib/user";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { PageGuide } from "@/components/page-guide";
import { PageShell, PageHeader, StatCard, StatGrid } from "@/components/page-shell";
import { logError } from "@/lib/logging";
import { getServerLocale, t as translate, type TFn } from "@/lib/i18n/translations";

import { getServerFormOptions } from "./actions-form-options";
import { ServerOperationPanel } from "./server-operation-panel";
import { ServerCreateForm } from "./server-create-form";
import { SshKeyCreateForm } from "./ssh-key-create-form";
import { ServerTabLayout } from "./server-tab-layout";
import { SshKeyOptionsProvider } from "./ssh-key-options";
import { ServerInventory } from "./server-inventory";
import { AutoProbeProvider } from "./auto-probe-context";
import { ButtonLink } from "@/components/action-button";
import { Plus } from "@/components/icons";

export const dynamic = "force-dynamic";

export default async function ServersPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
	const locale = await getServerLocale();
	const t: TFn = (key, vars) => translate(key, locale, vars);
	const session = await requirePagePermission("server:read", { redirectTo: "/servers" });
	const canManageServers = sessionHasPermission(session, "server:write");
	const canUseSshTerminal = sessionHasPermission(session, "server:ssh");
	const canLaunchCommands = sessionHasPermission(session, "command:create");
	const canExecuteCommands = sessionHasPermission(session, "command:execute");
	const canApproveCommands = sessionHasPermission(session, "command:approve");
	const canUseAi = sessionHasPermission(session, "ai:chat");
	// A platform administrator in the all-customers view picks the customer inside the create forms: those
	// refused only after everything was typed, and switching the sidebar customer reloaded the page and lost it.
	const choosesCustomer = canManageServers && seesAllCustomers(session);
	let inventory, formOptions, targetCustomer, customerOptions;
	try {
		[inventory, formOptions, targetCustomer, customerOptions] = await Promise.all([
			getServerInventory(session, await searchParams),
			canManageServers ? getServerFormOptions() : Promise.resolve({ sshKeys: [] }),
			// The create forms name the customer this render belongs to and send its id back.
			canManageServers ? currentCustomerLabel(session) : Promise.resolve(undefined),
			choosesCustomer ? listLiveCustomerOptions() : Promise.resolve(undefined),
		]);
	} catch (e) {
		logError("[ServersPage] Data fetch error:", e);
		throw e;
	}

	const { stats } = inventory;
	const createTarget = targetCustomer && customerOptions ? { ...targetCustomer, options: customerOptions } : targetCustomer;

	return (
		<PageShell>
			<PageHeader
				eyebrow={t("serversPage.eyebrow")}
				title={t("serversPage.title")}
				description={t("serversPage.desc")}
			>
				<div className="flex flex-wrap items-center gap-2">
					{/* A native anchor: the tab layout switches panels on hashchange. */}
					{canManageServers ? <a href="#servers-create" data-action-button data-variant="primary" data-size="md">
						<Plus size={16} aria-hidden />
						{t("serversPage.tabs.addVps")}
					</a> : null}
					{canApproveCommands ? <ButtonLink variant="secondary" href="/requests">
						{t("serversPage.link.request")}
					</ButtonLink> : null}
					{canUseAi ? <ButtonLink variant="outline" href={`/ai?q=${encodeURIComponent(t("serversPage.askAiFleetPrefill"))}`}>
						{t("serversPage.askAi")}
					</ButtonLink> : null}
				</div>
			</PageHeader>
			<PageGuide className="mb-5" title={t("serversPage.connectionGuide")} steps={[t("serversPage.terminalModes"), t("serversPage.desktopModes")]} />

			{stats.total > 0 ? <StatGrid cols={3} className="mb-5">
				<StatCard label={t("serversPage.stat.total")} value={String(stats.total)} />
				<StatCard label={t("serversPage.stat.enabled")} value={String(stats.enabled)} accent={stats.enabled > 0} accentColor="emerald" />
				<StatCard label={t("serversPage.stat.storage")} value={String(stats.storage)} accent={stats.storage > 0} accentColor="cyan" />
			</StatGrid> : null}

			<AutoProbeProvider>
			<ServerTabLayout
				selectedServerId={inventory.serverId}
				initialPanel={stats.total === 0 && canManageServers ? "create" : "nodes"}
				nodesPanel={
					<SshKeyOptionsProvider sshKeys={formOptions.sshKeys}>
						<ServerInventory inventory={inventory} canManageServers={canManageServers} canUseSshTerminal={canUseSshTerminal} canLaunchCommands={canLaunchCommands} />
					</SshKeyOptionsProvider>
				}
				commandPanel={canLaunchCommands ? <ServerOperationPanel key={inventory.loadedAt} kind="command" allowDirectExecution={canExecuteCommands} /> : undefined}
				createPanel={
					canManageServers ? <ServerCreateForm sshKeys={formOptions.sshKeys} targetCustomer={createTarget} canLaunchCommands={canLaunchCommands} /> : undefined
				}
				sshKeysPanel={
					canManageServers ? <SshKeyCreateForm targetCustomer={createTarget} /> : undefined
				}
				batchPanel={canManageServers ? <ServerOperationPanel key={inventory.loadedAt} kind="batch" /> : undefined}
			/>
			</AutoProbeProvider>
			</PageShell>
	);
}
