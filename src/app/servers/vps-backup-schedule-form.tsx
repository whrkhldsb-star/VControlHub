"use client";

/** A VPS backup schedule and record as the section shows them, and the fields of the schedule forms. */
import { useId } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { APP_TIME_ZONE } from "@/lib/datetime/format";

import { ActionButton } from "@/components/action-button";
import { FormField } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";

export type BackupSchedule = {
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

/** Scheduled runs use the creator's permissions; a deleted or disabled creator means every run fails. */
export function scheduleOwnerActive(schedule: BackupSchedule): boolean {
	if (schedule.creator === undefined) return true;
	return Boolean(schedule.creator) && schedule.creator!.status !== "DISABLED" && !schedule.creator!.mustChangePassword;
}

export type BackupRecord = {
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

export type DeleteTarget =
	| { kind: "schedule"; id: string; name: string }
	| ({ kind: "record" } & BackupRecord)
	| null;

export const PRESET_OPTIONS = [
	"nginx-config",
	"mysql",
	"postgres",
	"docker-volumes",
	"website-files",
	"custom",
] as const;

export type ScheduleForm = {
	name: string;
	cronExpression: string;
	backupType: string;
	paths: string;
	retentionDays: string;
};

export function emptyScheduleForm(): ScheduleForm {
	return {
		name: "",
		cronExpression: "0 3 * * *",
		backupType: "nginx-config",
		paths: "",
		retentionDays: "7",
	};
}

export function scheduleFormFrom(schedule: BackupSchedule): ScheduleForm {
	return {
		name: schedule.name,
		cronExpression: schedule.cronExpression,
		backupType: schedule.backupType,
		paths: (schedule.paths ?? []).join("\n"),
		retentionDays: schedule.retentionDays ? String(schedule.retentionDays) : "",
	};
}

export function splitPaths(value: string): string[] {
	return value.split("\n").map((path) => path.trim()).filter(Boolean);
}

export function formatDuration(ms: string | null): string {
	if (!ms) return "—";
	const n = Number(ms);
	if (isNaN(n)) return ms;
	if (n < 1000) return `${n}ms`;
	if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
	return `${(n / 60_000).toFixed(1)}min`;
}

/** Fields shared by the create and edit schedule forms. */
export function ScheduleFormFields({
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
	const days = Number(form.retentionDays);
	const validRetention = !form.retentionDays || (Number.isInteger(days) && days >= 1 && days <= 365);
	const set = (field: keyof ScheduleForm) =>
		(event: { target: { value: string } }) => onChange({ ...form, [field]: event.target.value });
	return (
		<fieldset className="contents" disabled={submitting}>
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
						aria-invalid={!validRetention}
						value={form.retentionDays}
						onChange={set("retentionDays")}
						data-input
						className={`w-32 ${UI_INPUT}`}
					/>
				</FormField>
				<ActionButton size="sm" type="button" onClick={onSubmit} disabled={!form.name.trim() || !validRetention || submitting}>
					{submitting ? t("common.submitting") : submitLabel}
				</ActionButton>
			</div>
			{form.retentionDays && <p className="text-xs text-[var(--text-muted)]">{t("backupsPage.schedule.vpsRetentionHint")}</p>}
		</fieldset>
	);
}
