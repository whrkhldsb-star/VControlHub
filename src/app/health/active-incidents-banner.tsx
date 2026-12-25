"use client";

import { useState } from "react";

import { Notice } from "@/components/ui-primitives";
import { StatusBadge } from "@/components/status-badge";
import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { markdownExcerpt } from "@/lib/markdown/render-markdown";

type ActiveAnnouncement = {
  id: string;
  title: string;
  body: string;
  level: string;
  startsAt: string;
  expiresAt: string | null;
  pinned: boolean;
};

const INCIDENT_LEVELS = new Set(["urgent", "warning"]);

export function ActiveIncidentsBanner() {
  const { t, locale } = useI18n();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const announcements = useApiResource({
    key: "incidents",
    fetcher: async (signal) => {
      const result = await api.get<{ announcements: ActiveAnnouncement[] }>("/api/announcements?view=health", { signal });
      const now = new Date();
      return (result.announcements ?? []).filter(
        (a) =>
          INCIDENT_LEVELS.has(a.level) &&
          new Date(a.startsAt) <= now &&
          (!a.expiresAt || new Date(a.expiresAt) > now),
      );
    },
  });
  const incidents = announcements.data ?? [];
  const loadFailed = announcements.error !== null;
  const fetchIncidents = announcements.reload;

  const visible = incidents.filter((i) => !dismissed.has(i.id));
  if (visible.length === 0 && !loadFailed) return null;

  function levelLabel(level: string) {
    return level === "urgent" ? t("announcementsPage.level.urgent") : t("announcementsPage.level.warning");
  }

  return (
    <section className="space-y-3" aria-label={t("healthPage.activeIncidentsAria")}>
      <h2 className="ui-title-section">{t("healthPage.activeIncidentsAria")}</h2>
      {loadFailed ? (
        <Notice
          tone="warning"
          compact
          action={{ label: t("common.retry"), onClick: () => void fetchIncidents() }}
        >
          {t("healthPage.incident.loadFailed")}
        </Notice>
      ) : null}
      {visible.map((item) => (
        <Notice
          key={item.id}
          tone={item.level === "urgent" ? "danger" : "warning"}
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusBadge tone={item.level === "urgent" ? "danger" : "warning"} size="sm">
                {levelLabel(item.level)}
              </StatusBadge>
              <span className="break-words">{item.title}</span>
            </span>
          }
          onDismiss={() => setDismissed((prev) => new Set(prev).add(item.id))}
          dismissLabel={t("healthPage.incident.dismissAria", { title: item.title })}
        >
          <p className="text-sm leading-6 text-[var(--text-secondary)]">{markdownExcerpt(item.body)}</p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t("healthPage.incident.started", { time: formatDateTime(item.startsAt, locale) })}
            {item.expiresAt ? ` · ${t("healthPage.incident.expectedEnd", { time: formatDateTime(item.expiresAt, locale) })}` : ""}
          </p>
        </Notice>
      ))}
    </section>
  );
}
