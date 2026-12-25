import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { getServerInventory } from "@/lib/server/inventory";
import { currentCustomerLabel } from "@/lib/team/service";
import { listLiveCustomerOptions } from "@/lib/user";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { PageGuide } from "@/components/page-guide";
import { PageShell, PageHeader } from "@/components/page-shell";
import { listOutdatedNativeAgents } from "@/lib/server/agent/outdated-agents";
import { downWatchedServicesOf } from "@/lib/server-services";
import { logError } from "@/lib/logging";
import { getServerLocale, t as translate, type TFn } from "@/lib/i18n/translations";

import { getServerFormOptions } from "./actions-form-options";
import { AgentUpdateNotice } from "./agent-update-notice";
import { BatchServerActionPanel } from "./batch-server-action-panel";
import { CommandLaunchForm } from "./command-launch-form";
import { ServerCreateForm } from "./server-create-form";
import { SshKeyCreateForm } from "./ssh-key-create-form";
import { ServerTabLayout } from "./server-tab-layout";
import { SshKeyOptionsProvider } from "./ssh-key-options";
import { ServerInventory } from "./server-inventory";
import { ServerFleetCounts } from "./server-fleet-counts";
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
  let inventory, formOptions, targetCustomer, customerOptions, outdatedAgents;
  try {
    [inventory, formOptions, targetCustomer, customerOptions, outdatedAgents] = await Promise.all([
      getServerInventory(session, await searchParams),
      canManageServers ? getServerFormOptions() : Promise.resolve({ sshKeys: [] }),
      // The create forms name the customer this render belongs to and send its id back.
      canManageServers ? currentCustomerLabel(session) : Promise.resolve(undefined),
      choosesCustomer ? listLiveCustomerOptions() : Promise.resolve(undefined),
      canManageServers ? listOutdatedNativeAgents(session) : Promise.resolve(null),
    ]);
  } catch (e) {
    logError("[ServersPage] Data fetch error:", e);
    throw e;
  }

  const { stats } = inventory;
  // What is wrong on each card beside its live probe: the watched services that are down, read once for the page.
  // A server that is switched off is not looked at: what was seen of it last is no news.
  const downServices = Object.fromEntries(await downWatchedServicesOf(inventory.servers.filter((server) => server.enabled).map((server) => server.id)));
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

      {stats.total > 0 ? <ServerFleetCounts counts={stats} active={inventory.query.status} t={t} /> : null}
      {outdatedAgents ? <AgentUpdateNotice {...outdatedAgents} /> : null}

      <AutoProbeProvider>
      <ServerTabLayout
        selectedServerId={inventory.serverId}
        initialPanel={stats.total === 0 && canManageServers ? "create" : "nodes"}
        nodesPanel={
          <SshKeyOptionsProvider sshKeys={formOptions.sshKeys}>
            <ServerInventory inventory={inventory} downServices={downServices} canManageServers={canManageServers} canUseSshTerminal={canUseSshTerminal} canLaunchCommands={canLaunchCommands} />
          </SshKeyOptionsProvider>
        }
        commandPanel={canLaunchCommands ? <CommandLaunchForm key={inventory.loadedAt} servers={[]} allowDirectExecution={canExecuteCommands} remoteTargets /> : undefined}
        createPanel={
          canManageServers ? <ServerCreateForm sshKeys={formOptions.sshKeys} targetCustomer={createTarget} canLaunchCommands={canLaunchCommands} /> : undefined
        }
        sshKeysPanel={
          canManageServers ? <SshKeyCreateForm targetCustomer={createTarget} /> : undefined
        }
        batchPanel={canManageServers ? <BatchServerActionPanel key={inventory.loadedAt} /> : undefined}
      />
      </AutoProbeProvider>
      </PageShell>
  );
}
