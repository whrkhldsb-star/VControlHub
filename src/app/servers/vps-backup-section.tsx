"use client";
import { Download, Loader2, Pencil, Play, Plus, RefreshCw, Trash2, X } from "@/components/icons";

import { useCallback, useId, useEffect, useRef, useState } from "react";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatBytes } from "@/lib/format/bytes";
import { APP_TIME_ZONE, formatDateTime } from "@/lib/datetime/format";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CountBadge } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { FormField, IconButton, InlineLoading, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { getErrorMessage } from "@/lib/http/error-message";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
type BackupSchedule = {
	id: string;
	name: string;
	cronExpression: string;
	backupType: string;
	status: string;
	paths?: string[];
	retentionDays: number | null;
	lastRunAt: string | null;
	nextRunAt: string | null;
	/** Null once the creator was deleted; runs then fail until someone claims the schedule. */
	creator?: { status: string; mustChangePassword: boolean } | null;
};

/** Scheduled runs use the creator's permissions; a deleted or disabled creator means every run fails (A9-05). */
function scheduleOwnerActive(schedule: BackupSchedule): boolean {
	if (schedule.creator === undefined) return true;
	return Boolean(schedule.creator) && schedule.creator!.status !== "DISABLED" && !schedule.creator!.mustChangePassword;
}

type BackupRecord = {
	id: string;
	backupType: string;
	status: string;
	fileSize: string | null;
	localPath: string | null;
	offsiteKey: string | null;
	errorMessage: string | null;
	createdAt: string;
	durationMs: string | null;
};

type DeleteTarget =
	| { kind: "schedule"; id: string; name: string }
	| { kind: "record"; id: string }
	| null;

const PRESET_OPTIONS = [
	"nginx-config",
	"mysql",
	"postgres",
	"docker-volumes",
	"website-files",
	"custom",
] as const;

type ScheduleForm = {
	name: string;
	cronExpression: string;
	backupType: string;
	paths: string;
	retentionDays: string;
};

function emptyScheduleForm(): ScheduleForm {
	return {
		name: "",
		cronExpression: "0 3 * * *",
		backupType: "nginx-config",
		paths: "",
		retentionDays: "7",
	};
}

function scheduleFormFrom(schedule: BackupSchedule): ScheduleForm {
	return {
		name: schedule.name,
		cronExpression: schedule.cronExpression,
		backupType: schedule.backupType,
		paths: (schedule.paths ?? []).join("\n"),
		retentionDays: schedule.retentionDays ? String(schedule.retentionDays) : "",
	};
}

function splitPaths(value: string): string[] {
	return value.split("\n").map((path) => path.trim()).filter(Boolean);
}

function formatDuration(ms: string | null): string {
	if (!ms) return "—";
	const n = Number(ms);
	if (isNaN(n)) return ms;
	if (n < 1000) return `${n}ms`;
	if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
	return `${(n / 60_000).toFixed(1)}min`;
}

/** Fields shared by the create and edit schedule forms. */
function ScheduleFormFields({
	form,
	onChange,
	presetLabel,
	submitLabel,
	submitting,
	onSubmit,
}: {
	form: ScheduleForm;
	onChange: (form: ScheduleForm) => void;
	presetLabel: (type: string) => string;
	submitLabel: string;
	submitting: boolean;
	onSubmit: () => void;
}) {
	const { t } = useI18n();
	const id = useId();
	const set = (field: keyof ScheduleForm) =>
		(event: { target: { value: string } }) => onChange({ ...form, [field]: event.target.value });
	return (
		<>
			<FormField label={t("vpsBackup.scheduleName")} htmlFor={`${id}-scheduleName`}>
				<input id={`${id}-scheduleName`}
					type="text"
					placeholder={t("vpsBackup.scheduleName")}
					aria-label={t("vpsBackup.scheduleName")}
					value={form.name}
					onChange={set("name")}
					data-input
					className={UI_INPUT}
				/>
			</FormField>
			<div className="grid grid-cols-2 gap-2">
				<FormField label={t("vpsBackup.backupType")} htmlFor={`${id}-backupType`}>
					<select id={`${id}-backupType`}
						value={form.backupType}
						aria-label={t("vpsBackup.backupType")}
						onChange={set("backupType")}
						data-input
						className={UI_INPUT}
					>
						{PRESET_OPTIONS.map((preset) => <option key={preset} value={preset}>{presetLabel(preset)}</option>)}
					</select>
				</FormField>
				<FormField label={t("vpsBackup.cronExpression")} htmlFor={`${id}-cronExpression`}>
					<input id={`${id}-cronExpression`}
						type="text"
						placeholder="0 3 * * *"
						aria-label={t("vpsBackup.cronExpression")}
						value={form.cronExpression}
						onChange={set("cronExpression")}
						data-input
						className={UI_INPUT}
					/>
				</FormField>
			</div>
			<p className="text-xs text-[var(--text-muted)]">{t("vpsBackup.timezone", { timezone: APP_TIME_ZONE })}</p>
			{form.backupType === "custom" ? (
				<FormField label={t("vpsBackup.pathsPlaceholder")} htmlFor={`${id}-pathsPlaceholder`}>
					<textarea id={`${id}-pathsPlaceholder`}
						placeholder={t("vpsBackup.pathsPlaceholder")}
						aria-label={t("vpsBackup.pathsPlaceholder")}
						value={form.paths}
						onChange={set("paths")}
						rows={2}
						data-input
						className={UI_INPUT}
					/>
				</FormField>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				<FormField label={t("vpsBackup.retentionDays")} htmlFor={`${id}-retentionDays`}>
					<input id={`${id}-retentionDays`}
						type="number"
						min={1}
						max={365}
						placeholder={t("vpsBackup.retentionDays")}
						aria-label={t("vpsBackup.retentionDays")}
						value={form.retentionDays}
						onChange={set("retentionDays")}
						data-input
						className={`w-32 ${UI_INPUT}`}
					/>
				</FormField>
				<ActionButton size="sm" type="button" onClick={onSubmit} disabled={!form.name.trim() || submitting}>
					{submitting ? t("common.submitting") : submitLabel}
				</ActionButton>
			</div>
		</>
	);
}

export function VpsBackupSection({
	serverId,
	canManage,
}: {
	serverId: string;
	canManage: boolean;
}) {
	const { t, locale } = useI18n();
	const [schedules, setSchedules] = useState<BackupSchedule[]>([]);
	const [records, setRecords] = useState<BackupRecord[]>([]);
	const [canDownload, setCanDownload] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [triggering, setTriggering] = useState<string | null>(null);
	const [retrying, setRetrying] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [showCreate, setShowCreate] = useState(false);
	const manualId = useId();
	const [manualPaths, setManualPaths] = useState("");
	const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
	const [editForm, setEditForm] = useState<ScheduleForm>(emptyScheduleForm);
	const [savingScheduleId, setSavingScheduleId] = useState<string | null>(null);

	// Create form state
	const [createForm, setCreateForm] = useState<ScheduleForm>(emptyScheduleForm);
	const { requestDiscard, discardDialog } = useUnsavedChangesGuard({
		dirty: showCreate && JSON.stringify(createForm) !== JSON.stringify(emptyScheduleForm()),
		onDiscard: () => { setShowCreate(false); setCreateForm(emptyScheduleForm()); },
	});

	const fetchAbortRef = useRef<AbortController | null>(null);
	const fetchAll = useCallback(async () => {
		fetchAbortRef.current?.abort();
		const controller = new AbortController();
		fetchAbortRef.current = controller;
		try {
			const [schedData, recData] = await Promise.all([
				csrfFetch<{ schedules?: BackupSchedule[] }>(`/api/servers/${serverId}/vps-backup/schedules`, { signal: controller.signal }),
				csrfFetch<{ records?: BackupRecord[]; canDownload: boolean }>(`/api/servers/${serverId}/vps-backup/records`, { signal: controller.signal }),
			]);
			if (controller.signal.aborted) return;
			setSchedules(schedData.schedules ?? []);
			setRecords(recData.records ?? []);
			setCanDownload(recData.canDownload === true);
		} catch (err) {
			if (controller.signal.aborted) return;
			setError(getErrorMessage(err, t("vpsBackup.error.unknown")));
		} finally {
			if (!controller.signal.aborted) setLoading(false);
		}
		}, [serverId, t]);

	useEffect(() => {
		// Initial data fetch — setState happens inside async callback, not synchronously
		// eslint-disable-next-line react-hooks/set-state-in-effect
		void fetchAll();
		return () => {
			fetchAbortRef.current?.abort();
		};
	}, [fetchAll]);

	// Backups run asynchronously in the worker (up to ~10 min). Without polling
	// the user stares at a PENDING/RUNNING row and never sees it flip to
	// COMPLETED/FAILED (nor the error message) unless they manually refresh.
	// Poll every 5s while any record is in flight, and stop once all settle.
	const hasInFlight = records.some(
		(r) => r.status === "PENDING" || r.status === "RUNNING",
	);
	useVisibilityInterval(() => { void fetchAll(); }, hasInFlight ? 5000 : null);

	const handleTrigger = async (backupType: string) => {
		setTriggering(backupType);
		setError(null);
		try {
			// Plain requests from here on: a refusal is thrown with its sentence. Read by hand in raw mode, these
			// four showed the `error` field of the answer, which for a missing permission is the word "Forbidden".
			await csrfFetch(`/api/servers/${serverId}/vps-backup/records`, {
				method: "POST",
				body: JSON.stringify({
					backupType,
					...(backupType === "custom"
						? { paths: splitPaths(manualPaths) }
						: {}),
				}),
			});
			await fetchAll();
		} catch (err) {
			setError(getErrorMessage(err, t("vpsBackup.error.trigger")));
		} finally {
			setTriggering(null);
		}
	};

	const handleRetry = async (recordId: string) => {
		if (retrying) return;
		setRetrying(recordId);
		setError(null);
		try {
			await csrfFetch(`/api/servers/${serverId}/vps-backup/records/${recordId}/retry`, { method: "POST" });
			await fetchAll();
		} catch (err) {
			setError(getErrorMessage(err, t("vpsBackup.error.trigger")));
		} finally {
			setRetrying(null);
		}
	};

	const handleCreate = async () => {
		if (creating) return;
		setCreating(true);
		setError(null);
		try {
			await csrfFetch(`/api/servers/${serverId}/vps-backup/schedules`, {
				method: "POST",
				body: JSON.stringify({
					name: createForm.name,
					cronExpression: createForm.cronExpression,
					backupType: createForm.backupType,
					paths: createForm.paths ? splitPaths(createForm.paths) : undefined,
					retentionDays: createForm.retentionDays
						? parseInt(createForm.retentionDays)
						: undefined,
				}),
			});
			setShowCreate(false);
			setCreateForm(emptyScheduleForm());
			await fetchAll();
		} catch (err) {
			setError(getErrorMessage(err, t("vpsBackup.error.create")));
		} finally {
			setCreating(false);
		}
	};

	const updateSchedule = async (
		scheduleId: string,
		payload: Record<string, unknown>,
		fallback: string,
	): Promise<boolean> => {
		if (savingScheduleId) return false;
		setSavingScheduleId(scheduleId);
		setError(null);
		try {
			await csrfFetch(`/api/servers/${serverId}/vps-backup/schedules/${scheduleId}`, {
				method: "PATCH",
				body: JSON.stringify(payload),
			});
			await fetchAll();
			return true;
		} catch (err) {
			setError(getErrorMessage(err, fallback));
			return false;
		} finally {
			setSavingScheduleId(null);
		}
	};

	const saveScheduleEdit = async () => {
		if (!editingScheduleId || !editForm.name.trim()) return;
		const updated = await updateSchedule(editingScheduleId, {
			name: editForm.name.trim(),
			cronExpression: editForm.cronExpression,
			backupType: editForm.backupType,
			// Clear stale custom paths when a preset is selected.
			paths: editForm.backupType === "custom" ? splitPaths(editForm.paths) : [],
			retentionDays: editForm.retentionDays ? Number.parseInt(editForm.retentionDays, 10) : null,
		}, t("vpsBackup.error.update"));
		if (updated) setEditingScheduleId(null);
	};

	const claimSchedule = async (schedule: BackupSchedule) => {
		await updateSchedule(schedule.id, { claimOwnership: true }, t("vpsBackup.error.update"));
	};

	const toggleScheduleStatus = async (schedule: BackupSchedule) => {
		await updateSchedule(
			schedule.id,
			{ status: schedule.status === "ACTIVE" ? "PAUSED" : "ACTIVE" },
			t("vpsBackup.error.update"),
		);
	};

	// A refused deletion is shown in the dialog that asked for it, which stays open: the section's notice is
	// behind it.
	const handleDeleteSchedule = async (scheduleId: string) => {
		setDeleteError(null);
		try {
			await csrfFetch(`/api/servers/${serverId}/vps-backup/schedules/${scheduleId}`, {
				method: "DELETE",
			});
			await fetchAll();
			return true;
		} catch (err) {
			setDeleteError(getErrorMessage(err, t("vpsBackup.error.delete")));
			return false;
		}
	};

	const handleDeleteRecord = async (recordId: string) => {
		setDeleteError(null);
		try {
			await csrfFetch(`/api/servers/${serverId}/vps-backup/records/${recordId}`, {
				method: "DELETE",
			});
			await fetchAll();
			return true;
		} catch (err) {
			setDeleteError(getErrorMessage(err, t("vpsBackup.error.delete")));
			return false;
		}
	};

	const confirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		const deleted = deleteTarget.kind === "schedule"
			? await handleDeleteSchedule(deleteTarget.id)
			: await handleDeleteRecord(deleteTarget.id);
		if (deleted) setDeleteTarget(null);
		setDeleting(false);
	};

	const presetLabel = (type: string) => {
		const key = `vpsBackup.preset.${type}`;
		const label = t(key);
		return label === key ? type : label;
	};

	const scheduleStatusLabel = (status: string) =>
		status === "ACTIVE" ? t("vpsBackup.status.active") : t("vpsBackup.status.paused");

	if (loading) {
		return (
			<div data-tile className="p-3">
				<InlineLoading label={t("vpsBackup.loading")} />
			</div>
		);
	}

	return (
		<div className="space-y-3">
			{error ? <Notice tone="danger" compact action={{ label: t("common.retry"), onClick: () => { setError(null); void fetchAll(); } }} onDismiss={() => setError(null)} dismissLabel={t("common.close")}>{error}</Notice> : null}

			{/* A read-only user may inspect records and schedules, but must not be
			    offered a trigger that the server will reject. */}
			{canManage ? <div data-tile className="p-3">
				<div className="mb-2 text-sm font-medium text-[var(--text-secondary)]">
					{t("vpsBackup.manualTrigger")}
				</div>
				<div className="mb-2">
					<FormField label={t("vpsBackup.pathsPlaceholder")} htmlFor={manualId}>
					<textarea id={manualId}
						className={`${UI_INPUT} min-h-[64px] w-full text-xs`}
						placeholder={t("vpsBackup.pathsPlaceholder")}
						aria-label={t("vpsBackup.pathsPlaceholder")}
						value={manualPaths}
						onChange={(e) => setManualPaths(e.target.value)}
					/>
					</FormField>
					<p className="mt-1 text-xs text-[var(--text-muted)]">{t("vpsBackup.manualCustomPathsHint")}</p>
				</div>
				<div className="flex flex-wrap gap-2">
					{PRESET_OPTIONS.map((preset) => (
						<ActionButton size="sm" variant="secondary"
							key={preset}
							disabled={triggering !== null || (preset === "custom" && !manualPaths.trim())}
							onClick={() => handleTrigger(preset)}>
							{triggering === preset ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Play size={12} aria-hidden />}
							{presetLabel(preset)}
						</ActionButton>
					))}
				</div>
			</div> : null}

			{/* Schedules */}
			<div data-tile className="p-3">
				<div className="mb-2 flex items-center justify-between">
					<div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
						<span>{t("vpsBackup.schedules")}</span>
						<CountBadge>{schedules.length}</CountBadge>
					</div>
					{canManage ? (
						<ActionButton size="sm" variant="outline"
							onClick={() => showCreate ? requestDiscard() : setShowCreate(true)}
							aria-label={showCreate ? t("common.close") : t("vpsBackup.addSchedule")}>
							{showCreate ? <X size={16} aria-hidden /> : <Plus size={16} aria-hidden />}
							{showCreate ? t("common.cancel") : t("vpsBackup.addSchedule")}
						</ActionButton>
					) : null}
				</div>

				{showCreate ? (
					<div data-tile className="mb-3 space-y-2 p-3">
						<ScheduleFormFields
							form={createForm}
							onChange={setCreateForm}
							presetLabel={presetLabel}
							submitLabel={t("vpsBackup.create")}
							submitting={creating}
							onSubmit={handleCreate}
						/>
					</div>
				) : null}

				{schedules.length === 0 ? (
					<div className="space-y-2 py-2">
						<div className="text-xs text-[var(--text-muted)]">
							{t("vpsBackup.noSchedules")}
						</div>
						<p className="text-xs text-[var(--text-secondary)]">
							{t("vpsBackup.emptyHint")}
						</p>
						{canManage ? (
							<div className="flex flex-wrap gap-2">
								<ActionButton size="sm" variant="primary"
									onClick={() => {
										setCreateForm({
											name: t("vpsBackup.quick.nginxName"),
											cronExpression: "0 3 * * *",
											backupType: "nginx-config",
											paths: "",
											retentionDays: "7",
										});
										setShowCreate(true);
									}}>
									{t("vpsBackup.quick.nginx")}
								</ActionButton>
								<ActionButton size="sm" variant="secondary"
									onClick={() => {
										setCreateForm({
											name: t("vpsBackup.quick.websiteName"),
											cronExpression: "0 4 * * *",
											backupType: "website-files",
											paths: "",
											retentionDays: "7",
										});
										setShowCreate(true);
									}}>
									{t("vpsBackup.quick.website")}
								</ActionButton>
								<ActionButton size="sm" variant="outline"
									onClick={() => setShowCreate(true)}>
									{t("vpsBackup.addSchedule")}
								</ActionButton>
							</div>
						) : null}
					</div>
				) : (
					<div className="space-y-1.5">
						{schedules.map((s) => {
							const isEditing = editingScheduleId === s.id;
							const isSaving = savingScheduleId === s.id;
							return (
								<div key={s.id} data-tile className="px-3 py-2">
									{isEditing ? (
										<div className="space-y-2">
											<div className="flex items-center justify-between gap-2">
												<span className="text-sm font-medium text-[var(--text-primary)]">{t("vpsBackup.editSchedule", { name: s.name })}</span>
												<ActionButton size="xs" variant="ghost" type="button" onClick={() => setEditingScheduleId(null)}>
													{t("common.cancel")}
												</ActionButton>
											</div>
											<ScheduleFormFields
												form={editForm}
												onChange={setEditForm}
												presetLabel={presetLabel}
												submitLabel={t("vpsBackup.save")}
												submitting={isSaving}
												onSubmit={() => void saveScheduleEdit()}
											/>
										</div>
									) : (
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1">
												<div className="truncate text-sm text-[var(--text-primary)]">{s.name}</div>
												<div className="text-xs text-[var(--text-muted)]">
													{presetLabel(s.backupType)} · {s.cronExpression} · {scheduleStatusLabel(s.status)} · {t("vpsBackup.retention")}{t("common.colon")}{s.retentionDays ? `${s.retentionDays}d` : t("vpsBackup.retentionNone")}
												</div>
												<div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-[var(--text-muted)]">
													<span>{t("vpsBackup.lastRun", { time: formatDateTime(s.lastRunAt, locale) })}</span>
													<span>{t("vpsBackup.nextRun", { time: s.status === "ACTIVE" ? formatDateTime(s.nextRunAt, locale) : t("vpsBackup.noNextRun") })}</span>
												</div>
												{!scheduleOwnerActive(s) && (
													<p className="mt-1 text-xs text-[var(--warning)]">
														{t("vpsBackup.ownerInvalid")}
														{canManage && (
															<button type="button" className="ml-2 underline underline-offset-2" disabled={isSaving} onClick={() => void claimSchedule(s)}>
																{t("vpsBackup.claimOwner")}
															</button>
														)}
													</p>
												)}
											</div>
											{canManage ? (
												<div className="flex shrink-0 items-center gap-1">
													<IconButton
														label={t("vpsBackup.editSchedule", { name: s.name })}
														onClick={() => { setEditForm(scheduleFormFrom(s)); setEditingScheduleId(s.id); }}
														className="h-8 w-8 text-xs"
													><Pencil size={14} aria-hidden /></IconButton>
													<ActionButton size="sm"
														type="button"
														variant={s.status === "ACTIVE" ? "outline" : "success"}
														onClick={() => void toggleScheduleStatus(s)}
														disabled={isSaving}>
														{s.status === "ACTIVE" ? t("vpsBackup.pause") : t("vpsBackup.resume")}
													</ActionButton>
													<IconButton label={t("vpsBackup.deleteSchedule", { name: s.name })} tone="danger" onClick={() => { setDeleteError(null); setDeleteTarget({ kind: "schedule", id: s.id, name: s.name }); }} className="h-8 w-8 text-xs"><Trash2 size={16} aria-hidden /></IconButton>
												</div>
											) : null}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>

			{/* Records */}
			<div data-tile className="p-3">
				<div className="mb-2 flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
					<span>{t("vpsBackup.records")}</span>
					<CountBadge>{records.length}</CountBadge>
				</div>
				{records.length === 0 ? (
					<div className="py-2 text-xs text-[var(--text-muted)]">
						{t("vpsBackup.noRecords")}
					</div>
				) : (
					<div className="max-h-64 space-y-1.5 overflow-y-auto">
						{records.map((r) => (
							<div
								key={r.id}
							 data-tile className="flex items-start justify-between px-3 py-2"
							>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										<span className="text-sm text-[var(--text-primary)]">
											{presetLabel(r.backupType)}
										</span>
										<StatusBadge tone={r.status === "COMPLETED" ? "success" : r.status === "FAILED" ? "danger" : "warning"}>{getDomainStatusLabel(t, r.status)}</StatusBadge>
									</div>
									<div className="mt-0.5 text-xs text-[var(--text-muted)]">
										{formatDateTime(r.createdAt, locale)}
										{" · "}
										{formatBytes(r.fileSize)}
										{" · "}
										{formatDuration(r.durationMs)}
										{r.offsiteKey ? ` · ${t("vpsBackup.offsiteShort")}` : ""}
									</div>
									{r.errorMessage ? (
										// The whole reason: it was one cut line. It wraps, and scrolls in place when it is long.
										<div className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-[var(--danger)]/80">
											{r.errorMessage}
										</div>
									) : null}
								</div>
								<div className="ml-2 flex shrink-0 items-center gap-1.5">
									{canDownload && r.status === "COMPLETED" && (r.localPath || r.offsiteKey) ? (
										<a
											href={`/api/servers/${serverId}/vps-backup/records/${r.id}/download`}
											aria-label={t("vpsBackup.downloadRecord")}
											title={t("vpsBackup.downloadRecord")}
											className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
										>
											<Download size={16} aria-hidden />
										</a>
									) : null}
									{canManage && r.status === "FAILED" ? (
										<IconButton
											label={t("vpsBackup.retryRecord")}
											onClick={() => handleRetry(r.id)}
											disabled={retrying === r.id}
											className="h-8 w-8 text-xs"
										>
											<RefreshCw size={16} aria-hidden />
										</IconButton>
									) : null}
									{canManage ? (
										<IconButton label={t("vpsBackup.deleteRecord")} tone="danger" onClick={() => { setDeleteError(null); setDeleteTarget({ kind: "record", id: r.id }); }} className="h-8 w-8 text-xs"><Trash2 size={16} aria-hidden /></IconButton>
									) : null}
								</div>
							</div>
						))}
					</div>
				)}
			</div>
			{discardDialog}
			<ConfirmDialog
				open={deleteTarget !== null}
				title={deleteTarget?.kind === "schedule" ? t("vpsBackup.deleteScheduleTitle") : t("vpsBackup.deleteRecord")}
				description={deleteTarget?.kind === "schedule" ? t("vpsBackup.deleteScheduleConfirm", { name: deleteTarget.name }) : t("vpsBackup.deleteRecordConfirm")}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("vpsBackup.confirmDelete")}
				busy={deleting}
				error={deleteError}
				onCancel={() => { if (!deleting) setDeleteTarget(null); }}
				onConfirm={() => void confirmDelete()}
				closeOnBackdrop={false}
			/>
		</div>
	);
}
