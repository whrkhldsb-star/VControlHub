"use client";

import { ActionButton } from "@/components/action-button";
import { RowActionsMenu } from "@/components/row-actions-menu";
import { MenuItem } from "@/components/ui/menu";
import { Card } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui-primitives";
import { alertValueText } from "@/lib/alert/metric-unit";
import { formatDateTime } from "@/lib/datetime/format";
import { entryControlId } from "@/lib/hooks/use-list-editor";
import { useI18n } from "@/lib/i18n/use-locale";

import {
  channelLabel,
  metricLabel,
  operatorLabel,
  ruleCoverage,
  type AlertRule,
  type ServerOption,
} from "./alert-rule-types";

type Props = {
  rule: AlertRule;
  /** Names the servers the rule leaves out. */
  servers: readonly ServerOption[];
  canManage: boolean;
  busyAction: string | null;
  toggleRule: (id: string, enabled: boolean) => Promise<void>;
  testRule: (rule: AlertRule) => Promise<void>;
  setRulePendingDelete: (rule: AlertRule | null) => void;
  /** Opens the rule in the form; without it there was only delete-and-recreate. */
  onEdit?: (rule: AlertRule) => void;
  /** Another create/edit form is currently open; prevent silent draft loss. */
  editDisabled?: boolean;
};

export function AlertRuleCard({
  rule,
  servers,
  canManage,
  busyAction,
  toggleRule,
  testRule,
  setRulePendingDelete,
  onEdit,
  editDisabled = false,
}: Props) {
  const { t, locale } = useI18n();
  const silenceWindows = rule.silenceWindows ?? [];
  const playbookCount = rule.playbookIds?.length ?? 0;
  // "One or more" is what a stopped service means anyway.
  const compared = rule.metric !== "server_offline" && !(rule.metric === "service_down" && rule.operator === "gte" && rule.threshold === 1);

  return (
    <Card as="article" className={rule.enabled ? undefined : "bg-[var(--surface-subtle)]"}>
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="ui-title-section">{rule.name}</h2>
            <StatusBadge tone={rule.enabled ? "success" : "neutral"}>
              {t(rule.enabled ? "alertRulesPage.state.enabled" : "alertRulesPage.state.paused")}
            </StatusBadge>
          </div>

          {/* The parts of the condition are words of their own, set apart by the gap: no part carries a space. */}
          <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[13px] leading-6 text-[var(--text-secondary)]">
            <span>{t("alertRulesPage.condition.when")}</span>
            <span className="font-medium text-[var(--text-primary)]">{metricLabel(t, rule.metric)}</span>
            {compared ? (
              <>
                <span>{operatorLabel(t, rule.operator)}</span>
                <code className="rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[12.5px] font-medium text-[var(--text-primary)]">
                  {alertValueText(rule.metric, rule.threshold, t)}
                </code>
              </>
            ) : null}
            {rule.durationSeconds > 0
              ? <span>{t("alertRulesPage.condition.duration", { seconds: rule.durationSeconds })}</span>
              : null}
            <span className="min-w-0 break-words text-[var(--text-muted)]">{ruleCoverage(t, rule, servers)}</span>
          </p>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {rule.notifyChannels.map((channel) => (
              <Badge key={channel}>{channelLabel(t, channel)}</Badge>
            ))}
            {/* The channel's own tag says that a webhook is in use; only one without an address needs a word. */}
            {rule.notifyChannels.includes("webhook") && !rule.webhookConfigured ? <Badge tone="warning">{t("alertRulesPage.badge.webhookMissing")}</Badge> : null}
            {rule.cooldownMinutes > 0 ? (
              <Badge>{t("alertRulesPage.badge.cooldown", { minutes: rule.cooldownMinutes })}</Badge>
            ) : null}
            <Badge>{t("alertRulesPage.badge.escalation", { minutes: rule.escalationMinutes })}</Badge>
            {silenceWindows.length > 0 ? (
              <Badge tone="accent">
                {t("alertRulesPage.badge.silence", { windows: silenceWindows.join(t("common.listSeparator")) })}
              </Badge>
            ) : null}
            {playbookCount > 0 ? (
              <Badge tone="accent">{t("alertRulesPage.badge.playbooks", { count: playbookCount })}</Badge>
            ) : null}
          </div>

          {rule.lastTriggeredAt ? (
            <p className="mt-2 text-xs text-[var(--text-muted)]">
              {t("alertRulesPage.lastTriggered", { date: formatDateTime(rule.lastTriggeredAt, locale) })}
            </p>
          ) : null}
        </div>

        {canManage ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {onEdit && (
              <ActionButton id={entryControlId(rule.id)} size="sm" variant="secondary" disabled={editDisabled} onClick={() => onEdit(rule)}>
                {t("alertRulesPage.action.edit")}
              </ActionButton>
            )}
            <RowActionsMenu name={rule.name}>
            <MenuItem onSelect={() => void testRule(rule)} disabled={busyAction === `test:${rule.id}`}>
              {busyAction === `test:${rule.id}` ? t("alertRulesPage.action.sending") : t("alertRulesPage.action.testSend")}
            </MenuItem>
            <MenuItem onSelect={() => void toggleRule(rule.id, !rule.enabled)} disabled={busyAction === `toggle:${rule.id}`}>
              {busyAction === `toggle:${rule.id}`
                ? t("alertRulesPage.action.processing")
                : rule.enabled
                  ? t("alertRulesPage.action.pause")
                  : t("alertRulesPage.action.enable")}
            </MenuItem>
            <MenuItem danger onSelect={() => setRulePendingDelete(rule)} disabled={busyAction === `delete:${rule.id}`}>
              {busyAction === `delete:${rule.id}` ? t("alertRulesPage.action.deleting") : t("alertRulesPage.action.delete")}
            </MenuItem></RowActionsMenu>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
