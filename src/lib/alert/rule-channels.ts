/**
 * The platform's own alert rules (those of no customer) and the channels that reach its people outside the website. A
 * rule takes its channels when it is written, and the starter rules are written before anybody has set up a channel: one
 * switched on later stood in none of them, so the settings said "on" and the first alert reached nobody's phone. The
 * settings page and the rules page show what `platformRuleChannels` counts and add the channel with one press.
 */
import { isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import type { PlatformChannel } from "@/lib/notification/channel-names";
import { configuredPlatformChannels } from "@/lib/notification/platform-channels";

/** A channel that is set up, how many enabled platform rules there are, and how many of them send to it. */
export type ChannelUse = { channel: PlatformChannel; rules: number; using: number };

/** Nothing for an account that may not route a rule to the platform's channels. */
export async function platformRuleChannels(session: TeamSession): Promise<ChannelUse[]> {
	if (!isGlobalTeamManager(session)) return [];
	const [channels, rules] = await Promise.all([
		configuredPlatformChannels(),
		prisma.alertRule.findMany({ where: { teamId: null, enabled: true }, select: { notifyChannels: true } }),
	]);
	return channels.map((channel) => ({ channel, rules: rules.length, using: rules.filter((rule) => rule.notifyChannels.includes(channel)).length }));
}

/** Adds the channel to every platform rule that lacks it, the paused ones too: resumed later, they should reach the phone as well. */
export async function addChannelToPlatformRules(channel: PlatformChannel, session: TeamSession) {
	if (!isGlobalTeamManager(session)) throw new ForbiddenError(t("backend.alert.platformChannelsAdminOnly"));
	if (!(await configuredPlatformChannels()).includes(channel)) throw new ValidationError(apiCopy("apiCopy.alert.channel.not.set.up"));
	return prisma.alertRule.updateManyAndReturn({
		where: { teamId: null, NOT: { notifyChannels: { has: channel } } },
		data: { notifyChannels: { push: channel } },
		select: { id: true, name: true, metric: true, notifyChannels: true },
	});
}
