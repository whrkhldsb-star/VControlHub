/**
 * Pure helpers for the dashboard "first setup" checklist.
 * Kept free of React/Prisma so unit tests can cover decision logic.
 */
import type { Permission } from "@/lib/auth/rbac";


export type SetupChecklistItemId =
	| "servers"
	| "verifyServer"
	| "alertRules"
	| "notificationOutbound"
	| "backupSchedule"
	| "costMonthly";

export type SetupChecklistItem = {
	id: SetupChecklistItemId;
	done: boolean;
	href: string;
	/** Permission needed to complete the item; accounts without it never see it. */
	permission: Permission;
};

export type SetupChecklistInput = {
	enabledServerCount: number;
	draftId?: string;
	enabledAlertRuleCount: number;
	/** SMTP outbound enabled (settings smtp.enabled === "true"). */
	smtpEnabled: boolean;
	/** Telegram outbound enabled (settings telegram.enabled === "true"); either channel completes the step. */
	telegramEnabled?: boolean;
	/** Project and/or VPS backup schedules present. */
	backupScheduleCount: number;
	/** Servers with a positive monthly cost filled in. */
	serversWithMonthlyCost: number;
};

/**
 * Build checklist rows. Callers decide whether to show the panel
 * (typically when `pendingCount > 0`).
 */
export function buildSetupChecklist(input: SetupChecklistInput): SetupChecklistItem[] {
	const draft = input.enabledServerCount === 0 ? input.draftId : undefined;
	return [
		{
			id: draft ? "verifyServer" : "servers",
			done: input.enabledServerCount > 0,
			href: draft ? `/servers?serverId=${encodeURIComponent(draft)}` : "/servers",
			permission: "server:write",
		},
		{
			id: "alertRules",
			done: input.enabledAlertRuleCount > 0,
			href: "/alert-rules",
			permission: "notification:manage",
		},
		{
			id: "notificationOutbound",
			done: input.smtpEnabled || Boolean(input.telegramEnabled),
			href: "/settings#smtp",
			permission: "user:manage",
		},
		{
			id: "backupSchedule",
			done: input.backupScheduleCount > 0,
			href: "/backups",
			permission: "backup:read",
		},
		{
			id: "costMonthly",
			// Only meaningful once at least one server exists.
			done: input.enabledServerCount > 0 && input.serversWithMonthlyCost > 0,
			href: "/servers",
			permission: "server:write",
		},
	];
}

/** The rows an account can act on: a customer viewer gets no checklist at all. */
export function filterSetupChecklist(items: SetupChecklistItem[], can: (permission: Permission) => boolean): SetupChecklistItem[] {
	return items.filter((item) => can(item.permission));
}

export function countPendingSetupItems(items: SetupChecklistItem[]): number {
	return items.filter((item) => !item.done).length;
}
