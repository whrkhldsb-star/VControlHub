"use client";

import { useI18n } from "@/lib/i18n/use-locale";
import { RefreshCw } from "@/components/icons";
import { IconButton, InlineLoading, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { api } from "@/lib/http/api-client";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { EmptyState } from "@/components/page-shell";
import { Download } from "@/components/icons";

type RecentDownload = {
  id: string;
  fileName: string;
  path: string;
  completedAt: string;
  storageNode: { id: string; name: string; driver: string };
};

export function RecentDownloadsPanel({
  onNavigate,
}: {
  onNavigate: (path: string, nodeId: string) => void;
}) {
  const { t, locale } = useI18n();
  const recent = useApiResource({
    key: "recent",
    fetcher: async (signal) => {
      const body = await api.get<{ downloads?: RecentDownload[] }>("/api/downloads/recent", { cache: "no-store", signal });
      return Array.isArray(body.downloads) ? body.downloads : [];
    },
  });
  const { data, reload: refresh } = recent;
  const error = recent.error === null ? null : t("filesPage.recentDownloads.error");
  const loading = recent.loading && data === null;
  const refreshing = recent.loading && data !== null;
  const downloads = data ?? [];

  return (
    <section data-card aria-labelledby="recent-downloads-title" className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="recent-downloads-title" className="ui-title-section">
            {t("filesPage.recentDownloads.title")}
          </h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">{t("filesPage.recentDownloads.description")}</p>
        </div>
        <IconButton
          label={t("filesPage.recentDownloads.refreshAria")}
          onClick={() => void refresh()}
          disabled={loading || refreshing}
          className="h-9 w-9 shrink-0 border border-[var(--border)] bg-[var(--surface-elevated)]"
        >
          <RefreshCw size={16} className={refreshing ? "animate-spin" : undefined} aria-hidden="true" />
        </IconButton>
      </div>

      {loading ? <InlineLoading label={t("filesPage.recentDownloads.loading")} className="mt-4" /> : null}
      {!loading && error ? (
        <Notice tone="danger" className="mt-4" action={{ label: t("filesPage.recentDownloads.retry"), onClick: () => void refresh() }}>{error}</Notice>
      ) : null}
      {!loading && !error && downloads.length === 0 ? (
        <EmptyState icon={<Download size={20} />} text={t("filesPage.recentDownloads.empty")} />
      ) : null}
      {!loading && !error && downloads.length > 0 ? (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2">
          {downloads.map((download) => (
            <li key={download.id}>
              <button
                type="button"
                data-inset=""
                onClick={() => onNavigate(download.path, download.storageNode.id)}
                className="w-full px-4 py-3 text-left transition"
              >
                <span className="block truncate text-sm font-medium text-[var(--text-primary)]">{download.fileName}</span>
                <span className="mt-1 block truncate text-xs text-[var(--text-muted)]">
                  {download.storageNode.name} · /{download.path}
                </span>
                <span className="mt-1 block text-xs text-[var(--text-muted)]">{formatDateTime(download.completedAt, locale)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
