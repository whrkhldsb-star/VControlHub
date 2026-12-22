import type { PlaybookRunDto } from "@/lib/playbook/run-dto";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";

export type TriggerType = "cron" | "metric" | "manual";
export type StepType = "run_command" | "send_notification" | "call_webhook";

export type ServerOption = {
	operatingSystem?: string;
	id: string;
	name: string;
	host: string;
	enabled: boolean;
};

export type SerializedStep = {
	id: string;
	name: string;
	type: StepType;
	config: Record<string, unknown>;
	retry: number;
	timeoutSec: number;
};

export type SerializedPlaybook = {
	id: string;
	name: string;
	description: string | null;
	triggerType: TriggerType;
	triggerConfig: Record<string, unknown>;
	steps: SerializedStep[];
	chainRetry: number;
	enabled: boolean;
	nextRunAt: string | null;
	lastTriggeredAt: string | null;
	/** False when the creator was deleted/disabled: scheduled runs fail until someone claims it. */
	ownerActive: boolean;
	createdAt: string;
};

/** What the history shows of a step's receipt: `summaryCode` is a fixed outcome the page words itself, `summary` the worker's English. */
export type RunStepSummary = Pick<PlaybookRunDto["stepResults"][number], "stepId" | "status" | "summary" | "summaryCode" | "error" | "commandRequestId">;

type Translate = (k: string, vars?: Record<string, string | number>) => string;

/**
 * What a step's receipt says, in the reader's language when the worker recorded a known outcome. Receipts written
 * before the codes existed, and webhook descriptions, keep their stored text.
 */
export function stepSummaryText(t: Translate, step: RunStepSummary): string {
	if (step.summaryCode) {
		const key = `playbooksPage.stepSummary.${step.summaryCode}`;
		const text = t(key, { id: step.commandRequestId ?? "" });
		if (text !== key) return text;
	}
	return step.summary || step.error || "";
}

/**
 * Where a failed run stopped, as its line says it: "第 2 步“重启应用”失败：退出码 3". Null when no step of the run
 * failed (the run's own error is shown instead).
 */
export function failedStepLine(t: Translate, run: Pick<PlaybookRunDto, "stepResults" | "stepPlan" | "failure">): string | null {
	const failed = run.stepResults.find((step) => step.status === "failed");
	const index = failed ? (run.stepPlan ?? []).findIndex((step) => step.stepId === failed.stepId) : -1;
	if (!failed || index < 0) return null;
	const name = run.stepPlan[index]!.name || t("playbooksPage.runHistory.unnamed", { number: index + 1 });
	const code = run.failure?.stepId === failed.stepId ? run.failure.exitCode : null;
	return code === null || code === undefined
		? t("playbooksPage.runHistory.stepFailed", { number: index + 1, name })
		: t("playbooksPage.runHistory.stepFailedExit", { number: index + 1, name, code });
}

export function isActiveRunStatus(status: string): boolean {
	return status === "queued" || status === "running";
}

/** How far a run that has not ended is: queued, or the step it is at ("运行中 · 第 2/3 步"). */
export function activeRunLabel(t: Translate, run: Pick<PlaybookRunDto, "status" | "stepPlan" | "stepResults">): string {
	const total = run.stepPlan?.length ?? 0;
	if (run.status === "queued" || total === 0) return statusLabelFor(t, run.status);
	const ended = run.stepResults.filter((step) => step.status !== "running").length;
	return t("playbooksPage.status.runningStep", { number: Math.min(ended + 1, total), total });
}

export function runSource(context: unknown) {
	if (!context || typeof context !== "object") return;
	const value = "type" in context ? context.type : "source" in context ? context.source : null;
	if (value === "manual" || value === "cron" || value === "metric" || value === "ai_hosted_action") return value;
	if (value === "alert_rule" || value === "capacity_forecast") return "alert";
}

export function dryRunStepCounts(run: Pick<PlaybookRunDto, "stepResults">): { ok: number; total: number } {
	const steps = run.stepResults;
	return {
		ok: steps.filter((step) => step.status === "dry_run" || step.status === "ok").length,
		total: steps.length,
	};
}

export const fieldLabelClass = UI_LABEL;
export const fieldInputClass = UI_INPUT;
export const monoFieldInputClass = `${UI_INPUT} font-mono`;

export function stepTypeLabel(t: (k: string, vars?: Record<string, string | number>) => string, type: StepType): string {
	return t(`playbooksPage.stepType.${type}`);
}

export function statusLabelFor(t: (k: string, vars?: Record<string, string | number>) => string, status: string): string {
	switch (status) {
		case "completed":
			return t("playbooksPage.status.completed");
		case "failed":
			return t("playbooksPage.status.failed");
		case "running":
			return t("playbooksPage.status.running");
		case "queued":
			return t("playbooksPage.status.queued");
		case "cancelled":
			return t("playbooksPage.status.cancelled");
		default:
			return status;
	}
}

export function defaultConfigFor(type: StepType): Record<string, unknown> {
	if (type === "run_command") return { command: "", serverIds: [] as string[] };
	if (type === "send_notification") return { recipientUserId: "", subject: "", body: "" };
	return { url: "https://", method: "POST" as const };
}

export function makeNewStep(): SerializedStep {
	const id = `step-${Math.random().toString(36).slice(2, 9)}`;
	return {
		id,
		name: "",
		type: "run_command",
		config: defaultConfigFor("run_command"),
		retry: 0,
		timeoutSec: 60,
	};
}

/** A playbook's fields as its form sends them. */
export type PlaybookFields = {
	name: string;
	description: string | null;
	triggerType: TriggerType;
	triggerConfig: Record<string, unknown>;
	steps: SerializedStep[];
	chainRetry: number;
	enabled: boolean;
};

/** Blank clears the mapping. Null indicates a malformed draft. */
export function parseStepVariables(raw: string): Record<string, string> | undefined | null {
	if (!raw.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		if (!Object.values(parsed).every(value => typeof value === "string")) return null;
		return parsed as Record<string, string>;
	} catch {
		return null;
	}
}

export function parseWebhookHeaders(raw: string) {
	const headers = parseStepVariables(raw);
	if (!headers) return headers;
	try {
		// Validate field names and values using the same rules as fetch.
		new Headers(headers);
		return headers;
	} catch {
		return null;
	}
}

/** A step as the API takes it (the form's copy carries nothing else, but a saved one may). */
export function stepPayload(step: SerializedStep): SerializedStep {
	return { id: step.id, name: step.name, type: step.type, config: step.config, retry: step.retry, timeoutSec: step.timeoutSec };
}

/** A trigger's settings in the shape the form sends, so a saved playbook's compare with the form's. */
function triggerConfigOf(triggerType: TriggerType, config: Record<string, unknown>): Record<string, unknown> {
	// A manual playbook has no settings: whatever an old row still carries is not a difference.
	if (triggerType === "manual") return {};
	return triggerType === "cron"
		? { expression: String(config.expression ?? "") }
		: { metric: config.metric, operator: config.operator, threshold: Number(config.threshold) };
}

/**
 * The fields of an edited playbook that differ from the saved one: what the edit sends. Sending every field asked
 * for more than the change did: the trigger, the switch and the retries take playbook:run to change, so a member
 * who may only manage playbooks could not fix a step's name, and a re-sent trigger dropped a metric trigger's state.
 */
export function changedPlaybookFields(saved: SerializedPlaybook, next: PlaybookFields): Partial<PlaybookFields> {
	const changes: Partial<PlaybookFields> = {};
	if (next.name !== saved.name) changes.name = next.name;
	if ((next.description || null) !== (saved.description || null)) changes.description = next.description || null;
	if (
		next.triggerType !== saved.triggerType
		|| JSON.stringify(triggerConfigOf(next.triggerType, next.triggerConfig)) !== JSON.stringify(triggerConfigOf(saved.triggerType, saved.triggerConfig))
	) {
		changes.triggerType = next.triggerType;
		changes.triggerConfig = next.triggerConfig;
	}
	const steps = next.steps.map(stepPayload);
	if (JSON.stringify(steps) !== JSON.stringify(saved.steps.map(stepPayload))) changes.steps = steps;
	if (next.chainRetry !== saved.chainRetry) changes.chainRetry = next.chainRetry;
	if (next.enabled !== saved.enabled) changes.enabled = next.enabled;
	return changes;
}

export function reorderSteps(steps: SerializedStep[], activeId: string, overId: string) {
	const oldIndex = steps.findIndex((step) => step.id === activeId);
	const newIndex = steps.findIndex((step) => step.id === overId);
	if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return steps;
	const reordered = steps.slice();
	reordered.splice(newIndex, 0, reordered.splice(oldIndex, 1)[0]!);
	return reordered;
}
