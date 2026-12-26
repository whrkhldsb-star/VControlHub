import type { AlertRule } from "@prisma/client";
import { permissionHoldersWhere } from "@/lib/auth/permission-holders";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { PLATFORM_CHANNELS } from "@/lib/notification/channel-names";
import { sendToPlatformChannel } from "@/lib/notification/platform-channels";
import { createNotification } from "@/lib/notification/service";
import { fetchWebhookSafely } from "@/lib/security/webhook-url";
import { alertRuleLines } from "./metric-unit";

export type AlertRuleTestDelivery = {
  channel: string;
  status: "sent" | "skipped" | "failed";
  message: string;
};

/**
 * What a test send amounted to: delivered everywhere, partly, nowhere because every channel failed, or
 * nowhere because every channel was skipped. Answered with the deliveries, so no caller has to work it out
 * and none can call "nothing was delivered" a success.
 */
export type AlertRuleTestOutcome = "sent" | "partial" | "failed" | "skipped";

export function summarizeTestDeliveries(deliveries: ReadonlyArray<Pick<AlertRuleTestDelivery, "status">>): AlertRuleTestOutcome {
  const sent = deliveries.some((delivery) => delivery.status === "sent");
  const failed = deliveries.some((delivery) => delivery.status === "failed");
  if (sent) return failed ? "partial" : "sent";
  return failed ? "failed" : "skipped";
}

export async function sendRuleTest(rule: AlertRule, platformChannelsAllowed: boolean) {
  const deliveries: AlertRuleTestDelivery[] = [];
  const title = t("backend.alert.testTitle", { name: rule.name });
  const message = t("backend.alert.testMessage", { name: rule.name });

  if (rule.notifyChannels.includes("in_app")) {
    const admins = await prisma.user.findMany({
      where: { status: { not: "DISABLED" }, ...permissionHoldersWhere("notification:manage", rule.teamId) },
      select: { id: true },
      take: 100,
    });
    const results = await Promise.allSettled(admins.map((admin) => createNotification({
      userId: admin.id,
      type: "server_alert",
      notice: { code: "alertTest", params: { rule: rule.name } },
      title,
      message,
      actionUrl: "/alert-rules",
      teamId: rule.teamId ?? null,
    })));
    const failed = results.filter((result) => result.status === "rejected").length;
    deliveries.push(admins.length === 0
      // Nobody to tell is not a delivery: "sent to 0 administrators" read as a success.
      ? { channel: "in_app", status: "skipped", message: t("backend.alert.testInAppNoRecipients") }
      : {
        channel: "in_app",
        status: failed === 0 ? "sent" : "failed",
        message:
          failed === 0
            ? t("backend.alert.testInAppSent", { count: admins.length })
            : t("backend.alert.testInAppPartialFail", { failed, total: admins.length }),
      });
  }

  if (rule.notifyChannels.includes("webhook")) {
    if (!rule.webhookUrl) {
      deliveries.push({ channel: "webhook", status: "skipped", message: t("backend.alert.testWebhookSkipped") });
    } else {
      try {
        const delivery = await fetchWebhookSafely(rule.webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            test: true,
            alert: rule.name,
            metric: rule.metric,
            threshold: rule.threshold,
            timestamp: new Date().toISOString(),
          }),
        });
        if (!delivery.ok) {
          throw new Error(delivery.error);
        }
        if (!delivery.response.ok) {
          throw new Error(`HTTP ${delivery.response.status}`);
        }
        deliveries.push({ channel: "webhook", status: "sent", message: t("backend.alert.testWebhookSent") });
      } catch (error) {
        deliveries.push({ channel: "webhook", status: "failed", message: error instanceof Error ? error.message : t("backend.alert.testWebhookFailed") });
      }
    }
  }

  const contextLines = alertRuleLines(rule, t);

  // A customer's test never reaches the platform's own mailbox or bot (see PLATFORM_CHANNELS); rules saved
  // before that rule may still list them.
  for (const channel of PLATFORM_CHANNELS) {
    if (!rule.notifyChannels.includes(channel)) continue;
    if (!platformChannelsAllowed) {
      deliveries.push({ channel, status: "skipped", message: t("backend.alert.platformChannelsAdminOnly") });
      continue;
    }
    try {
      const { accepted, rejected } = await sendToPlatformChannel(channel, { title, message, contextLines, path: "/alert-rules" });
      const total = accepted.length + rejected.length;
      deliveries.push(rejected.length === 0
        ? { channel, status: "sent", message: t("backend.alert.testSent", { count: total }) }
        : { channel, status: "failed", message: accepted.length === 0 ? rejected[0]!.reason : t("backend.alert.testPartialFail", { failed: rejected.length, total }) });
    } catch (error) {
      deliveries.push({ channel, status: "failed", message: error instanceof Error ? error.message : t("backend.alert.testFailed") });
    }
  }

  if (deliveries.length === 0) {
    deliveries.push({ channel: "none", status: "skipped", message: t("backend.alert.testNoChannel") });
  }

  return {
    rule: {
      id: rule.id,
      teamId: rule.teamId,
      name: rule.name,
      metric: rule.metric,
      notifyChannels: rule.notifyChannels,
      webhookConfigured: Boolean(rule.webhookUrl),
    },
    deliveries,
    outcome: summarizeTestDeliveries(deliveries),
  };
}
