"use client";

import Link from "next/link";

import { PageHeader, EmptyState, ListPanel, ListRow, MetricPanel } from "@/components/page-shell";
import {
  IconBadgeCheck,
  IconBell,
  IconCalendarClock,
  IconChevronRight,
  IconDownload,
  IconFolder,
  IconServer,
} from "@/components/nav-icons";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Badge as TagBadge } from "@/components/ui-primitives";
import { announcementLevelLabel, announcementLevelTone } from "@/lib/announcement/level";
import { useI18n } from "@/lib/i18n/use-locale";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { ButtonLink } from "@/components/action-button";
import { markdownExcerpt } from "@/lib/markdown/render-markdown";

import { SetupChecklistReopenButton } from "./dashboard-setup-checklist";

const AUDIT_ACTOR_LABEL_KEYS: Record<string, string> = {
  USER: "dashboard.actor-user",
  SYSTEM: "dashboard.actor-system",
  ASSISTANT: "dashboard.actor-assistant",
};

type DashboardServerSummary = {
  total: number;
  enabled: number;
  disabled: number;
  sshKey: number;
  directGateway: number;
};

type DashboardStorageSummary = {
  serverTotal: number;
  serverEnabled: number;
  totalNodes: number;
  totalEntries: number | string;
};

type DashboardQueueSummary = {
  pendingApprovals: number;
  downloads: {
    running: number;
    /** Queued (and paused) tasks: work still to do, counted like running. */
    pending?: number;
    completed: number;
    failed: number;
  } | null;
  unreadNotifications: number;
  activeScheduledTasks: number;
};

type DashboardQuickLinksProps = DashboardQueueSummary & { visible?: { servers: boolean; storage: boolean; commands: boolean } };

type DashboardAnnouncement = {
  id: string;
  title: string;
  body: string;
  level: string;
  pinned: boolean;
  startsAt: string;
  formattedStartsAt: string;
};

/** Active platform announcements, pinned first; the full list is on /announcements. */
export function DashboardAnnouncements({ items, total }: { items: DashboardAnnouncement[]; total: number }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <ListPanel
      title={t("dashboard.announcements.title")}
      count={total >= 50 ? "50+" : total}
      className="mb-6"
      actions={<Link href="/announcements" className="inline-flex items-center gap-0.5 text-[13px] font-medium text-[var(--accent)] transition hover:text-[var(--accent-hover)]">{t("dashboard.view-all")}<IconChevronRight size={14} /></Link>}
    >
      {items.map((item) => (
        <ListRow key={item.id}>
          {/* The title is what an announcement says: on a phone it has the row, and the time comes last. */}
          <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="flex min-w-0 items-start gap-2">
              <StatusBadge tone={announcementLevelTone(item.level)} size="sm" className="shrink-0">{announcementLevelLabel(t, item.level)}</StatusBadge>
              {item.pinned ? <TagBadge tone="accent" className="shrink-0">{t("common.pinned")}</TagBadge> : null}
              <span className="line-clamp-2 min-w-0 text-sm font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]" title={item.title}>{item.title}</span>
            </div>
            <time className="text-xs text-[var(--text-muted)] max-sm:order-last" dateTime={item.startsAt} suppressHydrationWarning>{item.formattedStartsAt}</time>
            <p className="line-clamp-2 text-[13px] leading-5 text-[var(--text-secondary)] sm:col-span-2">{markdownExcerpt(item.body)}</p>
          </div>
        </ListRow>
      ))}
    </ListPanel>
  );
}

/**
 * The page's title, what the page is for and its ways onward. The account is named by the user menu, not here.
 * Each way onward shows only to an account that may open its page: a viewer without it would land on
 * "no permission".
 */
export function DashboardLocalizedHeader({
  canReadServers = true,
  canReadTasks = true,
  setupPending = 0,
}: {
  canReadServers?: boolean;
  canReadTasks?: boolean;
  /** Setup steps still open; the header offers the hidden checklist back while there are any. */
  setupPending?: number;
}) {
  const { t } = useI18n();
  const title = t("dashboard.title");
  return (
    <PageHeader eyebrow={t("nav.dashboard")} title={title} description={t("dashboard.description")}>
      <SetupChecklistReopenButton pending={setupPending} />
      {canReadServers ? (
        <ButtonLink variant="primary" href="/servers" iconRight={<IconChevronRight aria-hidden />}>
          {t("nav.servers")}
        </ButtonLink>
      ) : null}
      {canReadTasks ? (
        <ButtonLink variant={canReadServers ? "secondary" : "primary"} href="/operation-tasks">
          {t("nav.operation-tasks")}
        </ButtonLink>
      ) : null}
    </PageHeader>
  );
}

export function DashboardServerHero({ summary }: { summary: DashboardServerSummary }) {
  const { t } = useI18n();
  const eyebrow = t("dashboard.server-overview");
  const onlineLabel = t("dashboard.enabled-nodes");
  const disabledLabel = t("dashboard.disabled-nodes");
  const sshLabel = t("dashboard.ssh-key-bound");
  const gatewayLabel = t("dashboard.direct-gateway");

  return (
    <MetricPanel
      data-dashboard-widget="server-status"
      eyebrow={eyebrow}
      title={t("dashboard.server-hero.title", { count: summary.enabled })}
      description={t("dashboard.server-hero.description", { total: summary.total, sshKey: summary.sshKey, gateway: summary.directGateway })}
      metrics={[
        { label: onlineLabel, value: String(summary.enabled), tone: summary.enabled > 0 ? "emerald" : undefined },
        { label: disabledLabel, value: String(summary.disabled), tone: summary.disabled > 0 ? "amber" : undefined },
        { label: sshLabel, value: `${summary.sshKey}/${summary.total}` },
        { label: gatewayLabel, value: String(summary.directGateway) },
      ]}
    />
  );
}

export function DashboardStatsSection({ storage, queue }: { storage: DashboardStorageSummary; queue: DashboardQueueSummary }) {
  const { t } = useI18n();
  const coreTitle = t("dashboard.core-resources");
  const queueTitle = t("dashboard.ops-queue");
  const vpsNodes = t("dashboard.vps-nodes");
  const storageNodes = t("dashboard.storage-nodes");
  const fileEntries = t("dashboard.file-entries");
  const pending = t("dashboard.pending-approvals");
  const downloads = t("dashboard.download-tasks");

  const counts = queue.downloads;
  const queued = counts?.pending ?? 0;
  const active = counts !== null && (counts.running > 0 || queued > 0);
  // A count and its word are one entry each ("1 running", "3 个运行中"): glued in code they could not agree.
  const downloadValue = !counts ? "—" : counts.running > 0
    ? t("dashboard.count.running", { count: counts.running })
    : queued > 0
      ? t("dashboard.count.queued", { count: queued })
      : String(counts.completed + counts.failed);
  const downloadDetail = active
    ? [
        counts.running > 0 ? t("dashboard.count.running", { count: counts.running }) : null,
        queued > 0 ? t("dashboard.count.queued", { count: queued }) : null,
        t("dashboard.count.completed", { count: counts.completed }),
        t("dashboard.count.failed", { count: counts.failed }),
      ].filter(Boolean).join(" · ")
    : undefined;

  return (
    <section className="mb-6 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <MetricPanel
        title={coreTitle}
        columns={3}
        metrics={[
          { label: vpsNodes, value: String(storage.serverTotal), detail: t("dashboard.enabled-count", { count: storage.serverEnabled }), href: "/servers" },
          { label: storageNodes, value: String(storage.totalNodes), href: "/files" },
          { label: fileEntries, value: String(storage.totalEntries), href: "/files" },
        ]}
      />
      <MetricPanel
        title={queueTitle}
        columns={4}
        metrics={[
          { label: pending, value: String(queue.pendingApprovals), tone: queue.pendingApprovals > 0 ? "amber" : undefined, href: "/requests" },
          { label: downloads, value: downloadValue, tone: active ? "cyan" : undefined, detail: counts ? [downloadDetail, t("dashboard.downloadHistoryWindow")].filter(Boolean).join(" · ") : undefined, href: "/downloads" },
          { label: t("dashboard.unread-notifications"), value: String(queue.unreadNotifications), tone: queue.unreadNotifications > 0 ? "amber" : undefined, href: "/notifications" },
          { label: t("dashboard.active-schedules"), value: String(queue.activeScheduledTasks), href: "/scheduled-tasks" },
        ]}
      />
    </section>
  );
}

export function DashboardQuickLinks({ pendingApprovals, downloads, unreadNotifications, activeScheduledTasks, visible }: DashboardQuickLinksProps) {
  const { t } = useI18n();
  const labels = {
    servers: t("dashboard.quick.servers"),
    serversDesc: t("dashboard.quick.servers-desc"),
    files: t("dashboard.quick.files"),
    filesDesc: t("dashboard.quick.files-desc"),
    downloads: t("dashboard.quick.downloads"),
    downloadsDesc: t("dashboard.quick.downloads-desc"),
    approvals: t("dashboard.quick.approvals"),
    approvalsDesc: t("dashboard.quick.approvals-desc"),
    scheduled: t("dashboard.quick.scheduled"),
    scheduledDesc: t("dashboard.quick.scheduled-desc"),
    notifications: t("dashboard.quick.notifications"),
    notificationsDesc: t("dashboard.quick.notifications-desc"),
  };

  return (
    <section data-dashboard-widget="quick-links" className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {visible?.servers !== false && <QuickLink href="/servers" title={labels.servers} desc={labels.serversDesc} icon={<IconServer />} />}
      {visible?.storage !== false && <QuickLink href="/files" title={labels.files} desc={labels.filesDesc} icon={<IconFolder />} />}
      {visible?.storage !== false && <QuickLink href="/downloads" title={labels.downloads} desc={labels.downloadsDesc} icon={<IconDownload />} badge={downloads && downloads.running > 0 ? t("dashboard.count.running", { count: downloads.running }) : undefined} badgeColor="cyan" />}
      {visible?.commands !== false && <QuickLink href="/requests" title={labels.approvals} desc={labels.approvalsDesc} icon={<IconBadgeCheck />} badge={pendingApprovals > 0 ? t("dashboard.count.pending", { count: pendingApprovals }) : undefined} badgeColor="amber" />}
      {visible?.commands !== false && <QuickLink href="/scheduled-tasks" title={labels.scheduled} desc={labels.scheduledDesc} icon={<IconCalendarClock />} badge={activeScheduledTasks > 0 ? t("dashboard.count.active", { count: activeScheduledTasks }) : undefined} badgeColor="cyan" />}
      <QuickLink href="/notifications" title={labels.notifications} desc={labels.notificationsDesc} icon={<IconBell />} badge={unreadNotifications > 0 ? t("dashboard.count.unread", { count: unreadNotifications }) : undefined} badgeColor="amber" />
    </section>
  );
}

type DashboardAuditLog = {
  id: string;
  action: string;
  severity: "INFO" | "WARNING" | "CRITICAL" | string;
  actorType: string;
  actor?: { username: string; displayName: string | null } | null;
  createdAt: string;
  formattedCreatedAt: string;
};

type DashboardCommandRequest = {
  id: string;
  title: string;
  titleHidden?: boolean;
  command: string | null;
  status: string;
  isAssistantInitiated: boolean;
  requester: { username: string; displayName: string | null };
  targetCount: number;
};

/** Audit actions are machine keys (`auth.login_password_ok`); show the audit page's label when one exists. */
function auditActionLabel(t: (key: string) => string, action: string): string {
  const key = `audit.action.${action}`;
  const label = t(key);
  return label === key ? action : label;
}

export function DashboardRecentActivity({ recentRequests, recentAuditLogs }: { recentRequests: DashboardCommandRequest[]; recentAuditLogs: DashboardAuditLog[] }) {
  const { t } = useI18n();
  const approvalsTitle = t("dashboard.recent-approvals");
  const auditTitle = t("dashboard.recent-audit");
  const noRequests = t("dashboard.no-command-requests");
  const noAudit = t("dashboard.no-audit-logs");
  const assistant = t("dashboard.actor-assistant");
  const user = t("dashboard.actor-user");
  const viewAll = t("dashboard.view-all");

  return (
    <section data-dashboard-widget="audit-log" className="mt-6 grid gap-4 lg:grid-cols-2">
      <ListPanel
        title={approvalsTitle}
        count={recentRequests.length}
        empty={recentRequests.length === 0 ? <EmptyState text={noRequests} /> : undefined}
      >
        {recentRequests.map((request) => (
          <article key={request.id} className="px-4 py-3 transition-colors hover:bg-[var(--surface-hover)] sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h3 className="ui-title-group truncate">{request.titleHidden ? t("dashboard.command-hidden") : localizeRequestTitle(request.title, t)}</h3>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  {request.requester.displayName || request.requester.username}
                  {request.isAssistantInitiated ? ` · ${assistant}` : ` · ${user}`}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge color={request.status === "PENDING_APPROVAL" ? "amber" : request.status === "APPROVED" || request.status === "COMPLETED" ? "emerald" : request.status === "FAILED" || request.status === "REJECTED" ? "rose" : "slate"}>
                  {getDomainStatusLabel(t, request.status)}
                </Badge>
                <Badge color="slate">{t("dashboard.targets", { count: request.targetCount })}</Badge>
              </div>
            </div>
            <p className="mt-2 truncate rounded-md bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-secondary)]">{request.command ?? t("dashboard.command-hidden")}</p>
          </article>
        ))}
      </ListPanel>
      <ListPanel
        title={auditTitle}
        count={recentAuditLogs.length}
        actions={<Link href="/audit" className="inline-flex items-center gap-0.5 text-[13px] font-medium text-[var(--accent)] transition hover:text-[var(--accent-hover)]">{viewAll}<IconChevronRight size={14} /></Link>}
        empty={recentAuditLogs.length === 0 ? <EmptyState text={noAudit} /> : undefined}
      >
        {recentAuditLogs.map((log) => (
          <ListRow key={log.id}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <Badge color={log.severity === "WARNING" ? "amber" : log.severity === "CRITICAL" ? "rose" : "slate"}>{auditActionLabel(t, log.action)}</Badge>
              <span className="min-w-[6rem] flex-1 truncate text-[var(--text-muted)]">{log.actor?.displayName ?? log.actor?.username ?? t(AUDIT_ACTOR_LABEL_KEYS[log.actorType] ?? "dashboard.actor-user")}</span>
              <time className="ml-auto shrink-0 whitespace-nowrap text-[var(--text-muted)]" dateTime={log.createdAt} suppressHydrationWarning>{log.formattedCreatedAt}</time>
            </div>
          </ListRow>
        ))}
      </ListPanel>
    </section>
  );
}

function QuickLink({ href, title, desc, icon, badge, badgeColor }: { href: string; title: string; desc: string; icon: React.ReactNode; badge?: string; badgeColor?: "cyan" | "amber" }) {
  return (
    <Link
      data-card
      href={href}
      className="group flex items-start gap-3 !p-4 transition duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)] [&>svg]:h-[18px] [&>svg]:w-[18px]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="text-sm font-semibold text-[var(--text-primary)]">{title}</span>
          {badge ? <StatusBadge tone={badgeColor === "cyan" ? "accent" : "warning"}>{badge}</StatusBadge> : null}
        </span>
        <span className="mt-0.5 block text-[13px] leading-5 text-[var(--text-muted)]">{desc}</span>
      </span>
      <IconChevronRight size={16} className="mt-0.5 shrink-0 text-[var(--text-disabled)] transition group-hover:translate-x-0.5 group-hover:text-[var(--text-muted)]" />
    </Link>
  );
}

function Badge({ color, children }: { color: "amber" | "emerald" | "rose" | "slate"; children: React.ReactNode }) {
  const tone: StatusTone =
    color === "amber" ? "warning" : color === "emerald" ? "success" : color === "rose" ? "danger" : "neutral";
  return <StatusBadge tone={tone}>{children}</StatusBadge>;
}

