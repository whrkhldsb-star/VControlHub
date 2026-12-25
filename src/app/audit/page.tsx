
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { getAuditStats, HIGH_RISK_AUDIT_ACTIONS } from "@/lib/audit/service";
import { AUDIT_ELEVATED_SEVERITY } from "@/lib/audit/filters";
import { getServerLocale, t, type Locale } from "@/lib/i18n/translations";
import { AuditLogClient } from "./audit-client";
import { Card, PageShell, PageHeader, StatCard, StatGrid } from "@/components/page-shell";
import { Badge, Notice } from "@/components/ui-primitives";
import { createLogger } from "@/lib/logging";
import { ButtonLink } from "@/components/action-button";

const HIGH_RISK_ACTIONS = HIGH_RISK_AUDIT_ACTIONS;

export const dynamic = "force-dynamic";

const logger = createLogger("audit:page");


function formatAuditAction(action: string, locale: Locale): string {
  const key = `audit.action.${action}`;
  const translated = t(key, locale);
  return translated !== key ? translated : action;
}

function getAuditPageCopy(locale: Locale) {
  return {
    title: t("audit.page.title", locale),
    description: t("audit.page.description", locale),
    statsTotal: t("audit.page.stats.total", locale),
    statsRecent24h: t("audit.page.stats.recent24h", locale),
    statsHighRisk: t("audit.page.stats.highRisk", locale),
    highRiskTitle: t("audit.page.highRisk.title", locale),
    highRiskFilterPrefix: t("audit.page.highRisk.filterPrefix", locale),
    topActionsTitle: t("audit.page.topActions.title", locale),
    topActionsEmpty: t("audit.page.topActions.empty", locale),
  };
}

export default async function AuditPage() {
  const locale = await getServerLocale();
  const copy = getAuditPageCopy(locale);

  const session = await requirePagePermission("audit:read", { redirectTo: "/audit" });

  let stats: Awaited<ReturnType<typeof getAuditStats>> | null = null;
  // Tracked separately from `stats === null`: a failed aggregate query used to make
  // the whole overview silently disappear, which reads as "nothing to report".
  let statsFailed = false;
  try {
    stats = await getAuditStats(session);
  } catch (error) {
    statsFailed = true;
    logger.warn("Failed to load audit stats", error);
  }
  const highRiskCount = stats
    ? HIGH_RISK_ACTIONS.reduce((sum, action) => sum + (stats.highRiskByAction[action] ?? 0), 0)
    : 0;
  const topActions = stats ? Object.entries(stats.byAction).slice(0, 5) : [];
  const warningRatio = stats && stats.total > 0 ? Math.round(((stats.bySeverity["WARNING"] ?? 0) / stats.total) * 100) : 0;
  const criticalRatio = stats && stats.total > 0 ? Math.round(((stats.bySeverity["CRITICAL"] ?? 0) / stats.total) * 100) : 0;

  return (
    <PageShell>
      <PageHeader eyebrow={t("auditPage.eyebrow", locale)} title={copy.title}
        description={isGlobalTeamManager(session) ? copy.description
          : t(sessionHasPermission(session, "server:read") ? "audit.page.serverScope" : "audit.page.serverScopeNone", locale)} />
      <a href="#audit-results" className="mb-3 inline-block text-sm underline xl:hidden">{t("ux.jumpResults", locale)}</a>

            {statsFailed && (
            <Notice tone="warning" className="mb-6">{t("audit.page.statsUnavailable", locale)}</Notice>
          )}
          {stats && (
            <section className="mb-6 flex flex-col gap-4">
              <StatGrid cols={5} className="mb-0">
                <StatCard label={copy.statsTotal} value={String(stats.total)} />
                <StatCard label={copy.statsRecent24h} value={String(stats.recentCount)} accent />
                <StatCard label={t("auditPage.statsWarning", locale)} value={String(stats.bySeverity["WARNING"] ?? 0)} accentColor="warning" />
                <StatCard label={t("auditPage.statsCritical", locale)} value={String(stats.bySeverity["CRITICAL"] ?? 0)} accentColor="danger" />
                <StatCard label={copy.statsHighRisk} value={String(highRiskCount)} accentColor="danger" />
              </StatGrid>
              <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
                <Card
                  title={copy.highRiskTitle}
                  description={t("audit.page.highRisk.description", locale, { warningRatio, criticalRatio })}
                >
                  <div className="flex flex-wrap gap-2">
                    {HIGH_RISK_ACTIONS.slice(0, 4).map((action) => (
                      <ButtonLink
                        key={`quick-${action}`}
                        variant="secondary"
                        size="sm"
                        // A submitted command counts when it was of high or critical risk: the link opens those.
                        href={`/audit?action=${encodeURIComponent(action)}${action === "command.submit" ? `&severity=${AUDIT_ELEVATED_SEVERITY}` : ""}`}
                      >
                        {copy.highRiskFilterPrefix} {formatAuditAction(action, locale)}
                      </ButtonLink>
                    ))}
                  </div>
                </Card>
                <Card title={copy.topActionsTitle}>
                  {topActions.length === 0 ? (
                    <p className="text-sm text-[var(--text-muted)]">{copy.topActionsEmpty}</p>
                  ) : (
                    <ul className="space-y-2">
                      {topActions.map(([action, count]) => (
                        <li key={action} className="flex items-center justify-between gap-3 text-sm">
                          <span className="truncate text-[var(--text-secondary)]">{formatAuditAction(action, locale)}</span>
                          <Badge className="tabular-nums">{count}</Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>
            </section>
          )}
          <AuditLogClient
            key={session.currentTeamId}
            customerScope={session.currentTeamId ? (isGlobalTeamManager(session) ? "selected" : "own") : undefined}
          />
    </PageShell>
  );
}
