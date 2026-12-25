"use client";

import { ActionButton } from "@/components/action-button";
import { PageGuide } from "@/components/page-guide";
import { Plus } from "@/components/icons";
import { Notice } from "@/components/ui-primitives";
import { NEW_ENTRY_BUTTON } from "@/lib/hooks/use-list-editor";
import { useI18n } from "@/lib/i18n/use-locale";

import { channelLabel, deliveryStatusLabel, type TestResult } from "./alert-rule-types";

/** How a rule turns into an alert, with links to the pages this reader may open. */
export function AlertRulesGuide({ canManageSettings, canReadPlaybooks, canReadHealth }: {
  canManageSettings: boolean;
  canReadPlaybooks: boolean;
  canReadHealth: boolean;
}) {
  const { t } = useI18n();
  return (
    <PageGuide
      title={t("alertRulesPage.guide.title")}
      summary={t("alertRulesPage.guide.summary")}
      steps={[t("alertRulesPage.guide.step1"), t("alertRulesPage.guide.step2"), t("alertRulesPage.guide.step3")]}
      links={[
        ...(canManageSettings ? [{ label: t("alertRulesPage.openNotificationSettings"), href: "/settings#notifications" }] : []),
        ...(canReadPlaybooks ? [{ label: t("alertRulesPage.openPlaybooks"), href: "/playbooks" }] : []),
        ...(canReadHealth ? [{ label: t("alertRulesPage.openVpsStatus"), href: "/vps-status" }] : []),
      ]}
    />
  );
}

/** The page's commands, in its header: check the rules now, and create one. */
export function AlertRulesHeaderActions({
  canManage,
  formOpen,
  openNew,
  busyAction,
  triggerNow,
}: {
  canManage: boolean;
  formOpen: boolean;
  openNew: () => void;
  busyAction: string | null;
  triggerNow: () => Promise<void>;
}) {
  const { t } = useI18n();
  if (!canManage) return null;
  return (
    <>
      <ActionButton variant="secondary" onClick={triggerNow} loading={busyAction === "trigger"}>
        {busyAction === "trigger" ? t("alertRulesPage.triggering") : t("alertRulesPage.triggerNow")}
      </ActionButton>
      {!formOpen && (
        <ActionButton id={NEW_ENTRY_BUTTON} icon={<Plus size={16} aria-hidden />} onClick={openNew}>
          {t("alertRulesPage.create")}
        </ActionButton>
      )}
    </>
  );
}

/** The panel's tone for what a test send amounted to: it was blue whatever happened. */
const TEST_SUMMARY_TONE = { sent: "success", partial: "warning", failed: "danger", skipped: "warning" } as const;

export function TestResultPanel({ testResult }: { testResult: TestResult | null }) {
  const { t } = useI18n();
  if (!testResult) return null;
  const { outcome } = testResult;
  return (
    <Notice tone={TEST_SUMMARY_TONE[outcome]} title={t("alertRulesPage.testResult", { ruleName: testResult.ruleName })} data-test-summary={outcome}>
      <ul className="mt-1 space-y-1">
        {testResult.deliveries.map((delivery, index) => (
          <li key={`${delivery.channel}-${index}`} className="flex flex-wrap gap-2 text-xs">
            <span className="font-medium text-[var(--text-primary)]">{channelLabel(t, delivery.channel)}</span>
            <span>{deliveryStatusLabel(t, delivery.status)}</span>
            <span className="text-[var(--text-muted)]">{delivery.message}</span>
          </li>
        ))}
      </ul>
      {outcome === "skipped" || outcome === "failed" ? (
        <p className="mt-2 text-xs font-medium">{t("alertRulesPage.testResult.nothingDelivered")}</p>
      ) : null}
    </Notice>
  );
}
