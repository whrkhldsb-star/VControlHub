import { createHash } from "node:crypto";
import type { AlertRule, Prisma, Setting } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isPlatformChannel } from "@/lib/notification/channel-names";

type DeliveryRule = Omit<AlertRule, "createdAt" | "updatedAt" | "matchState" | "lastTriggeredAt">;

function grantKey(id: string) {
  return `alerts.platformChannels.${id}`;
}

/** Runtime match/notification timestamps change on every evaluation. Only configuration is approved. */
export function configurationDigest(rule: DeliveryRule) {
  return createHash("sha256").update(JSON.stringify([
    rule.id, rule.teamId, rule.name, rule.metric, rule.operator, rule.threshold, rule.enabled,
    rule.durationSeconds, rule.cooldownMinutes, rule.escalationMinutes, rule.silenceWindows,
    rule.serverIds, rule.playbookIds, rule.onCallUserIds, rule.webhookUrl, rule.notifyChannels,
    // Only when there are any: a channel approved before rules could leave servers out stays approved.
    ...(rule.excludedServerIds.length ? [rule.excludedServerIds] : []),
  ])).digest("hex");
}

export async function recordChannelGrant(tx: Prisma.TransactionClient, rule: AlertRule, actorId: string) {
  if (!rule.teamId) return;
  const key = grantKey(rule.id);
  if (!rule.notifyChannels.some(isPlatformChannel)) {
    await tx.setting.deleteMany({ where: { key } });
    return;
  }
  const data = { value: configurationDigest(rule), updatedBy: actorId };
  await tx.setting.upsert({ where: { key }, create: { key, ...data }, update: data });
}

function needsChannelGrant(rule: DeliveryRule) {
  return Boolean(rule.teamId) && rule.notifyChannels.some(isPlatformChannel);
}

function channelsWithGrant(rule: DeliveryRule, version: string, grant: Pick<Setting, "value" | "updatedBy"> | null | undefined) {
  if (grant?.updatedBy && grant.value === version) return rule.notifyChannels;
  return rule.notifyChannels.filter((channel) => !isPlatformChannel(channel));
}

/** Only for the current evaluation page. Delivery rechecks the grant inside its own transaction. */
export async function verifiedRulePage<T extends DeliveryRule>(rules: T[]) {
  const keys = rules.filter(needsChannelGrant).map(rule => grantKey(rule.id));
  const grants = keys.length ? await prisma.setting.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true, updatedBy: true },
  }) : [];
  const byKey = new Map(grants.map(grant => [grant.key, grant]));
  return rules.map(rule => {
    const version = configurationDigest(rule);
    const notifyChannels = needsChannelGrant(rule)
      ? channelsWithGrant(rule, version, byKey.get(grantKey(rule.id)))
      : rule.notifyChannels;
    return { ...rule, version, notifyChannels };
  });
}

export async function verifiedRuleChannels(rule: DeliveryRule, db: Prisma.TransactionClient = prisma): Promise<string[]> {
  if (!needsChannelGrant(rule)) return rule.notifyChannels;
  const grant = await db.setting.findUnique({ where: { key: grantKey(rule.id) } });
  return channelsWithGrant(rule, configurationDigest(rule), grant);
}
