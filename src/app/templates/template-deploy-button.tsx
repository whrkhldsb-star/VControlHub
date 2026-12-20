"use client";

import { useId, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { renderCommand } from "@/lib/command-template/render";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

import { ServerTargetPicker, type ServerTarget } from "@/app/servers/server-target-picker";
import type { Template } from "./template-types";

export function DeployButton({
	template,
	canReadServers = true,
	onDeploy,
	loading,
}: {
	template: Template;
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
	const [selected, setSelected] = useState<ServerTarget[]>([]);
	const [enabledCount, setEnabledCount] = useState<number | null>(null);
	function close() {
		setOpen(false);
		setSelected([]);
		setEnabledCount(null);
	}

	if (!open) {
		return (
			<ActionButton size="sm" type="button" variant="outline" onClick={() => setOpen(true)}>
				{t("templatesPage.action.deploy")}
			</ActionButton>
		);
	}

	// What will run, with the values typed so far: a placeholder still unfilled stays visible as {{name}}.
	const preview = template.bodyHidden ? null : renderCommand(template.command, vars);
	const rollbackPreview = template.bodyHidden || !template.rollbackCommand ? null : renderCommand(template.rollbackCommand, vars);

	return (
		<div data-template-deploy="" className="w-full min-w-0 space-y-2.5">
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
			) : enabledCount === 0 ? (
				<p className="text-xs text-[var(--text-muted)]">{t("templatesPage.deploy.noServers")}</p>
			) : (
				<ServerTargetPicker kind="deployment" selected={selected} onChange={setSelected} onEnabledCount={setEnabledCount} />
			)}
			<div className="flex gap-2">
				<ActionButton size="sm"
					type="button"
					// Sent: the panel folds away, so that a second press does not send it again.
					onClick={() => { void onDeploy(template, selected.map(row => row.id), vars).then((accepted) => { if (accepted) close(); }); }}
					disabled={loading || !canReadServers || !selected.length || enabledCount === 0}>
					{loading ? t("templatesPage.action.submitting") : t("templatesPage.action.submit")}
				</ActionButton>
				<ActionButton size="sm"
					type="button"
					variant="secondary"
					onClick={close}>
					{t("templatesPage.action.cancel")}
				</ActionButton>
			</div>
		</div>
	);
}
