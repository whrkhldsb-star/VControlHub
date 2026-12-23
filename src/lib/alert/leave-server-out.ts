import type { AlertRule } from "@prisma/client";
import { teamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { resolveOrphanedAlertIncidents } from "./incidents";
import { ruleWatches, type RuleTargets } from "./rule-targets";
import { updateAlertRule, type CreateAlertRuleInput } from "./service";

/**
 * Takes one server out of a rule, as an incident's menu does, and closes what the rule still has open for it; every
 * other server stays watched. Asked twice, the second time changes nothing.
 */
export async function leaveServerOut(ruleId: string, serverId: string, session: TeamSession): Promise<{ rule: AlertRule; paused: boolean }> {
	const rule = await prisma.alertRule.findFirst({ where: { id: ruleId, ...teamWhere(session) } });
	if (!rule) throw new NotFoundError(t("backend.alert.ruleNotFound"));
	const change = ruleWatches(rule, serverId) ? withoutServer(rule, serverId) : null;
	const changed = change ? await updateAlertRule(ruleId, change, session) : rule;
	await resolveOrphanedAlertIncidents({ ruleTeamWhere: { id: ruleId }, session });
	return { rule: changed, paused: change?.enabled === false };
}

/** A rule for this server alone is paused: with no server named it would watch every one. */
function withoutServer(rule: RuleTargets, serverId: string): Pick<CreateAlertRuleInput, "serverIds" | "excludedServerIds" | "enabled"> {
	if (rule.serverIds.length === 0) return { excludedServerIds: [...rule.excludedServerIds, serverId] };
	const others = rule.serverIds.filter((id) => id !== serverId);
	return others.length ? { serverIds: others } : { enabled: false };
}
