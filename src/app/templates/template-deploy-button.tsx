"use client";

import { useId, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { renderCommand } from "@/lib/command-template/render";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import type { ServerOption, Template } from "./template-types";

/** Beyond this many servers the targets get a filter: a long row of checkboxes was the only way to pick them. */
const SERVER_FILTER_THRESHOLD = 8;

export function DeployButton({
	template,
	servers,
	canReadServers = true,
	onDeploy,
	loading,
}: {
	template: Template;
	servers: ServerOption[];
	/** Without server:read there is no list of targets: said as such, not as "no servers". */
	canReadServers?: boolean;
	/** Resolves to whether the deployment was accepted. */
	onDeploy: (t: Template, s: string[], v: Record<string, string>) => Promise<boolean>;
	loading: boolean;
}) {
	const { t } = useI18n();
	const deployFormId = useId();
	const [open, setOpen] = useState(false);
	const [vars, setVars] = useState<Record<string, string>>({});
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const [serverFilter, setServerFilter] = useState("");

	if (!open) {
		return (
			<ActionButton size="sm" type="button" variant="outline" onClick={() => setOpen(true)}>
				{t("templatesPage.action.deploy")}
			</ActionButton>
		);
	}

	const enabledServers = servers.filter((s) => s.enabled);
	const needle = serverFilter.trim().toLowerCase();
	const listedServers = needle ? enabledServers.filter((s) => s.name.toLowerCase().includes(needle)) : enabledServers;
	// What will run, with the values typed so far: a placeholder still unfilled stays visible as {{name}}.
	const preview = template.bodyHidden ? null : renderCommand(template.command, vars);
	const rollbackPreview = template.bodyHidden || !template.rollbackCommand ? null : renderCommand(template.rollbackCommand, vars);

	return (
		<div className="w-full space-y-2.5">
			{template.variables.map((v) => {
				const variableInputId = `${deployFormId}-${v}`;
				const variableLabel = t("templatesPage.variable", { name: v });
				return (
					<div key={v} className="flex items-center gap-2">
						<label
							htmlFor={variableInputId}
							className="ui-label w-24 shrink-0 font-mono text-[var(--warning)]"
						>
							{variableLabel}
						</label>
						<input
							id={variableInputId}
							value={vars[v] ?? ""}
							onChange={(e) => setVars((prev) => ({ ...prev, [v]: e.target.value }))}
							placeholder={`{{${v}}}`}
							className={cn(UI_INPUT, "flex-1 py-1 font-mono text-xs")}
						/>
					</div>
				);
			})}
			<section aria-label={t("templatesPage.deploy.preview")} className="space-y-1">
				<p className="ui-label">{t("templatesPage.deploy.preview")}</p>
				{preview === null ? (
					<p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.previewHidden")}</p>
				) : (
					<pre data-inset="" data-testid="template-deploy-preview" className="max-h-32 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-secondary)]">{preview}</pre>
				)}
				{rollbackPreview !== null ? (
					<>
						<p className="ui-label">{t("templatesPage.deploy.previewRollback")}</p>
						<pre data-inset="" className="max-h-24 overflow-auto whitespace-pre-wrap break-all p-2 font-mono text-xs text-[var(--text-secondary)]">{rollbackPreview}</pre>
					</>
				) : null}
			</section>
			{!canReadServers ? (
				// A missing permission is not an empty fleet: say which, so the reader knows whom to ask.
				<p className="text-xs text-[var(--text-muted)]" data-testid="template-deploy-no-permission">{t("templatesPage.deploy.noServerPermission")}</p>
			) : enabledServers.length === 0 ? (
				// A disabled button over an empty row of targets said nothing.
				<p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.noServers")}</p>
			) : (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						{enabledServers.length > SERVER_FILTER_THRESHOLD ? (
							<input
								type="search"
								value={serverFilter}
								onChange={(e) => setServerFilter(e.target.value)}
								aria-label={t("templatesPage.deploy.serverFilter")}
								placeholder={t("templatesPage.deploy.serverFilter")}
								className={cn(UI_INPUT, "w-full py-1 text-xs sm:w-48")}
							/>
						) : null}
						<ActionButton size="sm" type="button" variant="ghost"
							disabled={listedServers.length === 0}
							onClick={() => setSelectedIds((prev) => new Set([...prev, ...listedServers.map((s) => s.id)]))}>
							{t("templatesPage.deploy.selectAll")}
						</ActionButton>
						<ActionButton size="sm" type="button" variant="ghost"
							disabled={selectedIds.size === 0}
							onClick={() => setSelectedIds(new Set())}>
							{t("templatesPage.deploy.clearSelection")}
						</ActionButton>
						<span className="text-xs text-[var(--text-muted)]" aria-live="polite">{t("templatesPage.deploy.selectedCount", { count: selectedIds.size })}</span>
					</div>
					{listedServers.length === 0 ? (
						<p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.noServerMatch")}</p>
					) : (
						<div className="flex max-h-48 flex-wrap gap-1 overflow-y-auto">
							{listedServers.map((s) => (
								<label
									key={s.id}
									data-tile=""
									data-selected={selectedIds.has(s.id) ? "" : undefined}
									className="flex cursor-pointer items-center gap-1.5 px-2 py-1 text-xs text-[var(--text-secondary)] transition"
								>
									<input
										type="checkbox"
										checked={selectedIds.has(s.id)}
										onChange={() => {
											setSelectedIds((prev) => {
												const n = new Set(prev);
												if (n.has(s.id)) n.delete(s.id);
												else n.add(s.id);
												return n;
											});
										}}
										className="accent-[var(--color-action)]"
									/>
									{s.name}
								</label>
							))}
						</div>
					)}
				</div>
			)}
			<div className="flex gap-2">
				<ActionButton size="sm"
					type="button"
					// Sent: the panel folds away, so that a second press does not send it again.
					onClick={() => { void onDeploy(template, [...selectedIds], vars).then((accepted) => { if (accepted) setOpen(false); }); }}
					disabled={loading || selectedIds.size === 0}>
					{loading ? t("templatesPage.action.submitting") : t("templatesPage.action.submit")}
				</ActionButton>
				<ActionButton size="sm"
					type="button"
					variant="secondary"
					onClick={() => setOpen(false)}>
					{t("templatesPage.action.cancel")}
				</ActionButton>
			</div>
		</div>
	);
}
