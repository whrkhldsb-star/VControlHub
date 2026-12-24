/**
 * Client-side mirror of the AI execution-mode rules (`@/lib/ai/execution-mode`).
 *
 * The page cannot import the server module (it pulls the authorization and
 * risk-classifier graph into the browser bundle), so the server component
 * resolves the account's capabilities once and hands them to the client as
 * plain values. Everything here is pure: the server stays the authority and
 * re-resolves the mode on every request; these helpers only decide what the
 * switcher offers and how a downgrade is explained.
 *
 * Hierarchy: PLAN_ONLY (0) < ASSISTED (1) < AUTO (2) < FULL_AUTO (3).
 *
 * The page offers three tiers: Manual (ASSISTED: every change waits for a confirmation), Auto (low and medium risk
 * runs by itself) and Full auto (a time-limited hand-over). PLAN_ONLY stays a valid stored mode and platform
 * ceiling (`plan`) for older conversations and API clients; the page shows it as the Manual tier.
 */

import { DEFAULT_FULL_AUTO_TTL_MINUTES, isAutomaticMode, MAX_FULL_AUTO_TTL_MINUTES } from "@/lib/ai/execution-mode-limits";
import { FULL_AUTO_TTL_MINUTES } from "@/lib/settings/field-predicates";
import type { CommandRiskAssessment } from "@/lib/command/risk-classifier";
import { maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-level";
import { parseParams } from "./ai-hosted-action-utils";

export type AutomationMode = "PLAN_ONLY" | "ASSISTED" | "AUTO" | "FULL_AUTO";
export type MaxAutomationSetting = "plan" | "confirm" | "auto" | "full_auto";
export type SelfReviewPolicy = "platform_admins" | "approvers";
export type AiCommandPolicy = "always" | "high_risk" | "never";

/** Every mode the server knows, by rank (PLAN_ONLY included for stored conversations). */
export const AUTOMATION_MODES: readonly AutomationMode[] = ["PLAN_ONLY", "ASSISTED", "AUTO", "FULL_AUTO"];

/** The three tiers the page offers: Manual, Auto, Full auto. */
export const AUTOMATION_TIERS: readonly AutomationMode[] = ["ASSISTED", "AUTO", "FULL_AUTO"];

const MODE_RANK: Record<AutomationMode, number> = { PLAN_ONLY: 0, ASSISTED: 1, AUTO: 2, FULL_AUTO: 3 };

/** The tier a mode is shown under: a legacy PLAN_ONLY conversation is a (read-only) Manual one. */
export function tierOf(mode: AutomationMode): AutomationMode {
	return mode === "PLAN_ONLY" ? "ASSISTED" : mode;
}

/** What the signed-in account may do with the assistant, resolved on the server (page.tsx). */
export type AiCapabilities = {
	/** `ai:action:auto` */
	canAuto: boolean;
	/** `ai:action:full-auto` */
	canFullAuto: boolean;
	/** `command:execute`: without it every mode above Manual falls back to Manual. */
	canExecute: boolean;
	/** `command:approve`: with the `approvers` self-review policy, the account reviews its own requests. */
	canApprove: boolean;
	/** `server:read`: the pinned-server picker lists servers only with it. */
	canReadServers: boolean;
	/** `server:ssh`: the account may use the server tools, so a new conversation starts with them on (Manual mode). */
	canUseServerTools?: boolean;
	/** The platform ceiling (`ai.maxAutomationMode`). */
	aiMaxAutomationMode: MaxAutomationSetting;
	selfReviewPolicy: SelfReviewPolicy;
	/** Manages every customer (`team:manage`): may always review its own command requests. */
	isPlatformAdmin: boolean;
	/** The approval policy that applies to AI chat commands (`inherit` already resolved). */
	aiCommandPolicy: AiCommandPolicy;
	/** Whether Full auto may run commands classified as critical. */
	fullAutoAllowCritical: boolean;
	/** Null when the grant limit could not be read; this does not revoke an existing window. */
	maxFullAutoTtlMinutes: number | null;
	defaultFullAutoTtlMinutes: number;
};

/** Conservative defaults for call sites (and tests) that pass no capabilities: Manual only. */
export const DEFAULT_AI_CAPABILITIES: AiCapabilities = {
	canAuto: false,
	canFullAuto: false,
	canExecute: false,
	canApprove: false,
	canReadServers: false,
	aiMaxAutomationMode: "confirm",
	selfReviewPolicy: "platform_admins",
	isPlatformAdmin: false,
	aiCommandPolicy: "always",
	fullAutoAllowCritical: false,
	maxFullAutoTtlMinutes: FULL_AUTO_TTL_MINUTES.defaultValue,
	defaultFullAutoTtlMinutes: DEFAULT_FULL_AUTO_TTL_MINUTES,
};

export function modeRank(mode: AutomationMode): number {
	return MODE_RANK[mode] ?? MODE_RANK.ASSISTED;
}

export function isAutomationMode(value: unknown): value is AutomationMode {
	return typeof value === "string" && (AUTOMATION_MODES as readonly string[]).includes(value);
}

export function platformCeilingMode(setting: MaxAutomationSetting): AutomationMode {
	switch (setting) {
		case "plan":
			return "PLAN_ONLY";
		case "auto":
			return "AUTO";
		case "full_auto":
			return "FULL_AUTO";
		case "confirm":
		default:
			return "ASSISTED";
	}
}

/** Mirrors `userModeCeiling`: `ai:action:full-auto` implies Auto, and both need `command:execute`. */
export function userCeilingMode(caps: AiCapabilities): AutomationMode {
	if (!caps.canExecute) return "ASSISTED";
	if (caps.canFullAuto) return "FULL_AUTO";
	if (caps.canAuto) return "AUTO";
	return "ASSISTED";
}

export type ModeLockReason = "platform_ceiling" | "missing_permission";

/**
 * Why a mode cannot be chosen, or null when it can. The platform ceiling is named first, as the server does.
 * Manual is never locked: it is the floor of the three tiers, and under a legacy `plan` ceiling choosing it keeps
 * the conversation read-only (the badge says so).
 */
export function modeLockReason(mode: AutomationMode, caps: AiCapabilities): ModeLockReason | "grant_unavailable" | null {
	const rank = modeRank(mode);
	if (rank <= MODE_RANK.ASSISTED) return null;
	if (rank > modeRank(platformCeilingMode(caps.aiMaxAutomationMode))) return "platform_ceiling";
	if (rank > modeRank(userCeilingMode(caps))) return "missing_permission";
	if (mode === "FULL_AUTO" && caps.maxFullAutoTtlMinutes === null) return "grant_unavailable";
	return null;
}

/** The tiers this account may choose, in order (Manual always). */
export function permittedModes(caps: AiCapabilities): AutomationMode[] {
	return AUTOMATION_TIERS.filter((mode) => modeLockReason(mode, caps) === null);
}

/**
 * The tier a new conversation starts in: that of the conversation used last, because the choice is about how someone
 * works, not about one chat. Full auto asks for a duration each time, so Auto takes its place.
 */
export function startingTier(
	caps: AiCapabilities,
	last: { automationMode?: AutomationMode | null; hostingEnabled?: boolean } | undefined,
): "ASSISTED" | "AUTO" {
	return last?.hostingEnabled && isAutomaticMode(last.automationMode) && modeLockReason("AUTO", caps) === null ? "AUTO" : "ASSISTED";
}

export type EffectiveModeReason = "expired" | ModeLockReason | "target_policy_ceiling";

export type EffectiveMode = {
	requested: AutomationMode;
	effective: AutomationMode;
	downgraded: boolean;
	reasons: EffectiveModeReason[];
	/** Epoch ms at which a Full auto window ends, when one is set. */
	expiresAt: number | null;
	/** Time left in an active Full auto window. */
	remainingMs: number | null;
};

function parseTime(value: string | null | undefined): number | null {
	if (!value) return null;
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : time;
}

/** Mirrors `resolveEffectiveAutomationMode`: expiry first, then the platform ceiling, then the account's own. */
export function resolveEffectiveMode(input: {
	requested: AutomationMode | null | undefined;
	expiresAt?: string | null;
	caps: AiCapabilities;
	now: number;
	/** The ceiling of the pinned servers' policy (`ConvItem.automationCeiling`), when one applies. */
	targetCeiling?: AutomationMode | null;
}): EffectiveMode {
	const requested = isAutomationMode(input.requested) ? input.requested : "ASSISTED";
	const reasons: EffectiveModeReason[] = [];
	let rank = modeRank(requested);
	const expiresAt = requested === "FULL_AUTO" ? parseTime(input.expiresAt) : null;
	// As on the server, Full auto without a valid end has expired.
	if (requested === "FULL_AUTO" && (expiresAt === null || expiresAt <= input.now)) {
		rank = Math.min(rank, MODE_RANK.ASSISTED);
		reasons.push("expired");
	}
	const platform = modeRank(platformCeilingMode(input.caps.aiMaxAutomationMode));
	if (rank > platform) {
		rank = platform;
		reasons.push("platform_ceiling");
	}
	const user = modeRank(userCeilingMode(input.caps));
	if (rank > user) {
		rank = user;
		reasons.push("missing_permission");
	}
	// A customer or tag policy of the pinned servers: applied by the server to every action on them, and shown
	// here so "Auto" never silently behaves like Confirm.
	if (isAutomationMode(input.targetCeiling) && rank > modeRank(input.targetCeiling)) {
		rank = modeRank(input.targetCeiling);
		reasons.push("target_policy_ceiling");
	}
	const effective = AUTOMATION_MODES[rank] ?? "ASSISTED";
	const active = effective === "FULL_AUTO" && expiresAt !== null && expiresAt > input.now;
	return {
		requested,
		effective,
		downgraded: effective !== requested,
		reasons,
		expiresAt,
		remainingMs: active ? expiresAt - input.now : null,
	};
}

/** Why Auto / Full auto is held back right now, as the switcher's banner says it (the end of a window is the header's). */
export type ModeCapReason = "policy_always" | "platform_ceiling" | "missing_permission" | "target_policy_ceiling";

export type ModeCapNotice = {
	reason: ModeCapReason;
	/** The tier the conversation asked for. */
	mode: AutomationMode;
	/** The mode in effect instead. */
	effective: AutomationMode;
};

/**
 * The banner under the switcher when the conversation asked for Auto or Full auto and something caps it: a ceiling or
 * a missing permission (the mode in effect is lower), or an approval policy that sends every AI command to a person
 * (the mode stands, but every change still shows a card). Null when nothing is held back, the server tools are off,
 * or only the Full auto window ended (the header offers to renew it).
 */
export function modeCapNotice(input: {
	requested: AutomationMode;
	effective: EffectiveMode;
	caps: AiCapabilities;
	hostingEnabled: boolean;
}): ModeCapNotice | null {
	if (!input.hostingEnabled) return null;
	const mode = tierOf(input.requested);
	if (mode !== "AUTO" && mode !== "FULL_AUTO") return null;
	if (input.effective.reasons.includes("expired")) return null;
	const capped = input.effective.reasons.find((reason): reason is Exclude<EffectiveModeReason, "expired"> => reason !== "expired");
	if (input.effective.downgraded && capped) return { reason: capped, mode, effective: input.effective.effective };
	if (input.caps.aiCommandPolicy === "always") return { reason: "policy_always", mode, effective: input.effective.effective };
	return null;
}

/**
 * The next permitted tier after `current`, wrapping around.
 * Null when there is nothing to cycle between.
 */
export function nextCycleMode(current: AutomationMode, caps: AiCapabilities): AutomationMode | null {
	const modes = permittedModes(caps);
	if (modes.length < 2) return null;
	const index = modes.indexOf(tierOf(current));
	if (index === -1) return modes[0] ?? null;
	return modes[(index + 1) % modes.length] ?? null;
}

/**
 * The Full auto windows offered: half an hour for a quick fix up to a seven-day maintenance week. Half an hour is the
 * platform default (DEFAULT_FULL_AUTO_TTL_MINUTES), so it is one of them.
 */
export const FULL_AUTO_TTL_CHOICES = [DEFAULT_FULL_AUTO_TTL_MINUTES, 120, 240, 480, 1_440, MAX_FULL_AUTO_TTL_MINUTES] as const;

/** The Full auto windows offered, capped by the platform's maximum. */
export function fullAutoTtlOptions(maxMinutes: number): number[] {
	const max = Number.isFinite(maxMinutes) && maxMinutes > 0 ? Math.floor(maxMinutes) : 60;
	const options = FULL_AUTO_TTL_CHOICES.filter((minutes) => minutes <= max);
	return options.length > 0 ? [...options] : [Math.max(5, max)];
}

/**
 * The option preselected in the Full auto dialog: the default when offered, else the longest offered window that
 * does not exceed it, else the shortest offered.
 */
export function defaultFullAutoTtl(caps: { defaultFullAutoTtlMinutes: number; maxFullAutoTtlMinutes: number }): number {
	const options = fullAutoTtlOptions(caps.maxFullAutoTtlMinutes);
	if (options.includes(caps.defaultFullAutoTtlMinutes)) return caps.defaultFullAutoTtlMinutes;
	const shorter = options.filter((minutes) => minutes <= caps.defaultFullAutoTtlMinutes);
	return shorter[shorter.length - 1] ?? options[0] ?? 30;
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** A window length in words: "30 分钟" / "2 hours" / "7 天", or "1 day 2 hours" when it is not a whole unit. */
export function formatTtlDuration(minutes: number, t: Translate): string {
	const total = Math.max(0, Math.round(minutes));
	if (total < 60) return t("aiPage.duration.minutes", { minutes: total });
	if (total % 1_440 === 0) return t("aiPage.duration.days", { days: total / 1_440 });
	if (total % 60 === 0 && total < 1_440) return t("aiPage.duration.hours", { hours: total / 60 });
	const days = Math.floor(total / 1_440);
	const hours = Math.floor((total % 1_440) / 60);
	const rest = total % 60;
	if (days > 0) return t("aiPage.duration.daysHours", { days, hours });
	return t("aiPage.duration.hoursMinutes", { hours, minutes: rest });
}

/**
 * What is left of a Full auto window: "29:45" under an hour, "3:45:12" under a day, and days with hours beyond
 * ("6 天 23 小时" / "6d 23h"), where seconds no longer matter.
 */
export function formatCountdown(ms: number, t?: Translate): string {
	const total = Math.max(0, Math.ceil(ms / 1000));
	const days = Math.floor(total / 86_400);
	const hours = Math.floor((total % 86_400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	const pad = (value: number) => String(value).padStart(2, "0");
	if (days > 0) return t ? t("aiPage.duration.countdownDays", { days, hours }) : `${days}d ${hours}h`;
	const allHours = Math.floor(total / 3600);
	return allHours > 0 ? `${allHours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

const COMMAND_ACTION_TYPES = new Set(["execute_command", "restart_service", "modify_config", "deploy_docker", "rollback_config"]);

/** Whether a hosted action becomes a CommandRequest on confirmation (and so can run inline or go to review). */
export function isCommandActionType(actionType: string): boolean {
	return COMMAND_ACTION_TYPES.has(actionType);
}

/** The higher level automatic execution uses for a command card, and the sentence that says why. */
type RiskFloor = { level: string; note: "aiPage.approvalCard.toolFloor" | "aiPage.approvalCard.protectedFloor" };

/** The card stores the tool's own minimum as `riskLevel`. A level above what it and the command explain is a protected file's. */
function riskFloor(risk: string, effective: string, toolMinimum: string): RiskFloor | null {
	if (effective === risk) return null;
	const byTool = maxRiskLevel(toolMinimum as CommandRiskLevel, risk as CommandRiskLevel) === effective;
	return { level: effective, note: byTool ? "aiPage.approvalCard.toolFloor" : "aiPage.approvalCard.protectedFloor" };
}

/** Keep the command request's classification distinct from the floor used to authorize the assistant. */
export function approvalRiskDisplay(approval: {
	actionType: string;
	params: Record<string, unknown> | string;
	riskLevel: string;
	effectiveRisk: string;
}, draftAssessment: CommandRiskAssessment | null): { risk: string; floor: RiskFloor | null } {
	const effective = approval.effectiveRisk;
	if (!isCommandActionType(approval.actionType)) return { risk: effective, floor: null };
	if (draftAssessment) {
		// Only execute_command is editable. A draft replaces the original command, including its risk.
		const level = draftAssessment.level;
		return { risk: level, floor: riskFloor(level, maxRiskLevel(approval.riskLevel as CommandRiskLevel, level), approval.riskLevel) };
	}
	const params = typeof approval.params === "string" ? parseParams(approval.params) : approval.params;
	const risk = params.commandRisk;
	if (risk === "low" || risk === "medium" || risk === "high" || risk === "critical") {
		return { risk, floor: riskFloor(risk, effective, approval.riskLevel) };
	}
	// A card that does not record the command's own level shows the level that governed it, as the server reads it.
	return { risk: effective, floor: null };
}

/**
 * Best guess, for a card restored from history (the stream's `willExecuteInline` is gone), whether confirming
 * runs the command right away or files it for another reviewer. Mirrors decideCommandApproval +
 * maySelfReviewCommands; the confirmation's answer is what the page reports afterwards.
 */
export function predictInlineExecution(input: {
	caps: AiCapabilities;
	riskLevel: string;
	denylisted?: boolean;
}): boolean {
	const { caps } = input;
	if (!caps.canExecute) return false;
	const risk = input.riskLevel.toLowerCase();
	const highOrCritical = risk === "high" || risk === "critical";
	const requiresApproval = caps.aiCommandPolicy === "always"
		|| (Boolean(input.denylisted) && caps.aiCommandPolicy !== "never")
		|| (caps.aiCommandPolicy === "high_risk" && highOrCritical);
	if (!requiresApproval) return true;
	return caps.isPlatformAdmin || (caps.selfReviewPolicy === "approvers" && caps.canApprove);
}
