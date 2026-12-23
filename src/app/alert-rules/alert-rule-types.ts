import type { AlertRuleDto } from "@/lib/alert/rule-dto";
import type { AlertRuleTestOutcome } from "@/lib/alert/service";

/** A rule as the page and the API hand it out (one shape for both: lib/alert/rule-dto.ts). */
export type AlertRule = AlertRuleDto;

export type AlertIncident = {
	id: string;
	ruleId: string;
	ruleName: string | null;
	ruleTeamName?: string | null;
	serverId?: string | null;
	serverName: string;
	metric: string;
	status: string;
	level: number;
	title: string;
	message: string;
	value: number;
	threshold: number;
	operator: string;
	acknowledgedAt: string | null;
	acknowledgedBy: { id: string; username: string; displayName: string | null } | null;
	escalatedAt: string | null;
	createdAt: string;
	resolvedAt?: string | null;
	closureCause?: "manual" | "sample";
	/** An open measurement incident whose server sends no values any more, with when the last ones came (null: none kept). */
	dataStopped?: { since: string | null } | null;
	/** False for a platform rule's incident seen by a customer: only the rule's owner may acknowledge. */
	canAcknowledge?: boolean;
	/** The rule belongs to the platform, not to a customer. */
	ownedByPlatform?: boolean;
	/** Channels the fired notification has not reached yet. */
	pendingNotifyChannels?: string[];
	/** Next automatic retry; null once retries stopped. */
	nextNotifyAt?: string | null;
	lastNotifyError?: string | null;
};

export type TestDelivery = {
	channel: string;
	status: "sent" | "skipped" | "failed";
	message: string;
};

/** A test send as the page shows it: each channel's answer, and what they amounted to as the API decided. */
export type TestResult = { ruleName: string; deliveries: TestDelivery[]; outcome: AlertRuleTestOutcome };

export type ServerOption = { id: string; name: string };
export type PlaybookOption = { id: string; name: string; enabled: boolean };

export function metricLabel(t: (key: string, vars?: Record<string, string | number>) => string, metric: string): string {
	const key = `alertRulesPage.metric.${metric}`;
	const value = t(key);
	return value === key ? metric : value;
}

export function operatorLabel(t: (key: string, vars?: Record<string, string | number>) => string, op: string): string {
	const key = `alertRulesPage.operator.${op}`;
	const value = t(key);
	return value === key ? op : value;
}

export function channelLabel(t: (key: string, vars?: Record<string, string | number>) => string, ch: string): string {
	const key = `alertRulesPage.channel.${ch}`;
	const value = t(key);
	return value === key ? ch : value;
}

/** Capacity forecasts count days until the resource runs out; everything else is a level or a rate. */
export function isCapacityMetric(metric: string): boolean {
	return metric.startsWith("capacity_");
}

export function deliveryStatusLabel(
	t: (key: string, vars?: Record<string, string | number>) => string,
	status: TestDelivery["status"],
): string {
	return t(`alertRulesPage.delivery.${status}`);
}
