/**
 * The rule that tells when a watched service stops (`service_down`: how many marked services of a server are down,
 * from ≥ 1, no duration: two checks in a row are the duration). A rule like any other once it exists.
 *
 * Marking a service with no enabled rule of that metric covering its server creates one for the server's customer (the
 * platform for a server of none), once per customer: a rule its owner deleted is not created again. It notifies where
 * the customer's enabled offline rule does (else the platform's), in-app alone when there is none; the platform's own
 * mailbox, bots and webhook only when a platform administrator marks (`mayUsePlatformChannels`). An account that may not write
 * rules creates it switched off, for an administrator to switch on.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { isPlatformChannel } from "@/lib/notification/channel-names";
import { recordChannelGrant } from "./channel-grants";
import { defaultAlertEscalationMinutes } from "./rule-defaults";
import { ruleWatches } from "./rule-targets";

export const SERVICE_DOWN_METRIC = "service_down";

/** Short: the alert is one per server, and a cooldown after one service holds back the next. */
export const SERVICE_DOWN_COOLDOWN_MINUTES = 5;

export type ServiceDownRule = { id: string; name: string; state: "on" | "off" | "excluded" };

type Db = Prisma.TransactionClient | typeof prisma;

const RULE_SELECT = { id: true, name: true, enabled: true, teamId: true, serverIds: true, excludedServerIds: true } as const;

/** The starter rules' id for a customer and a metric: the button and a mark make the same rule. */
export function starterRuleId(teamId: string | null, metric: string): string {
  return "starter-" + createHash("sha256").update(JSON.stringify([teamId, metric])).digest("hex");
}

/** What decides for this server: an enabled rule that watches it, else the customer's (or platform's) that is off or leaves it out. */
export async function serviceDownRuleFor(server: { id: string; teamId: string | null }, db: Db = prisma): Promise<ServiceDownRule | null> {
  const rules = await db.alertRule.findMany({
    where: { metric: SERVICE_DOWN_METRIC, OR: [{ teamId: null }, ...(server.teamId ? [{ teamId: server.teamId }] : [])] },
    select: RULE_SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const on = rules.find((rule) => rule.enabled && ruleWatches(rule, server.id));
  if (on) return { id: on.id, name: on.name, state: "on" };
  const other = rules.find((rule) => rule.teamId === server.teamId) ?? rules[0];
  return other ? { id: other.id, name: other.name, state: other.enabled ? "excluded" : "off" } : null;
}

const createdMarker = (teamId: string | null) => `alerts.serviceDownRuleCreated:${teamId ?? "platform"}`;

async function offlineRuleRouting(teamId: string | null) {
  const where = { metric: "server_offline", enabled: true };
  const own = await prisma.alertRule.findFirst({ where: { ...where, teamId }, orderBy: { createdAt: "asc" } });
  return own ?? (teamId ? prisma.alertRule.findFirst({ where: { ...where, teamId: null }, orderBy: { createdAt: "asc" } }) : null);
}

/** The rule for a server a person has just marked a service on, and whether this mark created it. */
export async function ensureServiceDownRule(session: TeamSession, server: { id: string; teamId: string | null }): Promise<{ rule: ServiceDownRule | null; created: "on" | "off" | null }> {
  const existing = await serviceDownRuleFor(server);
  if (existing) return { rule: existing, created: null };
  const teamId = server.teamId;
  const offline = await offlineRuleRouting(teamId);
  const platformChannels = !teamId || isGlobalTeamManager(session);
  // A customer's rule may be renamed and kept by its people: the platform's own webhook is not handed to them.
  const ownWebhook = platformChannels || offline?.teamId === teamId;
  const webhookUrl = ownWebhook && offline?.notifyChannels.includes("webhook") ? offline.webhookUrl : null;
  const routed = (offline?.notifyChannels ?? []).filter((channel) => (platformChannels || !isPlatformChannel(channel)) && (channel !== "webhook" || webhookUrl));
  // Whoever marked the service reads it on the site in any case.
  const notifyChannels = [...new Set(["in_app", ...routed])];
  const enabled = sessionHasPermission(session, "notification:manage");
  const escalationMinutes = await defaultAlertEscalationMinutes();
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "alert-rule-quota", JSON.stringify(teamId));
    const covering = await serviceDownRuleFor(server, tx);
    if (covering) return { rule: covering, created: null };
    if (await tx.setting.findUnique({ where: { key: createdMarker(teamId) }, select: { key: true } })) return { rule: null, created: null };
    // The starter id is taken by a rule since changed to watch something else: this one gets its own.
    const id = starterRuleId(teamId, SERVICE_DOWN_METRIC);
    const taken = await tx.alertRule.findUnique({ where: { id }, select: { id: true } });
    const rule = await tx.alertRule.create({
      data: {
        ...(taken ? {} : { id }), name: t("backend.alert.starter.serviceDown"), metric: SERVICE_DOWN_METRIC,
        operator: "gte", threshold: 1, durationSeconds: 0, notifyChannels, webhookUrl: webhookUrl ?? null,
        cooldownMinutes: SERVICE_DOWN_COOLDOWN_MINUTES, escalationMinutes, enabled, teamId,
      },
    });
    if (teamId && notifyChannels.some(isPlatformChannel)) await recordChannelGrant(tx, rule, session.userId);
    await tx.setting.create({ data: { key: createdMarker(teamId), value: rule.id } });
    return { rule: { id: rule.id, name: rule.name, state: enabled ? "on" as const : "off" as const }, created: enabled ? "on" as const : "off" as const };
  });
}
