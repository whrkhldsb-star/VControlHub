"use client";

import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";
import { Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";

import { channelLabel, deliveryStatusLabel, type TestDelivery } from "./alert-rule-types";
import { testSummary, type TestSummary } from "./use-alert-rule-actions";

/** The page's commands, in its header: check the rules now, and create one. */
export function AlertRulesHeaderActions({
	canManage,
	showCreate,
	setShowCreate,
	busyAction,
	triggerNow,
}: {
	canManage: boolean;
	showCreate: boolean;
	setShowCreate: (show: boolean) => void;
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
			{!showCreate && (
				<ActionButton icon={<Plus size={16} aria-hidden />} onClick={() => setShowCreate(true)}>
					{t("alertRulesPage.create")}
				</ActionButton>
			)}
		</>
	);
}

/** The panel's tone for what a test send amounted to (S4-2): it was blue whatever happened. */
const TEST_SUMMARY_TONE = { sent: "success", partial: "warning", failed: "danger", skipped: "warning" } as const;

export function TestResultPanel({
	testResult,
}: {
	testResult: { ruleName: string; deliveries: TestDelivery[]; summary?: TestSummary } | null;
}) {
	const { t } = useI18n();
	if (!testResult) return null;
	const summary = testResult.summary ?? testSummary(testResult.deliveries);
	return (
		<Notice tone={TEST_SUMMARY_TONE[summary]} title={t("alertRulesPage.testResult", { ruleName: testResult.ruleName })} data-test-summary={summary}>
			<ul className="mt-1 space-y-1">
				{testResult.deliveries.map((delivery, index) => (
					<li key={`${delivery.channel}-${index}`} className="flex flex-wrap gap-2 text-xs">
						<span className="font-medium text-[var(--text-primary)]">{channelLabel(t, delivery.channel)}</span>
						<span>{deliveryStatusLabel(t, delivery.status)}</span>
						<span className="text-[var(--text-muted)]">{delivery.message}</span>
					</li>
				))}
			</ul>
			{summary === "skipped" || summary === "failed" ? (
				<p className="mt-2 text-xs font-medium">{t("alertRulesPage.testResult.nothingDelivered")}</p>
			) : null}
		</Notice>
	);
}
