import { describe, expect, it } from "vitest";
import { buildSetupChecklist, countPendingSetupItems, filterSetupChecklist } from "../setup-checklist";

describe("buildSetupChecklist", () => {
  it("marks every item pending on a blank install", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 0,
      enabledAlertRuleCount: 0,
      outboundConfigured: false,
      backupScheduleCount: 0,
      serversWithMonthlyCost: 0,
    });
    expect(items.every((i) => !i.done)).toBe(true);
    expect(countPendingSetupItems(items)).toBe(5);
    expect(items.map((i) => i.href)).toEqual([
      "/servers",
      // The channels before the rules, which take the channels that are set up when they are written.
      "/settings#notifications",
      "/alert-rules",
      "/backups",
      "/servers",
    ]);
  });

  it("marks completed items once data exists", () => {
    const items = buildSetupChecklist({
      enabledServerCount: 2,
      enabledAlertRuleCount: 3,
      outboundConfigured: true,
      backupScheduleCount: 1,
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
      backupScheduleCount: 0,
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
      backupScheduleCount: 1,
      serversWithMonthlyCost: 0,
    });
    const cost = items.find((i) => i.id === "costMonthly");
    expect(cost?.done).toBe(false);
    expect(countPendingSetupItems(items)).toBe(1);
  });

  it("[U5-17] asks for a monthly cost only where the account has a server it may edit", () => {
    const base = { enabledServerCount: 2, enabledAlertRuleCount: 1, outboundConfigured: true, backupScheduleCount: 1, serversWithMonthlyCost: 0 };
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
    const base = { enabledServerCount: 1, enabledAlertRuleCount: 1, outboundConfigured: false, backupScheduleCount: 1, serversWithMonthlyCost: 1 };
    const outbound = (input: Parameters<typeof buildSetupChecklist>[0]) => buildSetupChecklist(input).find((item) => item.id === "notificationOutbound");
    expect(outbound(base)?.done).toBe(false);
    expect(outbound({ ...base, outboundConfigured: true })?.done).toBe(true);
  });
});
