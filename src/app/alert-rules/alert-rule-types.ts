import type { AlertRuleDto } from "@/lib/alert/rule-dto";
import { ruleWatches } from "@/lib/alert/rule-targets";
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
	/** How often it opened within the last 24 hours. */
	openingsInDay?: number;
	/** This opening and its recovery push nothing to mail, Telegram, WeChat or QQ: it came back too often. */
	pushesHeld?: boolean;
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

/** Left-out servers are named while they are this few. */
const NAMED_AT_MOST = 3;

/** Which servers a rule watches, in words: every one, every one without some, or how many it names. */
export function ruleCoverage(
	t: (key: string, vars?: Record<string, string | number>) => string,
	rule: Pick<AlertRule, "serverIds" | "excludedServerIds">,
	servers: readonly ServerOption[],
): string {
	if (rule.serverIds.length > 0) {
		return t("alertRulesPage.condition.nodeCount", { count: rule.serverIds.filter((id) => ruleWatches(rule, id)).length });
	}
	const names = servers.filter((server) => rule.excludedServerIds.includes(server.id)).map((server) => server.name);
	// A reader who may not list servers gets the number; otherwise one that is gone since is not worth a word.
	const count = servers.length > 0 ? names.length : rule.excludedServerIds.length;
	if (count === 0) return t("alertRulesPage.condition.allNodes");
	return names.length > 0 && count <= NAMED_AT_MOST
		? t("alertRulesPage.condition.allNodesBut", { names: names.join(t("common.listSeparator")) })
		: t("alertRulesPage.condition.allNodesButCount", { count });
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
