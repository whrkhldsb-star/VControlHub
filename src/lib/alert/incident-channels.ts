import { createHash } from "node:crypto";
import { customerPermissionHoldersWhere, PLATFORM_ADMIN_WHERE } from "@/lib/auth/permission-holders";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { PLATFORM_CHANNELS } from "@/lib/notification/channel-names";
import type { NotificationMessage } from "@/lib/notification/message";
import { sendToPlatformChannel } from "@/lib/notification/platform-channels";
import { createNotificationOnce, type NotificationType } from "@/lib/notification/service";
import { fetchWebhookSafely } from "@/lib/security/webhook-url";
import { claimInboxReceipt, currentDeliveryChannels, intentKey, type DeliveryRound, type DeliveryTarget } from "./delivery-intent";

const logger = createLogger("alert:incidents");

export async function resolveNotifyUserIds(
  onCallUserIds: string[] | undefined,
  teamId?: string | null,
  serverId?: string | null,
): Promise<string[]> {
  const preferred = (onCallUserIds ?? []).map((id) => id.trim()).filter(Boolean);
  const hostAccess = serverId ? { OR: [PLATFORM_ADMIN_WHERE, { serverAccess: { none: { serverId, canRead: false } } }] } : {};
  const teamMemberFilter = teamId
    ? { OR: [PLATFORM_ADMIN_WHERE, { teamMembership: { is: { teamId } } }] }
    : PLATFORM_ADMIN_WHERE;
  if (preferred.length > 0) {
    const users = await prisma.user.findMany({
      where: {
        id: { in: preferred },
        status: { not: "DISABLED" },
        AND: [teamMemberFilter, hostAccess],
      },
      select: { id: true },
      take: 50,
    });
    if (users.length > 0) return users.map((u) => u.id);
  }
  // Fallback on-call pool: the customer's notification managers, else the
  // platform administrators.
  if (teamId) {
    const staff = await prisma.user.findMany({
      where: { status: { not: "DISABLED" }, ...customerPermissionHoldersWhere("notification:manage", teamId), ...hostAccess },
      select: { id: true },
      take: 100,
    });
    if (staff.length > 0) return staff.map((u) => u.id);
  }
  const admins = await prisma.user.findMany({
    where: { status: { not: "DISABLED" }, ...PLATFORM_ADMIN_WHERE },
    select: { id: true },
    take: 100,
  });
  return admins.map((u) => u.id);
}

/** Per-channel delivery outcome, so callers never report a phantom "notified". */
export interface AlertDispatchResult {
  /** Channels that were configured AND delivered at least one message. */
  delivered: string[];
  /** Channels that were configured but failed, with the reason. */
  failed: { channel: string; error: string }[];
  deferred?: string[];
}

export async function dispatchChannels(input: {
  target: DeliveryTarget;
  round: DeliveryRound;
  userIds: string[];
  type: NotificationType;
  /** Localizable in-app copy; title/message remain the text for other channels. */
  notice?: NotificationMessage;
  title: string;
  message: string;
  /** The text for mail, Telegram, WeChat and QQ where it says more than `message`. */
  pushMessage?: string;
  actionUrl: string;
  notifyChannels: string[];
  webhookUrl?: string | null;
  /** What a webhook's receiver, a program, reads beside the message (its `context`); a person has it all in the message. */
  contextLines: string[];
  level: number;
  teamId?: string | null;
}): Promise<AlertDispatchResult> {
  const delivered: string[] = [];
  const failed: { channel: string; error: string }[] = [];
  const deferred: string[] = [];

  async function claim(channel: string) {
    if (!input.notifyChannels.includes(channel)) return false;
    const channels = await prisma.$transaction((tx) => currentDeliveryChannels(tx, input.target, input.round), { isolationLevel: "RepeatableRead" });
    input.target.evaluation?.claim?.signal.throwIfAborted();
    if (channels === "silenced") { deferred.push(channel); return false; }
    return channels?.includes(channel) ?? false;
  }

  if (await claim("in_app")) {
    // The receipt and notification commit together. Deleting a successful inbox
    // item while another recipient is pending must not cause it to be sent again.
    const { id, status, level, lastNotifiedAt, resolvedAt } = input.round;
    const recipients = input.userIds.map(userId => ({ userId,
      key: `${intentKey(input.target.ruleId, id)}.inbox.${createHash("sha256").update(userId).digest("hex")}`,
      deliveryId: "alert-" + createHash("sha256").update(JSON.stringify([id, status, level, lastNotifiedAt, resolvedAt, userId])).digest("hex"),
    }));
    const previous = (input.round.notifyAttempts ?? 1) > 1 && recipients.length ? await prisma.setting.findMany({
      where: { key: { in: recipients.map(r => r.key) } }, select: { value: true },
    }) : [];
    const deliveredIds = new Set(previous.map(row => row.value));
    const results = await Promise.allSettled(
      recipients.filter(r => !deliveredIds.has(r.deliveryId)).map(({ userId, key, deliveryId }) =>
        createNotificationOnce({
          userId,
          type: input.type,
          notice: input.notice,
          title: input.level > 1 ? `[L${input.level}] ${input.title}` : input.title,
          message: input.message,
          actionUrl: input.actionUrl,
          teamId: input.teamId ?? null,
        }, deliveryId, tx => claimInboxReceipt(tx, input.round, key, deliveryId)),
      ),
    );
    // No recipients at all is a silent failure too: the rule looks armed but
    // nobody is on call.
    if (input.userIds.length === 0) {
      failed.push({ channel: "in_app", error: "no recipients resolved" });
    } else if (results.every((r) => r.status === "fulfilled")) {
      delivered.push("in_app");
    } else {
      const first = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
      failed.push({
        channel: "in_app",
        error: first?.reason instanceof Error ? first.reason.message : String(first?.reason ?? "unknown"),
      });
    }
  }

  const webhook = await claim("webhook");
  if (webhook && input.webhookUrl) {
    try {
      const delivery = await fetchWebhookSafely(input.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: input.target.evaluation?.claim?.signal,
        body: JSON.stringify({
          title: input.title,
          message: input.message,
          level: input.level,
          timestamp: new Date().toISOString(),
          context: input.contextLines,
        }),
      });
      if (!delivery.ok) throw new Error(delivery.error);
      if (!delivery.response.ok) throw new Error(`HTTP ${delivery.response.status}`);
      delivered.push("webhook");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ channel: "webhook", error: message });
      logger.warn("alert webhook delivery failed", { error: message });
    }
  } else if (webhook) {
    // Channel selected but no URL configured — the rule can never notify.
    failed.push({ channel: "webhook", error: "webhook URL not configured" });
  }

  for (const channel of PLATFORM_CHANNELS) {
    if (!await claim(channel)) continue;
    try {
      const { accepted, rejected } = await sendToPlatformChannel(channel, {
        title: input.level > 1 ? `[L${input.level}] ${input.title}` : input.title,
        message: input.pushMessage ?? input.message,
        path: input.actionUrl,
      });
      // A channel counts once one recipient got the message; with none, `notified` would report a phantom page.
      if (accepted.length > 0) delivered.push(channel);
      else failed.push({ channel, error: rejected[0]?.reason ?? "no recipients" });
      if (rejected.length > 0) logger.warn("alert not delivered to every recipient", { channel, accepted: accepted.length, rejected: rejected.length });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ channel, error: message });
      logger.warn("alert delivery failed", { channel, error: message });
    }
  }

  return { delivered, failed, deferred };
}
