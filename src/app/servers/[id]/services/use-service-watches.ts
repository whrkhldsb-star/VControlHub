"use client";

import { useCallback, useMemo, useState } from "react";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServiceWatchDto, ServiceWatchListDto, ServiceWatchMarkedDto, ServiceWatchRuleDto } from "@/lib/server-services/watch-types";

/** What the last mark said about the rule, in one line under the filters. */
export type WatchRuleNote = { created: "on" | "off" | null; rule: ServiceWatchRuleDto | null };

/**
 * The marks of "tell me when it stops" for one server. Read again after each list read (the list updates the marks
 * it covers) and after each change; `refreshKey` is the list's read time.
 */
export function useServiceWatches({ serverId, refreshKey }: { serverId: string; refreshKey: string | null }) {
	const { t } = useI18n();
	const resource = useApiResource<ServiceWatchListDto>({
		key: `${serverId}:${refreshKey ?? ""}`,
		fetcher: (signal) => api.get<ServiceWatchListDto>(`/api/servers/${encodeURIComponent(serverId)}/services/watches`, { signal }),
		keepPreviousData: true,
	});
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [note, setNote] = useState<WatchRuleNote | null>(null);
	const byName = useMemo(() => new Map<string, ServiceWatchDto>((resource.data?.watches ?? []).map((watch) => [watch.name, watch])), [resource.data]);

	const toggle = useCallback(async (name: string, watched: boolean) => {
		setBusy(name);
		setError(null);
		try {
			const path = `/api/servers/${encodeURIComponent(serverId)}/services/watches`;
			if (watched) {
				await api.delete(`${path}?name=${encodeURIComponent(name)}`);
			} else {
				const marked = await api.post<ServiceWatchMarkedDto>(path, { name });
				setNote({ created: marked.ruleCreated, rule: marked.rule });
			}
			await resource.reload();
		} catch (failure) {
			setError(getErrorMessage(failure, t("serverServices.watch.failed")));
		} finally {
			setBusy(null);
		}
	}, [resource, serverId, t]);

	return { data: resource.data, byName, busy, error, note, toggle };
}
