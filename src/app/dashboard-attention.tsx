"use client";

import { ButtonLink } from "@/components/action-button";
import { AlertTriangle, Check, Clock, Info } from "@/components/icons";
import { attentionTone, countAttention, NAMED_SERVERS, type AttentionCheck, type AttentionKind } from "@/lib/dashboard/attention";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";

const COPY: Record<AttentionKind, { found: string; foundAtLeast?: string; clear: string; action: string }> = {
  offline: {
    found: "dashboard.attention.offline.found",
    clear: "dashboard.attention.offline.clear",
    action: "dashboard.attention.offline.action",
  },
  unmanageable: {
    found: "dashboard.attention.unmanageable.found",
    clear: "dashboard.attention.unmanageable.clear",
    action: "dashboard.attention.unmanageable.action",
  },
  unchecked: {
    found: "dashboard.attention.unchecked.found",
    // Never shown: the row is only there while it found something.
    clear: "dashboard.attention.unchecked.found",
    action: "dashboard.attention.unchecked.action",
  },
  alerts: {
    found: "dashboard.attention.alerts.found",
    clear: "dashboard.attention.alerts.clear",
    action: "dashboard.attention.alerts.action",
  },
  failedTasks: {
    found: "dashboard.attention.failedTasks.found",
    foundAtLeast: "dashboard.attention.failedTasks.foundAtLeast",
    clear: "dashboard.attention.failedTasks.clear",
    action: "dashboard.attention.failedTasks.action",
  },
  approvals: {
    found: "dashboard.attention.approvals.found",
    clear: "dashboard.attention.approvals.clear",
    action: "dashboard.attention.approvals.action",
  },
};

const TONE_TEXT = { danger: "text-[var(--danger)]", warning: "text-[var(--warning)]" } as const;
const IDLE_TITLE = {
  unconfigured: "dashboard.attention.notSetUp",
  disabled: "dashboard.attention.noEnabledServers",
  empty: "dashboard.attention.noVisibleServers",
  waiting: "dashboard.attention.waitingForResults",
};

/**
 * The first thing on the dashboard: whether anything is waiting for this account, and the way to it.
 *
 * The same rows every time — one per check the account can see — so a glance finds them where they were;
 * a row that found something says how many, names the newest and links to the page that deals with it.
 * The headline is the one large piece of type in the page's content, and this is the one card that carries its
 * state (a bar on its leading edge and the headline's icon); every other card stays neutral.
 *
 * With no server and no alert rule there is nothing to be clear about: the block says it is not set up yet in a
 * neutral tone instead of a green "All clear", and the setup checklist above it says what to do.
 */
export function DashboardAttention({ checks, checkedAt, serverState }: {
  checks: AttentionCheck[]; checkedAt: string; serverState?: keyof typeof IDLE_TITLE;
}) {
  const { t } = useI18n();
  if (checks.length === 0 && !serverState) return null;
  const found = countAttention(checks);
  const tone = attentionTone(checks);
  const tasksOnly = checks.length === 1 && checks[0]?.kind === "failedTasks";
  const idle = found === 0 && (serverState !== undefined || tasksOnly);
  const title = found > 0 ? t("dashboard.attention.found", { count: found })
    : serverState ? t(IDLE_TITLE[serverState])
    : tasksOnly ? t("dashboard.attention.tasksClear") : t("dashboard.attention.clear");

  return (
    <section
      aria-labelledby="dashboard-attention-title"
      data-card
      data-attention={tone ?? (idle ? "idle" : "clear")}
      className="relative mb-6 overflow-hidden !p-0"
    >
      {tone ? <span aria-hidden className={cn("absolute inset-y-0 left-0 w-[3px]", tone === "danger" ? "bg-[var(--danger)]" : "bg-[var(--warning)]")} /> : null}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 pb-4 pt-5">
        {/* The answer the page opens with, so it takes the page title's size. */}
        <h2 id="dashboard-attention-title" className="ui-title-page flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border",
              tone === "danger"
                ? "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger)]"
                : tone === "warning"
                  ? "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning)]"
                  : idle
                    ? "border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                    : "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success)]",
            )}
          >
            {tone === "danger" ? <AlertTriangle size={16} /> : tone === "warning" ? <Clock size={16} /> : idle ? <Info size={16} /> : <Check size={16} strokeWidth={2.5} />}
          </span>
          {title}
        </h2>
        <p className="text-xs tabular-nums text-[var(--text-muted)]">{t("dashboard.attention.checkedAt", { time: checkedAt })}</p>
        {idle && serverState === "unconfigured" ? <p className="basis-full text-[13px] leading-5 text-[var(--text-secondary)]">{t("dashboard.attention.notSetUpHint")}</p> : null}
      </div>
      {checks.length > 0 && <ul className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
        {checks.map((check) => (
          // Icon, sentence and, when something was found, the way to it. On a phone the button goes under the
          // sentence: beside it, a long English row squeezed the count onto a line of its own.
          <li
            key={check.kind}
            data-attention-check={check.kind}
            className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-5 py-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]"
          >
            {check.count > 0 ? (
              <>
                <span aria-hidden className={TONE_TEXT[check.tone]}>
                  {check.tone === "danger" ? <AlertTriangle size={16} /> : <Clock size={16} />}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[var(--text-primary)]">{t((check.atLeast && COPY[check.kind].foundAtLeast) || COPY[check.kind].found, { count: check.count })}</p>
                  {check.names?.length ? (
                    <p className="mt-0.5 line-clamp-2 break-words text-xs text-[var(--text-muted)]">{serverNames(check, t)}</p>
                  ) : null}
                  {check.latest ? (
                    <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]" title={localizeRequestTitle(check.latest, t)}>
                      {t("dashboard.attention.latest", { title: localizeRequestTitle(check.latest, t) })}
                    </p>
                  ) : null}
                </div>
                <ButtonLink
                  href={check.href}
                  size="sm"
                  variant="secondary"
                  className="col-start-2 justify-self-start sm:col-start-auto sm:justify-self-end"
                >
                  {t(COPY[check.kind].action)}
                </ButtonLink>
              </>
            ) : (
              <>
                <span aria-hidden className={idle ? "text-[var(--text-muted)]" : "text-[var(--success)]"}>
                  <Check size={16} strokeWidth={2.5} />
                </span>
                <p className="min-w-0 text-sm text-[var(--text-secondary)]">
                  {check.withoutResult ? t("dashboard.attention.offline.clearWithoutResult", { count: check.withoutResult }) : t(COPY[check.kind].clear)}
                </p>
              </>
            )}
          </li>
        ))}
      </ul>}
    </section>
  );
}

/** "r3-down, r4-db and 2 more", or for a single server when it last answered or could be managed. */
function serverNames(check: AttentionCheck, t: (key: string, vars?: Record<string, string | number>) => string) {
  const names = (check.names ?? []).join(t("common.listSeparator"));
  if (check.count === 1 && check.since) return t(`dashboard.attention.${check.kind}.since`, { name: names, time: check.since });
  return check.count > NAMED_SERVERS ? t("dashboard.attention.server.more", { names, count: check.count - NAMED_SERVERS }) : names;
}
