"use client";

import { ButtonLink } from "@/components/action-button";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { isNotRunning, type ServiceWatchListDto } from "@/lib/server-services/watch-types";
import { serverServicesHref } from "@/lib/ui/deep-links";

/**
 * The services marked "tell me when it stops", in one line of a server's details: how many run, each one that does not
 * with what is wrong (also one whose alert rests), those not looked at yet, and whether the last check could read the
 * server at all, with the way to the services page. Nothing while none is marked, or for an account that may not read
 * the server's services.
 */
export function WatchedServicesRow({ serverId }: { serverId: string }) {
  const { t } = useI18n();
  const marks = useApiResource<ServiceWatchListDto>({
    key: serverId,
    fetcher: (signal) => api.get<ServiceWatchListDto>(`/api/servers/${encodeURIComponent(serverId)}/services/watches`, { signal }),
  });
  const watches = marks.data?.watches ?? [];
  if (!watches.length) return null;
  const stopped = watches.filter((watch) => isNotRunning(watch.state));
  const unseen = watches.filter((watch) => watch.state === null).length;
  const running = watches.length - stopped.length - unseen;
  const parts = [
    running ? t("serverOverviewDetails.watched.running", { count: running }) : null,
    ...stopped.map((watch) => t(watch.resting ? "serverOverviewDetails.watched.resting" : "serverOverviewDetails.watched.stopped", { name: watch.name, state: t(`serverServices.state.${watch.state}`) })),
    unseen ? t("serverOverviewDetails.watched.unseen", { count: unseen }) : null,
  ].filter(Boolean);
  const tone = watches.some((watch) => watch.down) ? "text-[var(--danger)]"
    : stopped.length || marks.data?.checkError ? "text-[var(--warning)]" : "text-[var(--text-secondary)]";
  return (
    <p className={`mt-2 flex flex-wrap items-center gap-2 text-xs ${tone}`}>
      <span>
        {t("serverOverviewDetails.watched.all", { parts: parts.join(t("common.listSeparator")) })}
        {marks.data?.checkError ? <> · {t("serverOverviewDetails.watched.unread")}</> : null}
      </span>
      <ButtonLink size="xs" variant="ghost" href={serverServicesHref(serverId)}>{t("serverOverviewDetails.watched.open")}</ButtonLink>
    </p>
  );
}
