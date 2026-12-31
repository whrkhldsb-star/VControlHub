"use client";

import type { MouseEvent } from "react";
import type { DownloadShareTarget } from "@/components/storage/file-sharing-dialogs";
import type { DownloadTask } from "./downloads-shared";
import { getCategories, getStatusLabel, formatSpeed, urlTypeLabel } from "./downloads-shared";
import { UI_INPUT, type Tone } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { byteProgressPercent, formatBytes } from "@/lib/format/bytes";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { StatusBadge } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/translations";
import { Badge, Notice, ProgressBar } from "@/components/ui-primitives";
import { File, Folder, HardDrive, ImageIcon, Music2, RefreshCw, Server, User, Video } from "@/components/icons";
import { folderHref } from "@/lib/ui/deep-links";

const statusBadge: Record<string, Tone> = {
  PENDING: "warning",
  RUNNING: "accent",
  COMPLETED: "success",
  FAILED: "danger",
  CANCELLED: "neutral",
};

const categoryIcon = {
  video: Video, music: Music2, software: HardDrive, document: File, image: ImageIcon, other: File,
};

export function DownloadTaskRow({
  task,
  t,
  locale = "zh",
  canManage,
  busyActions,
  downloadingIds,
  onAction,
  onDownloadClick,
  onPendingPurge,
  onShare,
}: {
  task: DownloadTask;
  t: (k: string, vars?: Record<string, string | number>) => string;
  locale?: Locale;
  canManage: boolean;
  busyActions: Record<string, string>;
  downloadingIds: Record<string, boolean>;
  onAction: (taskId: string, action: string) => void;
  onDownloadClick: (taskId: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
  onPendingPurge: (id: string) => void;
  onShare?: (target: DownloadShareTarget) => void;
}) {
  const source = task.url || task.sourceLabel || task.id;
  const canControl = canManage && task.canControl;
  const canDelete = canManage && task.canDelete;
  const downloadAccess = task.destinationChanged ? null : task.downloadAccess;
  const shareName = downloadAccess?.fileName || task.fileName;
  const hasTotal = Number(task.totalBytes) > 0;
  const pct = byteProgressPercent(task.completedBytes, task.totalBytes);
  const CategoryIcon = categoryIcon[task.category as keyof typeof categoryIcon] ?? File;
  // By its name, as the filter chips and the form show it; a value from before the list was fixed, as it is.
  const categoryLabel = task.category ? getCategories(t).find((category) => category.value === task.category)?.label ?? task.category : "";
  return (
    <article data-card className="p-4 hover:bg-[var(--surface-elevated)]">
      {/* Header row */}
      <div className="flex flex-wrap items-center gap-2 mb-2.5">
        <StatusBadge tone={statusBadge[task.status] ?? "neutral"} className="text-xs">
          {getStatusLabel(t)[task.status] ?? task.status}
        </StatusBadge>
        <span className="text-xs text-[var(--text-muted)]">{urlTypeLabel(source, t)}</span>
        {task.relayMode && <Badge tone="warning">{t("downloadsPage.badge.relay")}</Badge>}
        {task.status === "PENDING" && task.aria2Gid && <Badge tone="neutral">{t("downloadsPage.badge.paused")}</Badge>}
        {categoryLabel && <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]"><CategoryIcon size={14} aria-hidden />{categoryLabel}</span>}
        {task.isBatch && <Badge tone="accent">{t("downloadsPage.badge.batch")}</Badge>}
      </div>

      <div className="text-sm text-[var(--text-primary)] font-mono break-all leading-relaxed">
        {source.length > 120 ? source.slice(0, 117) + "…" : source}
        {!task.url && !task.fileName && task.sourceLabel && <span className="text-[var(--text-muted)]"> · {task.id.slice(-8)}</span>}
      </div>
      {task.fileName && <div className="mt-0.5 text-xs text-[var(--text-secondary)] break-all">{task.fileName}</div>}
      {/* Stage text: "transferring to the target", "paused", aria2's own line… */}
      {task.progress && (task.status === "RUNNING" || task.status === "PENDING") && (
        <div className="mt-1 text-xs text-[var(--text-muted)] break-all">{task.progress}</div>
      )}

      {/* Progress bar */}
      {task.status === "RUNNING" && (hasTotal || task.completedBytes || task.downloadSpeed) && (
        <div className="mt-2.5">
          <div className="flex items-center justify-between text-xs text-[var(--text-muted)] mb-1">
            <span>{formatBytes(task.completedBytes)}{hasTotal && ` / ${formatBytes(task.totalBytes)}`}</span>
            <span>{hasTotal && ` ${pct}% · `}{formatSpeed(task.downloadSpeed)}</span>
          </div>
          {hasTotal && <ProgressBar value={pct} height="sm" label={task.fileName || source} />}
        </div>
      )}

      {/* Meta info */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]">
        <span className="inline-flex items-center gap-1.5"><Server size={14} aria-hidden />{task.server.name}</span>
        <span className="inline-flex min-w-0 items-center gap-1.5 break-all"><Folder size={14} aria-hidden className="shrink-0" />{task.targetPath}</span>
        {task.fileSize && <span className="inline-flex items-center gap-1.5"><File size={14} aria-hidden />{formatBytes(task.fileSize)}</span>}
        {task.status === "COMPLETED" && !task.destinationChanged && task.server.storageNode && (() => {
          const node = task.server.storageNode!;
          // The node may expose a native drive path, an OpenSSH path or a hidden root.
          const folder = (value: string) => value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
          const base = folder(node.basePath || "");
          let rel = folder(task.targetPath || "");
          if (base && (rel === base || rel.startsWith(`${base}/`))) {
            rel = rel.slice(base.length).replace(/^\/+/, "");
          }
          const href = folderHref(node.id, rel);
          return (
            <ButtonLink href={href} size="sm" variant="outline" icon={<Folder aria-hidden />} title={t("downloadsPage.action.openFolderTitle")}>
              {t("downloadsPage.action.openFolder")}
            </ButtonLink>
          );
        })()}
        {downloadAccess && <span className="inline-flex items-center gap-1.5" title={downloadAccess.description}><RefreshCw size={14} aria-hidden />{downloadAccess.statusLabel}</span>}
        <span>{formatDateTime(task.createdAt, locale)}</span>
        {task.creator && <span className="inline-flex items-center gap-1.5"><User size={14} aria-hidden />{task.creator.displayName ?? task.creator.username}</span>}
      </div>

      {/* Error */}
      {task.errorMessage && (
        <Notice tone="danger" compact className="mt-2">{task.errorMessage}</Notice>
      )}

      {/* Actions */}
      <div className="mt-3 flex flex-wrap gap-2">
        {task.status === "RUNNING" && task.aria2Gid && canControl && (
          <ActionButton size="sm" variant="outline" loading={Boolean(busyActions[`${task.id}:pause`])} onClick={() => onAction(task.id, "pause")}>
            {t("downloadsPage.action.pause")}
          </ActionButton>
        )}
        {task.status === "RUNNING" && task.aria2Gid && canControl && (
          <span className="flex items-center gap-1 text-xs text-[var(--text-muted)]">
            <label htmlFor={`limit-${task.id}`}>{t("downloadsPage.action.limit")}</label>
            <input id={`limit-${task.id}`} type="number" min={0} step={1024} placeholder="KB/s"
              key={task.maxSpeedKb ?? "unlimited"}
              defaultValue={task.maxSpeedKb ?? ""}
              disabled={Boolean(busyActions[`${task.id}:limit`])}
              onBlur={(e) => {
                const requested = Number(e.currentTarget.value);
                e.currentTarget.value = String(task.maxSpeedKb ?? "");
                if (Number.isSafeInteger(requested) && requested >= 0 && requested !== (task.maxSpeedKb ?? 0)) {
                  onAction(task.id, `limit:${requested}`);
                }
              }}
              className={cn(UI_INPUT, "w-16 px-1.5 py-0.5 text-xs text-[var(--text-secondary)]")}
            />
          </span>
        )}
        {task.status === "PENDING" && task.aria2Gid && canControl && (
          <ActionButton size="sm" variant="success" loading={Boolean(busyActions[`${task.id}:resume`])} onClick={() => onAction(task.id, "resume")}>
            {t("downloadsPage.action.resume")}
          </ActionButton>
        )}
        {(task.status === "RUNNING" || task.status === "PENDING") && canDelete && (
          <ActionButton size="sm" variant="danger" loading={Boolean(busyActions[`${task.id}:cancel`])} onClick={() => onAction(task.id, "cancel")}>
            {t("downloadsPage.action.cancel")}
          </ActionButton>
        )}
        {canControl && (
          <ActionButton size="sm" variant="secondary" loading={Boolean(busyActions[`${task.id}:refresh`])} onClick={() => onAction(task.id, "refresh")}>
            {busyActions[`${task.id}:refresh`] ? t("downloadsPage.action.refreshing") : t("downloadsPage.action.refresh")}
          </ActionButton>
        )}
        {downloadAccess && (
          <a href={downloadAccess.href}
            onClick={onDownloadClick(task.id)}
            data-action-button data-size="sm" data-variant="outline" 
            title={downloadAccess.description}>
            {downloadingIds[task.id] ? t("downloadsPage.action.downloading") : t("downloadsPage.action.downloadFile")}
          </a>
        )}
        {onShare && task.status === "COMPLETED" && downloadAccess && shareName && (
          <ActionButton size="sm" variant="secondary" onClick={() => onShare({ id: task.id, name: shareName, entryType: "DOWNLOAD" })}>
            {t("sharesPage.button.compact")}
          </ActionButton>
        )}
        {(task.status === "FAILED" || task.status === "CANCELLED") && canControl && !task.destinationChanged && (
          <ActionButton size="sm" variant="primary" onClick={() => onAction(task.id, "retry")} disabled={Boolean(busyActions[`${task.id}:retry`])} 
            title={t("downloadsPage.action.retryTitle")}>
            {busyActions[`${task.id}:retry`] ? t("downloadsPage.action.retrying") : t("downloadsPage.action.retry")}
          </ActionButton>
        )}
        {(task.status === "COMPLETED" || task.status === "FAILED" || task.status === "CANCELLED") && canDelete && (
          <ActionButton size="sm" variant="danger" onClick={() => onPendingPurge(task.id)}>
            {t("downloadsPage.action.delete")}
          </ActionButton>
        )}
      </div>
    </article>
  );
}
