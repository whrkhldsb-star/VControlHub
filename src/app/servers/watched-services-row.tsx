"use client";

import { ButtonLink } from "@/components/action-button";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServiceWatchListDto } from "@/lib/server-services/watch-types";
import { serverServicesHref } from "@/lib/ui/deep-links";

/**
 * The services marked "tell me when it stops", in one line of a server's details: how many run, or the names of those
 * that do not, with the way to the services page. Nothing while none is marked, or for an account that may not read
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
	const down = watches.filter((watch) => watch.down);
	const unseen = watches.filter((watch) => watch.state === null).length;
	const words = down.length
		? t("serverOverviewDetails.watched.down", { names: down.map((watch) => watch.name).join(t("common.listSeparator")) })
		: unseen === watches.length ? t("serverOverviewDetails.watched.unseen", { count: watches.length })
			: t("serverOverviewDetails.watched.running", { count: watches.length - unseen });
	return (
		<p className={`mt-2 flex flex-wrap items-center gap-2 text-xs ${down.length ? "text-[var(--danger)]" : "text-[var(--text-secondary)]"}`}>
			<span>{words}</span>
			<ButtonLink size="xs" variant="ghost" href={serverServicesHref(serverId)}>{t("serverOverviewDetails.watched.open")}</ButtonLink>
		</p>
	);
}
