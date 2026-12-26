"use client";

import Link from "next/link";

import { PageHeader, EmptyState, ListPanel, ListRow, MetricPanel, type Metric } from "@/components/page-shell";
import { IconBadgeCheck, IconBell, IconCalendarClock, IconChevronRight, IconDownload, IconFolder, IconServer } from "@/components/nav-icons";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { announcementLevelLabel, announcementLevelTone } from "@/lib/announcement/level";
import { commandStatusTone } from "@/lib/command/status-tone";
import { labelOr, type TFn } from "@/lib/i18n/core";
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

export type DashboardSectionVisibility = {
  servers: boolean;
  storage: boolean;
  commands: boolean;
};

const allSections: DashboardSectionVisibility = { servers: true, storage: true, commands: true };
type DashboardQuickLinksProps = DashboardQueueSummary & { visible?: DashboardSectionVisibility };

function DashboardMetrics({ title, metrics }: { title: string; metrics: Metric[] }) {
  if (!metrics.length) return null;
  return (
    <MetricPanel
      title={title}
      columns={metrics.length === 4 ? 4 : metrics.length === 3 ? 3 : 2}
      className={metrics.length === 1 ? "[&>div:last-child>*]:col-span-full" : undefined}
      metrics={metrics}
    />
  );
}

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
              {item.pinned ? <Badge tone="accent" className="shrink-0">{t("common.pinned")}</Badge> : null}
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

  return (
    <MetricPanel
      data-dashboard-widget="server-status"
      eyebrow={t("dashboard.server-overview")}
      title={t("dashboard.server-hero.title", { count: summary.enabled })}
      description={t("dashboard.server-hero.description", { total: summary.total, sshKey: summary.sshKey, gateway: summary.directGateway })}
      metrics={[
        { label: t("dashboard.enabled-nodes"), value: String(summary.enabled), tone: summary.enabled > 0 ? "success" : undefined },
        { label: t("dashboard.disabled-nodes"), value: String(summary.disabled), tone: summary.disabled > 0 ? "warning" : undefined },
        { label: t("dashboard.ssh-key-bound"), value: `${summary.sshKey}/${summary.total}` },
        { label: t("dashboard.direct-gateway"), value: String(summary.directGateway) },
      ]}
    />
  );
}

function downloadMetric(counts: DashboardQueueSummary["downloads"], t: TFn): Metric {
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

  return {
    label: t("dashboard.download-tasks"),
    value: downloadValue,
    tone: active ? "accent" : undefined,
    detail: counts ? [downloadDetail, t("dashboard.downloadHistoryWindow")].filter(Boolean).join(" · ") : undefined,
    href: "/downloads",
  };
}

export function DashboardStatsSection({ storage, queue, visible = allSections }: {
  storage: DashboardStorageSummary;
  queue: DashboardQueueSummary;
  visible?: DashboardSectionVisibility;
}) {
  const { t } = useI18n();
  const coreMetrics: Metric[] = [];
  if (visible.servers) {
    coreMetrics.push({
      label: t("dashboard.vps-nodes"),
      value: String(storage.serverTotal),
      detail: t("dashboard.enabled-count", { count: storage.serverEnabled }),
      href: "/servers",
    });
  }
  if (visible.storage) {
    coreMetrics.push(
      { label: t("dashboard.storage-nodes"), value: String(storage.totalNodes), href: "/files" },
      { label: t("dashboard.file-entries"), value: String(storage.totalEntries), href: "/files" },
    );
  }
  const queueMetrics: Metric[] = [];
  if (visible.commands) {
    queueMetrics.push({
      label: t("dashboard.pending-approvals"),
      value: String(queue.pendingApprovals),
      tone: queue.pendingApprovals > 0 ? "warning" : undefined,
      href: "/requests",
    });
  }
  if (visible.storage) queueMetrics.push(downloadMetric(queue.downloads, t));
  queueMetrics.push({
    label: t("dashboard.unread-notifications"),
    value: String(queue.unreadNotifications),
    tone: queue.unreadNotifications > 0 ? "warning" : undefined,
    href: "/notifications",
  });
  if (visible.commands) queueMetrics.push({ label: t("dashboard.active-schedules"), value: String(queue.activeScheduledTasks), href: "/scheduled-tasks" });

  return (
    <section className={coreMetrics.length ? "mb-6 grid gap-4 xl:grid-cols-2" : "mb-6 grid gap-4"}>
      <DashboardMetrics title={t("dashboard.core-resources")} metrics={coreMetrics} />
      <DashboardMetrics title={t("dashboard.ops-queue")} metrics={queueMetrics} />
    </section>
  );
}

export function DashboardQuickLinks({ pendingApprovals, downloads, unreadNotifications, activeScheduledTasks, visible = allSections }: DashboardQuickLinksProps) {
  const { t } = useI18n();
  const items: QuickLinkProps[] = [];
  if (visible.servers) items.push({ href: "/servers", title: t("dashboard.quick.servers"), desc: t("dashboard.quick.servers-desc"), icon: <IconServer /> });
  if (visible.storage) {
    items.push(
      { href: "/files", title: t("dashboard.quick.files"), desc: t("dashboard.quick.files-desc"), icon: <IconFolder /> },
      {
        href: "/downloads", title: t("dashboard.quick.downloads"), desc: t("dashboard.quick.downloads-desc"), icon: <IconDownload />,
        badge: downloads && downloads.running > 0 ? t("dashboard.count.running", { count: downloads.running }) : undefined,
        badgeTone: "accent",
      },
    );
  }
  if (visible.commands) {
    items.push(
      {
        href: "/requests", title: t("dashboard.quick.approvals"), desc: t("dashboard.quick.approvals-desc"), icon: <IconBadgeCheck />,
        badge: pendingApprovals > 0 ? t("dashboard.count.pending", { count: pendingApprovals }) : undefined,
      },
      {
        href: "/scheduled-tasks", title: t("dashboard.quick.scheduled"), desc: t("dashboard.quick.scheduled-desc"), icon: <IconCalendarClock />,
        badge: activeScheduledTasks > 0 ? t("dashboard.count.active", { count: activeScheduledTasks }) : undefined,
        badgeTone: "accent",
      },
    );
  }
  items.push({
    href: "/notifications", title: t("dashboard.quick.notifications"), desc: t("dashboard.quick.notifications-desc"), icon: <IconBell />,
    badge: unreadNotifications > 0 ? t("dashboard.count.unread", { count: unreadNotifications }) : undefined,
  });
  const gridCols = items.length === 1 ? "" : items.length === 2 ? " sm:grid-cols-2" : " sm:grid-cols-2 lg:grid-cols-3";

  return (
    <section data-dashboard-widget="quick-links" className={`mt-6 grid gap-3${gridCols}`}>
      {items.map((item) => <QuickLink key={item.href} {...item} />)}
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
  targetCount: number | null;
};

/** Audit actions are machine keys (`auth.login_password_ok`); show the audit page's label when one exists. */
const auditActionLabel = (t: TFn, action: string) => labelOr(t, `audit.action.${action}`, action);

/** Null means the account cannot read this panel. An empty array is a permitted panel with no activity. */
export function DashboardRecentActivity({ recentRequests, recentAuditLogs }: {
  recentRequests: DashboardCommandRequest[] | null;
  recentAuditLogs: DashboardAuditLog[] | null;
}) {
  const { t } = useI18n();
  if (!recentRequests && !recentAuditLogs) return null;
  const assistant = t("dashboard.actor-assistant");
  const user = t("dashboard.actor-user");
  const bothPanels = recentRequests && recentAuditLogs;

  return (
    <section data-dashboard-widget="audit-log" className={bothPanels ? "mt-6 grid gap-4 lg:grid-cols-2" : "mt-6 grid gap-4"}>
      {recentRequests ? (
        <ListPanel
          title={t("dashboard.recent-approvals")}
          count={recentRequests.length}
          empty={recentRequests.length === 0 ? <EmptyState text={t("dashboard.no-command-requests")} /> : undefined}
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
                  <StatusBadge tone={commandStatusTone(request.status)}>{getDomainStatusLabel(t, request.status)}</StatusBadge>
                  {request.targetCount != null && <StatusBadge>{t("dashboard.targets", { count: request.targetCount })}</StatusBadge>}
                </div>
              </div>
              <p className="mt-2 truncate rounded-md bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-secondary)]">{request.command ?? t("dashboard.command-hidden")}</p>
            </article>
          ))}
        </ListPanel>
      ) : null}
      {recentAuditLogs ? (
        <ListPanel
          title={t("dashboard.recent-audit")}
          count={recentAuditLogs.length}
          actions={<Link href="/audit" className="inline-flex items-center gap-0.5 text-[13px] font-medium text-[var(--accent)] transition hover:text-[var(--accent-hover)]">{t("dashboard.view-all")}<IconChevronRight size={14} /></Link>}
          empty={recentAuditLogs.length === 0 ? <EmptyState text={t("dashboard.no-audit-logs")} /> : undefined}
        >
          {recentAuditLogs.map((log) => (
            <ListRow key={log.id}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                <StatusBadge tone={log.severity === "WARNING" ? "warning" : log.severity === "CRITICAL" ? "danger" : "neutral"}>{auditActionLabel(t, log.action)}</StatusBadge>
                <span className="min-w-[6rem] flex-1 truncate text-[var(--text-muted)]">{log.actor?.displayName ?? log.actor?.username ?? t(AUDIT_ACTOR_LABEL_KEYS[log.actorType] ?? "dashboard.actor-user")}</span>
                <time className="ml-auto shrink-0 whitespace-nowrap text-[var(--text-muted)]" dateTime={log.createdAt} suppressHydrationWarning>{log.formattedCreatedAt}</time>
              </div>
            </ListRow>
          ))}
        </ListPanel>
      ) : null}
    </section>
  );
}

type QuickLinkProps = { href: string; title: string; desc: string; icon: React.ReactNode; badge?: string; badgeTone?: "accent" | "warning" };

function QuickLink({ href, title, desc, icon, badge, badgeTone = "warning" }: QuickLinkProps) {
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
          {badge ? <StatusBadge tone={badgeTone}>{badge}</StatusBadge> : null}
        </span>
        <span className="mt-0.5 block text-[13px] leading-5 text-[var(--text-muted)]">{desc}</span>
      </span>
      <IconChevronRight size={16} className="mt-0.5 shrink-0 text-[var(--text-disabled)] transition group-hover:translate-x-0.5 group-hover:text-[var(--text-muted)]" />
    </Link>
  );
}
