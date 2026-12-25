"use client";

import { useCallback, useMemo, useState } from "react";
import { useToast } from "@/components/toast-provider";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServiceWatchDto, ServiceWatchListDto, ServiceWatchMarkedDto } from "@/lib/server-services/watch-types";

/**
 * The marks of "tell me when it stops" for one server. Read again after each list read (the list updates the marks
 * it covers) and after each change; `refreshKey` is the list's read time. A mark in a long list is set far below the
 * line that says how the rule stands: what it did to the rule, or that nobody will be told, is said where one is.
 */
export function useServiceWatches({ serverId, refreshKey }: { serverId: string; refreshKey: string | null }) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const resource = useApiResource<ServiceWatchListDto>({
    key: `${serverId}:${refreshKey ?? ""}`,
    fetcher: (signal) => api.get<ServiceWatchListDto>(`/api/servers/${encodeURIComponent(serverId)}/services/watches`, { signal }),
    keepPreviousData: true,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const byName = useMemo(() => new Map<string, ServiceWatchDto>((resource.data?.watches ?? []).map((watch) => [watch.name, watch])), [resource.data]);

  const toggle = useCallback(async (name: string, watched: boolean) => {
    setBusy(name);
    try {
      const path = `/api/servers/${encodeURIComponent(serverId)}/services/watches`;
      if (watched) {
        await api.delete(`${path}?name=${encodeURIComponent(name)}`);
      } else {
        const { rule, ruleCreated } = await api.post<ServiceWatchMarkedDto>(path, { name });
        const says = ruleCreated ? `created.${ruleCreated}` : rule?.state ?? "none";
        const told = says === "on" || says === "created.on";
        addToast(told ? "success" : "warning", t(`serverServices.watch.rule.${says}`, { rule: rule?.name ?? "", service: name }), {
          duration: told ? 6_000 : 10_000, action: { label: t("serverServices.watch.rule.open"), href: "/alert-rules" },
        });
      }
      await resource.reload();
    } catch (failure) {
      addToast("error", getErrorMessage(failure, t("serverServices.watch.failed")));
    } finally {
      setBusy(null);
    }
  }, [addToast, resource, serverId, t]);

  return { data: resource.data, failed: resource.error !== null, byName, busy, toggle };
}
