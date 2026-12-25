/**
 * An alert that keeps coming back stops pushing outside the site. The rule is decided here, for every opening:
 *
 * - An incident's fingerprint (rule, server, metric) has one row, reopened each time, so the row remembers its
 *   openings of the last 24 hours (`recentOpenings`) and nothing else counts them. A rule's edit keeps the row, and so
 *   does a server taken out of the rule and put back.
 * - Opening n of the last 24 hours (this one included) pushes while n ≤ `alerts.repeatPushLimit`; the n-th one says
 *   it is the last. From the one after, mail, Telegram, WeChat and QQ get neither the opening nor its recovery
 *   (`pushesHeld`), until fewer openings than the limit lie within the last 24 hours. The in-app notice and the
 *   webhook, which a program reads, go on. 0 means no limit.
 * - A held channel is not a delivery that failed: it is never pending, never retried and never shown as undelivered.
 * - An escalation pushes to every channel whatever came before it: nobody acknowledged the incident in the rule's
 *   window, and its recovery pushes too.
 */
import { isPlatformChannel } from "@/lib/notification/channel-names";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";

const DAY_MS = 24 * 60 * 60_000;
/** More than the setting allows (50): a limit is always decided on a full count. */
export const REMEMBERED_OPENINGS = 64;

/** The openings of the last 24 hours with this one last, at most {@link REMEMBERED_OPENINGS}. */
export function rememberOpening(previous: readonly Date[], now: Date): Date[] {
  return [...previous.filter((at) => at.getTime() > now.getTime() - DAY_MS), now].slice(-REMEMBERED_OPENINGS);
}

/** How often the incident opened within the 24 hours before `now`. */
export function openingsWithinDay(openings: readonly Date[], now: Date): number {
  return openings.filter((at) => at.getTime() > now.getTime() - DAY_MS && at.getTime() <= now.getTime()).length;
}

/** For the n-th opening within 24 hours: whether it pushes nothing outside the site, and whether it is the last that does. */
export function openingPushes(count: number, limit: number): { held: boolean; last: boolean } {
  if (!(limit > 0)) return { held: false, last: false };
  return { held: count > limit, last: count === limit };
}

/** The channels an opening or its recovery is sent to: a held one keeps the in-app notice and the webhook. */
export function channelsOfOpening(channels: string[], held: boolean): string[] {
  return held ? channels.filter((channel) => !isPlatformChannel(channel)) : channels;
}

export function repeatPushLimit(): Promise<number> {
  return getRuntimeSettingNumber("alerts.repeatPushLimit");
}
