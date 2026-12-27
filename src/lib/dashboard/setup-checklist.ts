/**
 * Pure helpers for the dashboard "first setup" checklist.
 * Kept free of React/Prisma so unit tests can cover decision logic.
 */
import type { Permission } from "@/lib/auth/rbac";
import type { BackupSetup } from "@/lib/backup/service";
import { operationTaskHref, serverDetailsHref } from "@/lib/ui/deep-links";

export type SetupChecklistItemId =
  | "servers"
  | "verifyServer"
  | "alertRules"
  | "notificationOutbound"
  | "backupSchedule"
  | "backupUnavailable"
  | "backupCreate"
  | "backupRunning"
  | "backupFailed"
  | "backupDrill"
  | "backupDrillRunning"
  | "backupDrillFailed"
  | "backupImport"
  | "backupRehearsed"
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
  enabledAlertRuleCount: number | null;
  /** A channel that reaches people outside the website is set up: mail, Telegram, WeChat or QQ. */
  outboundConfigured: boolean | null;
  backupSetup: BackupSetup | null;
  canReadTasks?: boolean;
  /** Servers with a positive monthly cost filled in. */
  serversWithMonthlyCost: number | null;
  /** Servers whose profile, where the monthly cost is filled in, this account may edit. Left out: every server. */
  editableServerCount?: number | null;
  /** The account may read and record costs on the cost page. */
  canRecordCosts?: boolean;
};

/** Keep one next action visible. A routine backup in progress should not reopen a finished guide. */
function backupStep({ backupSetup, canReadTasks }: SetupChecklistInput): SetupChecklistItem {
  const create = { permission: "backup:create", done: false } as const;
  const restore = { permission: "backup:restore", done: false } as const;
  if (!backupSetup) return { id: "backupUnavailable", permission: "backup:read", done: false, href: "/backups" };
  const { activeSchedule, backupId, failedBackupId, backupRunning, drill } = backupSetup;
  if (backupRunning && (!backupId || failedBackupId)) return { ...create, id: "backupRunning", href: "/backups" };
  if (failedBackupId) return { ...create, id: "backupFailed", href: `/backups#backup-${encodeURIComponent(failedBackupId)}` };
  if (drill?.outcome === "failed" || drill?.outcome === "running") {
    return {
      ...restore,
      id: drill.outcome === "failed" ? "backupDrillFailed" : "backupDrillRunning",
      href: canReadTasks ? operationTaskHref(`job:${drill.id}`) : "/backups",
    };
  }
  if (!activeSchedule) return { ...create, id: "backupSchedule", href: "/backups#schedule" };
  if (!backupId) return { ...create, id: "backupCreate", href: "/backups#create" };
  if (drill?.outcome === "isolated") return { ...restore, id: "backupRehearsed", done: true, href: "/backups" };
  return {
    ...restore,
    id: drill?.outcome === "checked" ? "backupImport" : "backupDrill",
    href: `/backups#backup-${encodeURIComponent(backupId)}`,
  };
}

/**
 * Build checklist rows. Callers decide whether to show the panel
 * (typically when `pendingCount > 0`).
 */
export function buildSetupChecklist(input: SetupChecklistInput): SetupChecklistItem[] {
  const draft = input.enabledServerCount === 0 ? input.draftId : undefined;
  // A customer given only platform-assigned servers cannot fill in their monthly cost: the row says who keeps it
  // (pointing a cost manager at manual entries) and is nothing left for this account to do.
  const platformKeepsCost = input.enabledServerCount > 0 && input.editableServerCount === 0;
  const items: SetupChecklistItem[] = [
    {
      id: draft ? "verifyServer" : "servers",
      done: input.enabledServerCount > 0,
      href: draft ? serverDetailsHref(draft) : "/servers",
      permission: "server:write",
    },
  ];
  // Leave unreadable checks out instead of asking someone to repeat a setup we could not verify.
  // Channels come before rules, which take the channels available when they are written.
  if (input.outboundConfigured !== null) {
    items.push({
      id: "notificationOutbound",
      done: input.outboundConfigured,
      href: "/settings#notifications",
      permission: "user:manage",
    });
  }
  if (input.enabledAlertRuleCount !== null) {
    items.push({
      id: "alertRules",
      done: input.enabledAlertRuleCount > 0,
      href: "/alert-rules",
      permission: "notification:manage",
    });
  }
  items.push(backupStep(input));
  if (input.serversWithMonthlyCost !== null && input.editableServerCount !== null) {
    items.push(platformKeepsCost ? {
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
    });
  }
  return items;
}

/** The rows an account can act on: a customer viewer gets no checklist at all. */
export function filterSetupChecklist(items: SetupChecklistItem[], can: (permission: Permission) => boolean): SetupChecklistItem[] {
  return items.filter((item) => can(item.permission));
}

export function countPendingSetupItems(items: SetupChecklistItem[]): number {
  return items.filter((item) => !item.done).length;
}
