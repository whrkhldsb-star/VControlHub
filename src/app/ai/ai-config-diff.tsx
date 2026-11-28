"use client";

/**
 * The reviewed change of an AI `modify_config` card: a unified diff against the file as it was read when the
 * change was proposed (added, removed and hunk lines coloured), with the before / after SHA-256 the write
 * compares against, and a notice instead of a diff when there is none to show (a protected file is never read,
 * a binary or unreadable file has no text diff, a truncated diff says so).
 *
 * The preview comes from the action's params on the page; it is never part of what the model reads.
 */
import { AlertTriangle, File } from "@/components/icons";
import { Badge, Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";

import type { ConfigPreview } from "./ai-types";

function lineClass(line: string): string {
	if (line.startsWith("+++") || line.startsWith("---")) return "font-semibold text-[var(--text-muted)]";
	if (line.startsWith("@@")) return "bg-[var(--accent-bg)] text-[var(--accent)]";
	if (line.startsWith("+")) return "bg-[var(--success-bg)] text-[var(--success)]";
	if (line.startsWith("-")) return "bg-[var(--danger-bg)] text-[var(--danger)]";
	if (line.startsWith("\\")) return "italic text-[var(--text-muted)]";
	return "text-[var(--text-primary)]";
}

function lineKind(line: string): string {
	if (line.startsWith("+++") || line.startsWith("---")) return "header";
	if (line.startsWith("@@")) return "hunk";
	if (line.startsWith("+")) return "add";
	if (line.startsWith("-")) return "remove";
	return "context";
}

function ShaBadge({ label, value }: { label: string; value: string | null }) {
	const { t } = useI18n();
	return (
		<Badge tone="neutral" title={value ?? undefined} data-sha={label}>
			<span className="text-[var(--text-muted)]">{t(`aiPage.configDiff.sha.${label}`)}</span>
			<span className="font-mono">{value ? `${value.slice(0, 12)}…` : t("aiPage.configDiff.sha.none")}</span>
		</Badge>
	);
}

export function AiConfigDiff({ preview, className }: { preview: ConfigPreview; className?: string }) {
	const { t } = useI18n();
	const lines = preview.diff ? preview.diff.replace(/\n$/, "").split("\n") : [];
	const showDiff = (preview.status === "diff" || preview.status === "new_file") && lines.length > 0;

	return (
		<section
			aria-label={t("aiPage.configDiff.ariaLabel", { path: preview.path })}
			data-config-diff={preview.status}
			className={cn("mt-2 space-y-1.5 text-xs", className)}
		>
			<div className="flex flex-wrap items-center gap-1.5">
				<File size={12} aria-hidden className="text-[var(--text-muted)]" />
				<span className="break-all font-mono text-[var(--text-primary)]">{preview.path}</span>
				{preview.status === "new_file" ? <Badge tone="accent">{t("aiPage.configDiff.newFile")}</Badge> : null}
				{preview.protected ? (
					<Badge tone="danger">
						<AlertTriangle size={11} aria-hidden />
						{t("aiPage.configDiff.protectedBadge")}
					</Badge>
				) : null}
				{showDiff ? (
					<span className="flex items-center gap-1 font-mono">
						<span className="text-[var(--success)]">+{preview.added}</span>
						<span className="text-[var(--danger)]">-{preview.removed}</span>
					</span>
				) : null}
			</div>
			<div className="flex flex-wrap gap-1.5">
				<ShaBadge label="before" value={preview.beforeSha256} />
				<ShaBadge label="after" value={preview.afterSha256 || null} />
			</div>

			{showDiff ? (
				<pre
					data-inset=""
					aria-label={t("aiPage.configDiff.diffAria")}
					className="max-h-72 overflow-auto p-0 font-mono text-[11px] leading-4"
				>
					{lines.map((line, index) => (
						<span key={index} data-diff-line={lineKind(line)} className={cn("block whitespace-pre-wrap break-all px-2", lineClass(line))}>
							{line || " "}
						</span>
					))}
				</pre>
			) : null}

			{preview.status === "unchanged" ? (
				<p className="text-[var(--text-muted)]">{t("aiPage.configDiff.unchanged")}</p>
			) : null}
			{preview.notice === "newline_only" ? (
				<Notice tone="info" compact>{t("aiPage.configDiff.newlineOnly")}</Notice>
			) : null}
			{preview.status === "protected" ? (
				<Notice tone="warning" compact title={t("aiPage.configDiff.protectedTitle")}>
					{t("aiPage.configDiff.protectedBody")}
				</Notice>
			) : null}
			{preview.status === "binary" ? (
				<Notice tone="info" compact>{t("aiPage.configDiff.binary")}</Notice>
			) : null}
			{preview.status === "unavailable" ? (
				<Notice tone="warning" compact>{t("aiPage.configDiff.unavailable")}</Notice>
			) : null}
			{preview.truncated ? (
				<p className="text-[var(--warning)]">{t("aiPage.configDiff.truncated")}</p>
			) : null}
		</section>
	);
}
