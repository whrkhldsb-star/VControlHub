"use client";

import { X } from "@/components/icons";
import { StatCard, StatGrid } from "@/components/page-shell";

import type { ImageStats } from "./image-bed-types";
import { formatBytes } from "@/lib/format/bytes";

export type ImageBedT = (key: string, vars?: Record<string, string | number>) => string;

export function formatImageSize(bytes: number) {
  return formatBytes(bytes);
}

export function ImageBedStatsPanel({
  stats,
  onClose,
  t,
}: {
  stats: ImageStats;
  onClose: () => void;
  t: ImageBedT;
}) {
  const maxCount = Math.max(...stats.uploadTrend.map((x) => x.count), 1);
  return (
    <div data-tile className="mt-3 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="ui-title-group">
          {t("imageBedPage.stats.title")}
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className="flex h-11 w-11 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
        >
          <X size={16} aria-hidden />
        </button>
      </div>
      <StatGrid>
        {[
          [t("imageBedPage.stats.totalCount"), stats.totalCount],
          [t("imageBedPage.stats.totalSize"), formatBytes(stats.totalSizeBytes)],
          [t("imageBedPage.stats.albumCount"), stats.albums.length],
          [
            t("imageBedPage.stats.recent7d"),
            stats.uploadTrend.reduce((s, item) => s + item.count, 0),
          ],
        ].map(([label, value]) => (
          <StatCard key={String(label)} label={String(label)} value={value ?? "—"} />
        ))}
      </StatGrid>
      {stats.uploadTrend.length > 0 && (
        <div className="mb-3">
          <div className="mb-1 text-xs text-[var(--text-secondary)]">
            {t("imageBedPage.stats.trend7d")}
          </div>
          <div className="flex min-h-28 items-end gap-1">
            {stats.uploadTrend.map((trend) => (
              <div
                key={trend.date}
                className="flex flex-1 flex-col items-center gap-0.5"
                title={t("imageBedPage.stats.imageCountTitle", { date: trend.date, count: trend.count })}
              >
                <div className="text-xs tabular-nums text-[var(--text-muted)]">
                  {trend.count}
                </div>
                <div
                  className="w-full rounded-t bg-[var(--color-action)]/60"
                  style={{
                    height: `${Math.max((trend.count / maxCount) * 64, 2)}px`,
                  }}
                />
                <div className="text-xs text-[var(--text-muted)]">
                  {trend.date.slice(5)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {stats.albums.length > 0 && (
        <div>
          <div className="mb-1 text-xs text-[var(--text-secondary)]">
            {t("imageBedPage.stats.albumDist")}
          </div>
          <div className="space-y-1">
            {stats.albums.slice(0, 5).map((a) => (
              <div
                key={a.album}
                className="flex items-center justify-between text-xs"
              >
                <span className="text-[var(--text-secondary)]">{a.album}</span>
                <span className="text-[var(--text-muted)]">
                  {t("imageBedPage.stats.albumCountSize", { count: a.count, size: formatImageSize(a.sizeBytes) })}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
