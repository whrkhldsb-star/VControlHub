/**
 * The alert rules that tell the platform's administrators, and the channels that reach them outside the website. A rule
 * takes its channels when it is written, and the starter rules are written before anybody has set up a channel: one
 * switched on later stood in none of them, so the settings said "on" and the first alert reached nobody's phone. The
 * settings page and the rules page show what `platformRuleChannels` counts and add the channel with one press.
 *
 * Those rules are the platform's own (of no customer) and the rules of a customer where nobody manages notifications,
 * the owner's own servers as a rule: their notices go to the administrators as well (`incident-channels.ts`). A customer
 * with a notification manager keeps its alerts to itself.
 */
import type { Prisma } from "@prisma/client";
import { customerPermissionHoldersWhere } from "@/lib/auth/permission-holders";
import { isGlobalTeamManager, liveCustomerRowsWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import type { PlatformChannel } from "@/lib/notification/channel-names";
import { configuredPlatformChannels } from "@/lib/notification/platform-channels";
import { recordChannelGrant } from "./channel-grants";

/** A channel that is set up, how many enabled rules tell the administrators, and how many of them send to it. */
export type ChannelUse = { channel: PlatformChannel; rules: number; using: number };

async function rulesTellingAdministrators(db: Prisma.TransactionClient) {
  const rules = await db.alertRule.findMany({ where: liveCustomerRowsWhere(), select: { id: true, teamId: true, enabled: true, notifyChannels: true } });
  const managed = new Set<string>();
  for (const teamId of new Set(rules.flatMap((rule) => rule.teamId ?? []))) {
    if (await db.user.count({ where: { status: { not: "DISABLED" }, ...customerPermissionHoldersWhere("notification:manage", teamId) } })) managed.add(teamId);
  }
  return rules.filter((rule) => !rule.teamId || !managed.has(rule.teamId));
}

/** Nothing for an account that may not route a rule to the platform's channels. */
export async function platformRuleChannels(session: TeamSession): Promise<ChannelUse[]> {
  if (!isGlobalTeamManager(session)) return [];
  const [channels, all] = await Promise.all([configuredPlatformChannels(), rulesTellingAdministrators(prisma)]);
  const rules = all.filter((rule) => rule.enabled);
  return channels.map((channel) => ({ channel, rules: rules.length, using: rules.filter((rule) => rule.notifyChannels.includes(channel)).length }));
}

/** Adds the channel to each of those rules that lacks it, the paused ones too: resumed later, they should reach the phone as well. */
export async function addChannelToPlatformRules(channel: PlatformChannel, session: TeamSession) {
  if (!isGlobalTeamManager(session)) throw new ForbiddenError(t("backend.alert.platformChannelsAdminOnly"));
  if (!(await configuredPlatformChannels()).includes(channel)) throw new ValidationError(apiCopy("apiCopy.alert.channel.not.set.up"));
  return prisma.$transaction(async (tx) => {
    const lacking = (await rulesTellingAdministrators(tx)).filter((rule) => !rule.notifyChannels.includes(channel));
    const changed = await tx.alertRule.updateManyAndReturn({
      where: { id: { in: lacking.map((rule) => rule.id) }, NOT: { notifyChannels: { has: channel } } },
      data: { notifyChannels: { push: channel } },
    });
    // On a customer's rule a channel of the platform delivers only as an administrator approved it.
    for (const rule of changed) await recordChannelGrant(tx, rule, session.userId);
    return changed;
  });
}
