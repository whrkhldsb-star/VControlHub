"use client";

import { memo, type MouseEvent } from "react";
import type { DownloadTask } from "./downloads-shared";
import { getCategories, getStatusLabel, formatSpeed, urlTypeLabel } from "./downloads-shared";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { formatBytes } from "@/lib/format/bytes";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/translations";
import { Badge, Notice, ProgressBar } from "@/components/ui-primitives";
import { File, Folder, HardDrive, ImageIcon, Music2, RefreshCw, Server, User, Video } from "@/components/icons";

const statusBadge: Record<string, StatusTone> = {
	PENDING: "warning",
	RUNNING: "accent",
	COMPLETED: "success",
	FAILED: "danger",
	CANCELLED: "neutral",
};

const categoryIcon = {
	video: Video, music: Music2, software: HardDrive, document: File, image: ImageIcon, other: File,
};

/** Percent (0-100, one decimal), as the progress bar and the "%" label read it. */
export function computePct(completed: string | null, total: string | null): number {
	const c = parseInt(completed ?? "0", 10);
	const t = parseInt(total ?? "0", 10);
	if (isNaN(c) || isNaN(t) || t === 0) return 0;
	return Math.min(100, Math.max(0, Math.round((c / t) * 1000) / 10));
}

export const DownloadTaskRow = memo(function DownloadTaskRow({
	task,
	t,
	locale = "zh",
	canManage,
	busyActions,
	downloadingIds,
	onAction,
	onDownloadClick,
	onPendingPurge,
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
}) {
	const hasTotal = Number(task.totalBytes) > 0;
	const pct = computePct(task.completedBytes, task.totalBytes);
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
				<span className="text-xs text-[var(--text-muted)]">{urlTypeLabel(task.url, t)}</span>
				{task.relayMode && <Badge tone="warning">{t("downloadsPage.badge.relay")}</Badge>}
				{task.status === "PENDING" && task.aria2Gid && <Badge tone="neutral">{t("downloadsPage.badge.paused")}</Badge>}
				{categoryLabel && <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]"><CategoryIcon size={14} aria-hidden />{categoryLabel}</span>}
				{task.isBatch && <Badge tone="accent">{t("downloadsPage.badge.batch")}</Badge>}
			</div>

			{/* URL */}
			<div className="text-sm text-[var(--text-primary)] font-mono break-all leading-relaxed">{task.url.length > 120 ? task.url.slice(0, 117) + "…" : task.url}</div>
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
					{hasTotal && <ProgressBar value={pct} height="sm" label={task.url} />}
				</div>
			)}

			{/* Meta info */}
			<div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]">
				<span className="inline-flex items-center gap-1.5"><Server size={14} aria-hidden />{task.server.name}</span>
				<span className="inline-flex min-w-0 items-center gap-1.5 break-all"><Folder size={14} aria-hidden className="shrink-0" />{task.targetPath}</span>
				{task.fileSize && <span className="inline-flex items-center gap-1.5"><File size={14} aria-hidden />{formatBytes(task.fileSize)}</span>}
				{task.status === "COMPLETED" && task.server.storageNode && (() => {
					const node = task.server.storageNode!;
					// The node may expose a native drive path, an OpenSSH path or a hidden root.
					const folder = (value: string) => value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
					const base = folder(node.basePath || "");
					let rel = folder(task.targetPath || "");
					if (base && (rel === base || rel.startsWith(`${base}/`))) {
						rel = rel.slice(base.length).replace(/^\/+/, "");
					}
					const href = `/files?nodeId=${encodeURIComponent(node.id)}${rel ? `&path=${encodeURIComponent(rel)}` : ""}`;
					return (
						<ButtonLink href={href} size="sm" variant="outline" icon={<Folder aria-hidden />} title={t("downloadsPage.action.openFolderTitle")}>
							{t("downloadsPage.action.openFolder")}
						</ButtonLink>
					);
				})()}
				{task.downloadAccess && <span className="inline-flex items-center gap-1.5" title={task.downloadAccess.description}><RefreshCw size={14} aria-hidden />{task.downloadAccess.statusLabel}</span>}
				<span>{formatDateTime(task.createdAt, locale)}</span>
				{task.creator && <span className="inline-flex items-center gap-1.5"><User size={14} aria-hidden />{task.creator.displayName ?? task.creator.username}</span>}
			</div>

			{/* Error */}
			{task.errorMessage && (
				<Notice tone="danger" compact className="mt-2">{task.errorMessage}</Notice>
			)}

			{/* Actions */}
			<div className="mt-3 flex gap-2">
				{task.status === "RUNNING" && task.aria2Gid && canManage && (
					<ActionButton size="sm" variant="outline" onClick={() => onAction(task.id, "pause")}>
						{t("downloadsPage.action.pause")}
					</ActionButton>
				)}
				{task.status === "RUNNING" && task.aria2Gid && canManage && (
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
				{task.status === "PENDING" && task.aria2Gid && canManage && (
					<ActionButton size="sm" variant="success" onClick={() => onAction(task.id, "resume")}>
						{t("downloadsPage.action.resume")}
					</ActionButton>
				)}
				{(task.status === "RUNNING" || task.status === "PENDING") && canManage && (
					<ActionButton size="sm" variant="danger" onClick={() => onAction(task.id, "cancel")}>
						{t("downloadsPage.action.cancel")}
					</ActionButton>
				)}
				{canManage && (
					<ActionButton size="sm" variant="secondary" onClick={() => onAction(task.id, "refresh")}>
						{busyActions[`${task.id}:refresh`] ? t("downloadsPage.action.refreshing") : t("downloadsPage.action.refresh")}
					</ActionButton>
				)}
				{task.downloadAccess && (
					<a href={task.downloadAccess.href}
						onClick={onDownloadClick(task.id)}
						data-action-button data-size="sm" data-variant="outline" 
						title={task.downloadAccess.description}>
						{downloadingIds[task.id] ? t("downloadsPage.action.downloading") : t("downloadsPage.action.downloadFile")}
					</a>
				)}
				{(task.status === "FAILED" || task.status === "CANCELLED") && canManage && (
					<ActionButton size="sm" variant="primary" onClick={() => onAction(task.id, "retry")} disabled={Boolean(busyActions[`${task.id}:retry`])} 
						title={t("downloadsPage.action.retryTitle")}>
						{busyActions[`${task.id}:retry`] ? t("downloadsPage.action.retrying") : t("downloadsPage.action.retry")}
					</ActionButton>
				)}
				{(task.status === "COMPLETED" || task.status === "FAILED" || task.status === "CANCELLED") && canManage && (
					<ActionButton size="sm" variant="danger" onClick={() => onPendingPurge(task.id)}>
						{t("downloadsPage.action.delete")}
					</ActionButton>
				)}
			</div>
		</article>
	);
}, (prev, next) => {
	const p = prev.task, n = next.task;
	return (
		prev.canManage === next.canManage &&
		p.id === n.id &&
		p.status === n.status &&
		p.url === n.url &&
		p.progress === n.progress &&
		p.fileName === n.fileName &&
		p.completedBytes === n.completedBytes &&
		p.totalBytes === n.totalBytes &&
		p.downloadSpeed === n.downloadSpeed &&
		p.fileSize === n.fileSize &&
		p.errorMessage === n.errorMessage &&
		p.maxSpeedKb === n.maxSpeedKb &&
		p.relayMode === n.relayMode &&
		p.isBatch === n.isBatch &&
		p.category === n.category &&
		p.aria2Gid === n.aria2Gid &&
		p.targetPath === n.targetPath &&
		p.createdAt === n.createdAt &&
		p.server?.name === n.server?.name &&
		p.server?.storageNode?.id === n.server?.storageNode?.id &&
		p.server?.storageNode?.basePath === n.server?.storageNode?.basePath &&
		p.creator?.id === n.creator?.id &&
		p.creator?.username === n.creator?.username &&
		p.creator?.displayName === n.creator?.displayName &&
		p.downloadAccess?.href === n.downloadAccess?.href &&
		p.downloadAccess?.statusLabel === n.downloadAccess?.statusLabel &&
		p.downloadAccess?.description === n.downloadAccess?.description &&
		p.downloadAccess?.label === n.downloadAccess?.label &&
		p.downloadAccess?.mode === n.downloadAccess?.mode &&
		p.downloadAccess?.transport === n.downloadAccess?.transport &&
		p.downloadAccess?.fallbackHref === n.downloadAccess?.fallbackHref &&
		prev.busyActions[`${p.id}:limit`] === next.busyActions[`${p.id}:limit`] &&
		prev.busyActions[`${p.id}:refresh`] === next.busyActions[`${p.id}:refresh`] &&
		prev.busyActions[`${p.id}:retry`] === next.busyActions[`${p.id}:retry`] &&
		prev.downloadingIds[p.id] === next.downloadingIds[p.id] &&
		prev.t === next.t
	);
});
