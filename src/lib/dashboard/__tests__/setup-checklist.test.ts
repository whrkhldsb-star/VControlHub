import { describe, expect, it } from "vitest";
import type { BackupSetup } from "@/lib/backup/service";
import { buildSetupChecklist, countPendingSetupItems, filterSetupChecklist } from "../setup-checklist";

const empty: BackupSetup = {
  activeSchedule: false, backupId: null, failedBackupId: null, backupRunning: false, drill: null,
};
const rehearsed: BackupSetup = {
  ...empty, activeSchedule: true, backupId: "backup-1", drill: { id: "job-1", outcome: "isolated" },
};

describe("buildSetupChecklist", () => {
  it("marks every item pending on a blank install", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 0,
      enabledAlertRuleCount: 0,
      outboundConfigured: false,
      backupSetup: empty,
      serversWithMonthlyCost: 0,
    });
    expect(items.every((i) => !i.done)).toBe(true);
    expect(countPendingSetupItems(items)).toBe(5);
    expect(items.map((i) => i.href)).toEqual([
      "/servers",
      // The channels before the rules, which take the channels that are set up when they are written.
      "/settings#notifications",
      "/alert-rules",
      "/backups#schedule",
      "/servers",
    ]);
  });

  it("marks completed items once data exists", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 2,
      enabledAlertRuleCount: 3,
      outboundConfigured: true,
      backupSetup: rehearsed,
      serversWithMonthlyCost: 1,
    });
    expect(items.every((i) => i.done)).toBe(true);
    expect(countPendingSetupItems(items)).toBe(0);
  });

  it("shows an account only the items it may complete", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 0,
      enabledAlertRuleCount: 0,
      outboundConfigured: false,
      backupSetup: empty,
      serversWithMonthlyCost: 0,
    });
    const operator = new Set(["server:write", "notification:manage"]);
    expect(filterSetupChecklist(items, (permission) => operator.has(permission)).map((i) => i.id)).toEqual([
      "servers",
      "alertRules",
      "costMonthly",
    ]);
    expect(filterSetupChecklist(items, () => false)).toEqual([]);
  });

  it("keeps cost monthly pending until a positive monthly cost is set", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 1,
      enabledAlertRuleCount: 1,
      outboundConfigured: true,
      backupSetup: rehearsed,
      serversWithMonthlyCost: 0,
    });
    const cost = items.find((i) => i.id === "costMonthly");
    expect(cost?.done).toBe(false);
    expect(countPendingSetupItems(items)).toBe(1);
  });

  it("[U5-17] asks for a monthly cost only where the account has a server it may edit", () => {
    const base = { enabledServerCount: 2, enabledAlertRuleCount: 1, outboundConfigured: true, backupSetup: rehearsed, serversWithMonthlyCost: 0 };
    const cost = (input: Partial<Parameters<typeof buildSetupChecklist>[0]>) => {
      const items = buildSetupChecklist({ ...base, ...input });
      return { row: items.at(-1), pending: countPendingSetupItems(items) };
    };
    expect(cost({ editableServerCount: 1 })).toEqual({ row: expect.objectContaining({ id: "costMonthly", done: false, href: "/servers" }), pending: 1 });
    // Only platform-assigned servers: the platform keeps their fee, nothing is left for this account to do.
    expect(cost({ editableServerCount: 0 })).toEqual({ row: expect.objectContaining({ id: "costByPlatform", done: true, href: "/servers" }), pending: 0 });
    expect(cost({ editableServerCount: 0, canRecordCosts: true })).toEqual({ row: expect.objectContaining({ id: "costEntries", done: true, href: "/cost-summary" }), pending: 0 });
    // Before any server exists, adding one makes it the account's own to price.
    expect(cost({ enabledServerCount: 0, editableServerCount: 0 }).row).toMatchObject({ id: "costMonthly", done: false });
  });

  it("asks for a channel until one that reaches people outside the website is set up", () => {
    const base = { enabledServerCount: 1, enabledAlertRuleCount: 1, outboundConfigured: false, backupSetup: rehearsed, serversWithMonthlyCost: 1 };
    const outbound = (input: Parameters<typeof buildSetupChecklist>[0]) => buildSetupChecklist(input).find((item) => item.id === "notificationOutbound");
    expect(outbound(base)?.done).toBe(false);
    expect(outbound({ ...base, outboundConfigured: true })?.done).toBe(true);
  });

  it("keeps a single backup action through creation, verification and the isolated import", () => {
    const step = (state: Partial<BackupSetup>, canReadTasks = true) => {
      const items = buildSetupChecklist({
        enabledServerCount: 1, enabledAlertRuleCount: 1, outboundConfigured: true,
        backupSetup: { ...rehearsed, ...state }, canReadTasks, serversWithMonthlyCost: 1,
      });
      const backups = items.filter(item => item.id.startsWith("backup"));
      expect(backups).toHaveLength(1);
      return backups[0];
    };
    expect(step({ activeSchedule: false })).toMatchObject({ id: "backupSchedule", done: false, permission: "backup:create" });
    expect(step({ ...empty, activeSchedule: true })).toMatchObject({ id: "backupCreate", href: "/backups#create", done: false });
    expect(step({ ...empty, backupRunning: true })).toMatchObject({ id: "backupRunning", done: false });
    expect(step({ failedBackupId: "b/1" })).toMatchObject({ id: "backupFailed", href: "/backups?record=b%2F1#backup-b%2F1" });
    expect(step({ drill: null })).toMatchObject({ id: "backupDrill", href: "/backups?record=backup-1#backup-backup-1", permission: "backup:restore" });
    expect(step({ drill: { id: "d", outcome: "missing" } })).toMatchObject({ id: "backupDrill", done: false });
    expect(step({ drill: { id: "d", outcome: "checked" } })).toMatchObject({ id: "backupImport", done: false });
    expect(step({ drill: { id: "d", outcome: "running" } })).toMatchObject({ id: "backupDrillRunning", done: false });
    const failed = { drill: { id: "drill&1", outcome: "failed" } } as const;
    expect(step(failed)).toMatchObject({ id: "backupDrillFailed", href: "/operation-tasks?task=job%3Adrill%261" });
    expect(step(failed, false)).toMatchObject({ id: "backupDrillFailed", href: "/backups" });
    expect(step({ backupRunning: true })).toMatchObject({ id: "backupRehearsed", done: true });
  });

  it("does not treat an unavailable check as an empty installation", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 1, enabledAlertRuleCount: null, outboundConfigured: null, backupSetup: null,
      serversWithMonthlyCost: null, editableServerCount: null,
    });
    expect(items.filter(item => !item.done)).toEqual([
      { id: "backupUnavailable", href: "/backups", done: false, permission: "backup:read" },
    ]);
    expect(filterSetupChecklist(items, () => false)).toEqual([]);
  });
});
