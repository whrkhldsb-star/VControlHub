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
  | "costMonthly"
  /** Servers exist but none is this account's to edit: the platform keeps their monthly cost. */
  | "costByPlatform"
  /** As costByPlatform, for an account that may record other costs on the cost page. */
  | "costEntries";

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
  /** A channel that reaches people outside the website is set up: mail, Telegram, WeChat or QQ. */
  outboundConfigured: boolean;
  /** Project and/or VPS backup schedules present. */
  backupScheduleCount: number;
  /** Servers with a positive monthly cost filled in. */
  serversWithMonthlyCost: number;
  /** Servers whose profile, where the monthly cost is filled in, this account may edit. Left out: every server. */
  editableServerCount?: number;
  /** The account may read and record costs on the cost page. */
  canRecordCosts?: boolean;
};

/**
 * Build checklist rows. Callers decide whether to show the panel
 * (typically when `pendingCount > 0`).
 */
export function buildSetupChecklist(input: SetupChecklistInput): SetupChecklistItem[] {
  const draft = input.enabledServerCount === 0 ? input.draftId : undefined;
  // A customer given only platform-assigned servers cannot fill in their monthly cost: the row says who keeps it
  // (pointing a cost manager at manual entries) and is nothing left for this account to do.
  const platformKeepsCost = input.enabledServerCount > 0 && input.editableServerCount === 0;
  return [
    {
      id: draft ? "verifyServer" : "servers",
      done: input.enabledServerCount > 0,
      href: draft ? `/servers?serverId=${encodeURIComponent(draft)}` : "/servers",
      permission: "server:write",
    },
    // Before the rules: they take the channels that are set up when they are written.
    {
      id: "notificationOutbound",
      done: input.outboundConfigured,
      href: "/settings#notifications",
      permission: "user:manage",
    },
    {
      id: "alertRules",
      done: input.enabledAlertRuleCount > 0,
      href: "/alert-rules",
      permission: "notification:manage",
    },
    {
      id: "backupSchedule",
      done: input.backupScheduleCount > 0,
      href: "/backups",
      permission: "backup:read",
    },
    platformKeepsCost ? {
      id: input.canRecordCosts ? "costEntries" : "costByPlatform",
      done: true,
      href: input.canRecordCosts ? "/cost-summary" : "/servers",
      permission: "server:write",
    } : {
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
