/**
 * What waits for a person is told where that person is: besides the website, on the outside channels, once a platform
 * administrator turned that on (`alerts.pushApprovals`). They are the platform's own recipients, so only what its
 * administrators decide goes there.
 */
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { prisma } from "@/lib/db";
import { localizeRequestTitle } from "@/lib/i18n/request-title";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { withPlatformCopyLocale } from "@/lib/settings/background-locale";
import { isTruthySetting } from "@/lib/settings/channel-values";
import { getSetting } from "@/lib/settings/service";
import { configuredPlatformChannels, sendToPlatformChannel, type ChannelMessage } from "./platform-channels";

const logger = createLogger("notification:waiting-push");

/** One channel that fails keeps the message from none of the others, and the notice in the website is there anyway. */
export async function pushWhatWaits(compose: () => ChannelMessage | null | Promise<ChannelMessage | null>): Promise<void> {
  if (!isTruthySetting(await getSetting("alerts.pushApprovals"))) return;
  const channels = await configuredPlatformChannels();
  if (channels.length === 0) return;
  await withPlatformCopyLocale(async () => {
    const message = await compose();
    if (!message) return;
    await Promise.all(channels.map(async (channel) => {
      try {
        const { rejected } = await sendToPlatformChannel(channel, message);
        if (rejected.length > 0) logger.warn("not everybody was told what waits", { channel, rejected: rejected.length, reason: rejected[0]!.reason });
      } catch (error) {
        logger.warn("could not tell what waits", { channel, error: error instanceof Error ? error.message : String(error) });
      }
    }));
  });
}

const NAMED_SERVERS = 5;

/** A command request that waits for approval. A title that repeats the command is left out: it may hold a secret. */
export function pushWaitingCommand(commandRequestId: string, path: string): Promise<void> {
  return pushWhatWaits(async () => {
    const request = await prisma.commandRequest.findUnique({
      where: { id: commandRequestId },
      select: {
        title: true, command: true, riskLevel: true, status: true, _count: { select: { targets: true } },
        targets: { select: { server: { select: { name: true } } }, orderBy: { dispatchOrder: "asc" }, take: NAMED_SERVERS },
      },
    });
    // Decided in the meantime: nothing waits any more.
    if (request?.status !== "PENDING_APPROVAL") return null;
    const names = request.targets.map((target) => target.server?.name).filter(Boolean).join(t("backend.notification.waiting.listSeparator"));
    return {
      title: t("backend.notification.waiting.commandTitle"),
      message: t("backend.notification.waiting.commandMessage", {
        title: isCommandDerivedTitle(request.title, request.command) ? t("backend.notification.waiting.command") : localizeRequestTitle(request.title, t),
        risk: t(`backend.notification.waiting.risk.${["low", "medium", "high", "critical"].find((level) => level === request.riskLevel) ?? "medium"}`),
      }),
      contextLines: names ? [request._count.targets > NAMED_SERVERS
        ? t("backend.notification.waiting.serversMore", { names, count: request._count.targets })
        : t("backend.notification.waiting.servers", { names })] : [],
      path,
    };
  });
}
