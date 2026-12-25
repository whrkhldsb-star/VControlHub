import { PageShell } from "@/components/page-shell";
import { dashboardCommands, failedTaskSummary, openIncidentSummary } from "@/lib/dashboard/attention-queries";
import { listActiveAnnouncements } from "@/lib/announcement/service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requireSession } from "@/lib/auth/require-session";
import { isCommandDerivedTitle, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { canReadCommandBody } from "@/lib/command/visibility";
import { formatDateTime, formatShortTime } from "@/lib/datetime/format";
import { buildAttentionChecks } from "@/lib/dashboard/attention";
import { buildSetupChecklist, countPendingSetupItems, filterSetupChecklist } from "@/lib/dashboard/setup-checklist";
import { loadSidebarDeclaredPermissions } from "@/lib/auth/declared-permissions";
import { navItems } from "@/components/nav-items";
import { dashboardStats } from "@/lib/monitoring/dashboard";
import { getOperationTaskTitle } from "@/lib/i18n/domain-labels";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { logError } from "@/lib/logging";
import { getUnreadCount } from "@/lib/notification/service";
import { downloadSummary } from "@/lib/dashboard/download-summary";
import { listServerProfiles } from "@/lib/server/service";
import { serversNotOnlineOf } from "@/lib/server/fleet-state";
import { configuredPlatformChannels } from "@/lib/notification/platform-channels";
import { getSetting } from "@/lib/settings/service";
import { getStorageOverview } from "@/lib/storage/service";

import { incidentTitle } from "./alert-rules/incident-labels";
import { DashboardAnalyticsPanel } from "./dashboard-analytics-panel";
import { DashboardAttention } from "./dashboard-attention";
import { DashboardFeatureMap } from "./dashboard-feature-map";
import {
  DashboardAnnouncements,
  DashboardLocalizedHeader,
  DashboardQuickLinks,
  DashboardRecentActivity,
  DashboardServerHero,
  DashboardStatsSection,
} from "./dashboard-localized-sections";
import { DashboardPreferenceClient } from "./dashboard-preference-client";
import { DashboardSetupChecklist } from "./dashboard-setup-checklist";

const featureMapHrefs = navItems.map((item) => item.href);

export async function DashboardContent({ sessionPath }: { sessionPath: "/" | "/dashboard" }) {
  const session = await requireSession(sessionPath);
  // The dashboard is available to every signed-in account, but its widgets
  // still carry the same data-class permissions as their target pages. Keep a
  // custom role without one of those permissions from receiving the underlying
  // command text, audit records, server inventory, or storage metadata in the
  // server component payload.
  const canReadServers = sessionHasPermission(session, "server:read");
  const canReadStorage = sessionHasPermission(session, "storage:read");
  const canReadCommands = sessionHasPermission(session, "command:read");
  const canManageNotifications = sessionHasPermission(session, "notification:manage");
  const canManageSettings = sessionHasPermission(session, "user:manage");
  // The checks at the top follow the pages that deal with what they find.
  const canReadTasks = sessionHasPermission(session, "task:read");
  const canApproveCommands = canReadCommands && sessionHasPermission(session, "command:approve");
  const checkedAt = new Date();
  const [
    servers,
    storage,
    commands,
    { recentAuditLogs, activeScheduledTasks, enabledAlertRuleCount, backupScheduleCount, serversWithMonthlyCost, editableServerCount },
    downloads,
    unreadNotifications,
    dragReorderEnabledRaw,
    outboundChannels,
    announcements,
    openIncidents,
    failedTasks,
    notOnline,
  ] = await Promise.all([
    canReadServers ? listServerProfiles(session) : Promise.resolve([]),
    canReadStorage
      ? getStorageOverview(session, { includeEntries: false })
      : Promise.resolve({ stats: { totalNodes: 0, totalEntries: 0 } }),
    canReadCommands ? dashboardCommands(session) : { requests: [], pendingApprovals: 0, review: null },
    dashboardStats(session),
    canReadStorage
      ? downloadSummary(session).then((result) => result.totals).catch((error) => {
        logError("Dashboard download ACL summary unavailable", error);
        return null;
      })
      : Promise.resolve(null),
    getUnreadCount(session.userId),
    getSetting("dashboard.layout.dragReorderEnabled"),
    canManageSettings ? configuredPlatformChannels() : Promise.resolve([]),
    listActiveAnnouncements().catch(() => []),
    // A check that cannot be made is left out of the block rather than reported as clear. OPEN incidents are the
    // ones nobody has acknowledged yet; the list comes worst level first.
    canManageNotifications
      ? openIncidentSummary(session).catch(() => null)
      : Promise.resolve(null),
    canReadTasks
      ? failedTaskSummary(session, checkedAt)
        .catch(() => null)
      : Promise.resolve(null),
    // The servers page's reading of the stored verdicts: what does not answer, cannot be managed, or has no result.
    canReadServers ? serversNotOnlineOf(session, checkedAt).catch((error) => {
      logError("Dashboard server states unavailable", error);
      return null;
    }) : Promise.resolve(null),
  ]);

  const enabledServers = servers.filter((server) => server.enabled);
  const { requests } = commands;
  const queue = {
    pendingApprovals: canApproveCommands ? commands.review?.count ?? 0 : commands.pendingApprovals,
    downloads: downloads && {
      running: downloads.RUNNING ?? 0,
      pending: downloads.PENDING ?? 0,
      completed: downloads.COMPLETED ?? 0,
      failed: downloads.FAILED ?? 0,
    },
    unreadNotifications,
    activeScheduledTasks,
  };
  const locale = await getServerLocale();
  const recentAudit = recentAuditLogs.map((log) => ({
    ...log,
    createdAt: log.createdAt.toISOString(),
    formattedCreatedAt: formatDateTime(log.createdAt, locale),
  }));
  const bodyOwners = await resolveCommandBodyOwners(requests);
  const recentRequests = requests.map((request) => {
    const showBody = canReadCommandBody(session.userId, bodyOwners.get(request.id) ?? null, canApproveCommands);
    const titleHidden = !showBody && isCommandDerivedTitle(request.title, request.command);
    return {
      id: request.id,
      title: titleHidden ? "" : request.title,
      titleHidden,
      command: showBody ? request.command : null,
      status: request.status,
      isAssistantInitiated: request.isAssistantInitiated,
      requester: request.requester,
      targetCount: request.targetCount,
    };
  });
  // Each row links to the page that completes it; an account without that
  // permission would only reach "no permission", so it never sees the row.
  const setupItems = filterSetupChecklist(
    buildSetupChecklist({
      enabledServerCount: enabledServers.length,
      draftId: servers.find(server => server.onboardingStatus === "DRAFT")?.id,
      enabledAlertRuleCount: enabledAlertRuleCount ?? 0,
      outboundConfigured: outboundChannels.length > 0,
      backupScheduleCount,
      serversWithMonthlyCost,
      editableServerCount: editableServerCount ?? undefined,
      canRecordCosts: sessionHasPermission(session, "cost:read") && sessionHasPermission(session, "cost:manage"),
    }),
    (permission) => sessionHasPermission(session, permission),
  );
  // Named the way their own pages name them, in the viewer's language: incidents store English text for the
  // outbound channels, and a backup task's stored title reads "DATABASE backup".
  const translate = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const attentionChecks = buildAttentionChecks({
    servers: notOnline && notOnline.map((server) => ({
      ...server, lastAnsweredAt: server.lastAnsweredAt ? formatDateTime(server.lastAnsweredAt, locale) : null,
    })),
    openIncidents: openIncidents && {
      count: openIncidents.count, latest: openIncidents.latest ? incidentTitle(openIncidents.latest, translate) : null,
      href: openIncidents.href, serverIds: openIncidents.serverIds,
    },
    failedTasks: failedTasks && {
      count: failedTasks.count, latest: failedTasks.latest ? getOperationTaskTitle(translate, failedTasks.latest) : null,
      atLeast: failedTasks.complete === false,
    },
    // Waiting for this account: its own requests go to another reviewer (unless it manages the team).
    pendingApprovals: canApproveCommands
      ? commands.review
      : null,
    now: checkedAt,
  });
  const firstRun = canReadServers && enabledServers.length === 0;
  // Servers were just added and nothing is known of any: neither all right nor a matter.
  const allWaiting = Boolean(notOnline?.length) && notOnline!.length === enabledServers.length && notOnline!.every((server) => server.waiting);
  const serverState = !firstRun ? (allWaiting ? "waiting" : undefined)
    : servers.length > 0 ? "disabled"
    : enabledAlertRuleCount === 0 ? "unconfigured" : "empty";
  // The feature map lists the pages the sidebar would show this account.
  const declaredPermissions = loadSidebarDeclaredPermissions(featureMapHrefs);
  const visibleHrefs = featureMapHrefs.filter((href) => {
    const required = declaredPermissions[href] ?? [];
    return required.length === 0 || required.some((permission) => sessionHasPermission(session, permission));
  });
  const dashboardAnnouncements = announcements.slice(0, 3).map((item) => ({
    id: item.id,
    title: item.title,
    body: item.body,
    level: item.level,
    pinned: item.pinned,
    startsAt: item.startsAt.toISOString(),
    formattedStartsAt: formatDateTime(item.startsAt, locale),
  }));

  return (
    <PageShell>
      <DashboardLocalizedHeader
        canReadServers={canReadServers}
        canReadTasks={canReadTasks}
        setupPending={countPendingSetupItems(setupItems)}
      />
      {firstRun ? <DashboardSetupChecklist items={setupItems} /> : null}
      <DashboardAttention checks={attentionChecks} checkedAt={formatShortTime(checkedAt, locale)} serverState={serverState} />
      <DashboardAnnouncements items={dashboardAnnouncements} total={announcements.length} />
      {firstRun ? null : <DashboardSetupChecklist items={setupItems} />}
      <DashboardStatsSection
        storage={{
          serverTotal: servers.length,
          serverEnabled: enabledServers.length,
          totalNodes: storage.stats.totalNodes,
          totalEntries: storage.stats.totalEntries,
        }}
        queue={queue}
      />
      <DashboardPreferenceClient dragReorderEnabled={dragReorderEnabledRaw !== "false"}>
        <DashboardServerHero
          summary={{
            total: servers.length,
            enabled: enabledServers.length,
            disabled: servers.length - enabledServers.length,
            sshKey: servers.filter((server) => server.sshKey).length,
            directGateway: servers.filter((server) => server.directGateway?.enabled).length,
          }}
        />
        <DashboardQuickLinks {...queue} visible={{ servers: canReadServers, storage: canReadStorage, commands: canReadCommands }} />
        <div data-dashboard-widget="analytics">
          <DashboardAnalyticsPanel />
        </div>
        <DashboardRecentActivity recentRequests={recentRequests} recentAuditLogs={recentAudit} />
      </DashboardPreferenceClient>
      <DashboardFeatureMap visibleHrefs={visibleHrefs} />
    </PageShell>
  );
}
