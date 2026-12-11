"use client";

import { useCallback, useEffect, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Plus } from "@/components/icons";
import { EmptyState, ListPanel, ListRow } from "@/components/page-shell";
import { Dialog } from "@/components/ui/dialog";
import { Badge, FormField, FormGrid, Notice } from "@/components/ui-primitives";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { CUSTOMER_PERMISSIONS, identityTemplateName } from "@/lib/auth/identity-templates";
import { groupPermissionsByDomain, permissionLabelKey } from "@/lib/auth/permission-labels";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";

type IdentityTemplate = {
	id: string;
	name: string;
	description: string | null;
	permissions: string[];
	isBuiltin: boolean;
	_count: { members: number };
};

/** `members`: the accounts a saved change reaches at once (0 for a new template). */
type Draft = { id: string | null; name: string; description: string; permissions: string[]; readOnly: boolean; members: number };

const PERMISSION_GROUPS = groupPermissionsByDomain(CUSTOMER_PERMISSIONS);

/** The same permissions, in any order. */
function samePermissions(a: string[], b: string[]): boolean {
	return a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
}

/** A changed draft, against the template it was opened from. */
export function identityDraftDirty(draft: Draft | null, initial: Draft | null): boolean {
	if (!draft || !initial || draft.readOnly) return false;
	return draft.name !== initial.name || draft.description !== initial.description || !samePermissions(draft.permissions, initial.permissions);
}

/** Tick every permission of a group, or clear them all when every one is ticked already. */
export function toggleGroupPermissions(current: string[], group: readonly string[]): string[] {
	const allOn = group.every((permission) => current.includes(permission));
	return allOn
		? current.filter((permission) => !group.includes(permission))
		: [...current, ...group.filter((permission) => !current.includes(permission))];
}

export function IdentityTemplatesSection() {
	const { t } = useI18n();
	const [templates, setTemplates] = useState<IdentityTemplate[] | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	// What the dialog opened with: unsaved input is measured against it.
	const [initialDraft, setInitialDraft] = useState<Draft | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Deleting a template is irreversible; ask first, like the customer delete does (A1-05).
	const [pendingDelete, setPendingDelete] = useState<IdentityTemplate | null>(null);
	// Saving a template in use changes what every account on it may do, at once: said and asked first.
	const [confirmingSave, setConfirmingSave] = useState(false);

	const load = useCallback(async () => {
		try {
			setTemplates((await csrfFetch<{ templates: IdentityTemplate[] }>("/api/identity-templates")).templates);
		} catch (err) {
			setError(getErrorMessage(err, t("identityTemplatesPage.error.load")));
			setTemplates([]);
		}
	}, [t]);

	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- state lands in the async callback
		void load();
	}, [load]);

	const closeDraft = useCallback(() => {
		setDraft(null);
		setInitialDraft(null);
		setConfirmingSave(false);
	}, []);
	const dirty = identityDraftDirty(draft, initialDraft);
	const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: closeDraft });
	const requestClose = () => {
		if (busy) return;
		requestDiscard();
	};

	const open = (template: IdentityTemplate | null) => {
		setError(null);
		const opened: Draft = template
			? { id: template.id, name: identityTemplateName(template, t), description: template.description ?? "", permissions: template.permissions, readOnly: template.isBuiltin, members: template._count.members }
			: { id: null, name: "", description: "", permissions: [], readOnly: false, members: 0 };
		setDraft(opened);
		setInitialDraft(opened);
	};

	async function save() {
		if (!draft || draft.readOnly) return;
		setBusy(true);
		setError(null);
		try {
			await csrfFetch(draft.id ? `/api/identity-templates/${encodeURIComponent(draft.id)}` : "/api/identity-templates", {
				method: draft.id ? "PATCH" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: draft.name, description: draft.description || null, permissions: draft.permissions }),
			});
			closeDraft();
			await load();
		} catch (err) {
			setConfirmingSave(false);
			setError(getErrorMessage(err, t("identityTemplatesPage.error.save")));
		} finally {
			setBusy(false);
		}
	}

	/** A template accounts use changes them as soon as it is saved: ask first, saying how many. */
	const requestSave = () => {
		if (!draft || draft.readOnly) return;
		if (draft.id && draft.members > 0) {
			setConfirmingSave(true);
			return;
		}
		void save();
	};

	async function remove(template: IdentityTemplate) {
		setBusy(true);
		setError(null);
		try {
			await csrfFetch(`/api/identity-templates/${encodeURIComponent(template.id)}`, { method: "DELETE" });
			setPendingDelete(null);
			await load();
		} catch (err) {
			setError(getErrorMessage(err, t("identityTemplatesPage.error.delete")));
		} finally {
			setBusy(false);
		}
	}

	const toggle = (permission: string) => setDraft((current) => current && {
		...current,
		permissions: current.permissions.includes(permission)
			? current.permissions.filter((item) => item !== permission)
			: [...current.permissions, permission],
	});

	const builtins = (templates ?? []).filter((template) => template.isBuiltin);

	return (
		<>
			{/* A dialog that is open shows its own failure; here it would sit behind it. */}
			{error && !draft && !pendingDelete && <Notice tone="danger">{error}</Notice>}
			<ListPanel
				title={t("identityTemplatesPage.title")}
				description={t("identityTemplatesPage.description")}
				count={templates === null ? "…" : templates.length}
				actions={<ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={() => open(null)}>{t("identityTemplatesPage.create")}</ActionButton>}
				empty={templates !== null && templates.length === 0 ? <EmptyState title={t("identityTemplatesPage.empty")} text={t("identityTemplatesPage.emptyHint")} /> : undefined}
			>
				{(templates ?? []).map((template) => (
					<ListRow key={template.id} className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
						<div className="min-w-0">
							<div className="flex flex-wrap items-center gap-2">
								<span className="font-medium text-[var(--text-primary)]">{identityTemplateName(template, t)}</span>
								{template.isBuiltin && <Badge tone="neutral">{t("identityTemplatesPage.builtin")}</Badge>}
							</div>
							<p className="mt-1 text-xs text-[var(--text-muted)]">
								{t("identityTemplatesPage.summary", { permissions: template.permissions.length, members: template._count.members })}
							</p>
						</div>
						<div className="flex shrink-0 gap-2">
							<ActionButton size="sm" variant="outline" onClick={() => open(template)}>
								{template.isBuiltin ? t("identityTemplatesPage.view") : t("identityTemplatesPage.edit")}
							</ActionButton>
							{!template.isBuiltin && (
								<ActionButton size="sm" variant="danger" disabled={busy || template._count.members > 0} onClick={() => { setError(null); setPendingDelete(template); }}
									title={template._count.members > 0 ? t("identityTemplatesPage.inUse") : undefined}>
									{t("identityTemplatesPage.delete")}
								</ActionButton>
							)}
						</div>
					</ListRow>
				))}
			</ListPanel>

			<ConfirmDialog
				open={pendingDelete !== null}
				title={t("identityTemplatesPage.deleteConfirmTitle")}
				description={pendingDelete ? t("identityTemplatesPage.deleteConfirmDesc", { name: identityTemplateName(pendingDelete, t) }) : null}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("identityTemplatesPage.delete")}
				busy={busy}
				error={pendingDelete && error ? error : undefined}
				closeOnBackdrop={false}
				onCancel={() => { setError(null); setPendingDelete(null); }}
				onConfirm={() => { if (pendingDelete) void remove(pendingDelete); }}
			/>

			{draft && (
				<Dialog
					open
					size="lg"
					onClose={requestClose}
					// A matrix of checkboxes: a stray click beside the dialog must not throw the ticks away.
					closeOnBackdrop={false}
					busy={busy}
					title={draft.id ? draft.name : t("identityTemplatesPage.create")}
					description={draft.readOnly ? t("identityTemplatesPage.builtinReadOnly") : undefined}
					closeLabel={t("common.close")}
					footer={<>
						<ActionButton variant="secondary" onClick={requestClose}>{draft.readOnly ? t("common.close") : t("common.cancel")}</ActionButton>
						{!draft.readOnly && (
							<ActionButton variant="primary" onClick={requestSave} loading={busy} disabled={busy || !draft.name.trim() || draft.permissions.length === 0}>
								{t("identityTemplatesPage.save")}
							</ActionButton>
						)}
					</>}
				>
					<div className="space-y-4">
						{error && <Notice tone="danger" compact>{error}</Notice>}
						{!draft.readOnly && draft.id && draft.members > 0 ? (
							<Notice tone="warning" compact>{t("identityTemplatesPage.affectsMembers", { members: draft.members })}</Notice>
						) : null}
						{!draft.readOnly && (
							<FormGrid>
								<FormField label={t("identityTemplatesPage.field.name")} htmlFor="identity-template-name">
									<input id="identity-template-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={UI_INPUT} maxLength={120} />
								</FormField>
								<FormField label={t("identityTemplatesPage.field.description")} htmlFor="identity-template-description">
									<input id="identity-template-description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} className={UI_INPUT} maxLength={300} />
								</FormField>
							</FormGrid>
						)}
						{!draft.readOnly && builtins.length > 0 ? (
							// A new combination usually starts from one of the built-in ones, then loses or gains a few.
							<FormField label={t("identityTemplatesPage.cloneFrom")} htmlFor="identity-template-clone">
								<select
									id="identity-template-clone"
									value=""
									onChange={(e) => {
										const source = builtins.find((template) => template.id === e.target.value);
										if (source) setDraft({ ...draft, permissions: source.permissions.filter((permission) => (CUSTOMER_PERMISSIONS as string[]).includes(permission)) });
									}}
									className={UI_INPUT}
								>
									<option value="">{t("identityTemplatesPage.cloneFromPlaceholder")}</option>
									{builtins.map((template) => <option key={template.id} value={template.id}>{identityTemplateName(template, t)}</option>)}
								</select>
							</FormField>
						) : null}
						{PERMISSION_GROUPS.map((group) => {
							const allOn = group.permissions.every((permission) => draft.permissions.includes(permission));
							const groupLabel = t(group.labelKey);
							return (
								<fieldset key={group.domain} className="min-w-0">
									<legend className="mb-2 flex w-full flex-wrap items-center justify-between gap-2">
										<span className="ui-label">{groupLabel}</span>
										{!draft.readOnly ? (
											<ActionButton
												size="xs"
												variant="ghost"
												aria-pressed={allOn}
												aria-label={t(allOn ? "identityTemplatesPage.clearGroupNamed" : "identityTemplatesPage.selectGroupNamed", { group: groupLabel })}
												onClick={() => setDraft({ ...draft, permissions: toggleGroupPermissions(draft.permissions, group.permissions) })}
											>
												{allOn ? t("identityTemplatesPage.clearGroup") : t("identityTemplatesPage.selectGroup")}
											</ActionButton>
										) : null}
									</legend>
									<div className="grid gap-2 sm:grid-cols-2">
										{group.permissions.map((permission) => (
											<label key={permission} className="flex items-start gap-2 text-sm text-[var(--text-secondary)]" title={permission}>
												<input type="checkbox" className="mt-1" checked={draft.permissions.includes(permission)} disabled={draft.readOnly} onChange={() => toggle(permission)} />
												<span>{t(permissionLabelKey(permission))}</span>
											</label>
										))}
									</div>
								</fieldset>
							);
						})}
					</div>
					<ConfirmDialog
						open={confirmingSave}
						title={t("identityTemplatesPage.saveConfirmTitle")}
						description={t("identityTemplatesPage.saveConfirmDesc", { name: draft.name, members: draft.members })}
						cancelLabel={t("common.cancel")}
						confirmLabel={t("identityTemplatesPage.saveConfirmAction")}
						busy={busy}
						closeOnBackdrop={false}
						onCancel={() => { if (!busy) setConfirmingSave(false); }}
						onConfirm={() => void save()}
					/>
					{discardDialog}
				</Dialog>
			)}
		</>
	);
}
