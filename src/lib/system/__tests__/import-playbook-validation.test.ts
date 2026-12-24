// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

import { exportFileSchema, type ExportFile } from "../config-schema";
import { importPlaybooks } from "../import-executors-automation";
import type { Tx } from "../import-executors-helpers";
import { previewPlaybooks } from "../import-preview-tables";

const playbook = vi.hoisted(() => ({
  findMany: vi.fn<(...args: any[]) => any>(async () => []),
  findUnique: vi.fn(), update: vi.fn(),
  createMany: vi.fn<(...args: any[]) => any>(async () => ({ count: 1 })),
}));
const user = vi.hoisted(() => ({
  findMany: vi.fn<(...args: any[]) => any>(async () => [{ id: "operator", username: "operator", roles: [{ role: { id: "platform", key: "admin" } }], teamMembership: null }]),
  findFirst: vi.fn<(...args: any[]) => any>(async () => ({ id: "operator" })),
}));
vi.mock("@/lib/db", () => ({ prisma: { playbook, user, role: { findMany: vi.fn<(...args: any[]) => any>(async () => [{ id: "platform", key: "admin" }]) } } }));

const tx = { playbook, user } as unknown as Tx;
const options = { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: true };
const step = {
  id: "notify", name: "Notify", type: "send_notification",
  config: { recipientUserId: "operator", subject: "Status", body: "Done" },
};
const row = {
  id: "pb", name: "Schedule", description: null, triggerType: "cron", triggerConfig: { expression: "0 1 * * *" },
  steps: [step], chainRetry: 0, enabled: true, createdById: null, createdAt: "2026-01-01T00:00:00.000Z",
};
const steps = (count: number, retry: number) => Array.from({ length: count }, (_, i) => ({ ...step, id: `step-${i}`, retry }));

describe("Playbook import validation", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["more than 32 steps", { steps: steps(33, 0) }],
    ["step retry above five", { steps: steps(1, 6) }],
    ["unknown trigger", { triggerType: "webhook" }],
    ["invalid cron", { triggerConfig: { expression: "never" } }],
    ["metric with cron configuration", { triggerType: "metric" }],
    ["negative step retry", { steps: steps(1, -1) }],
    ["fractional step retry", { steps: steps(1, 1.5) }],
    ["chain retry above five", { chainRetry: 6 }],
    ["negative chain retry", { chainRetry: -1 }],
    ["fractional chain retry", { chainRetry: 1.5 }],
    ["malformed step configuration", { steps: [{ ...step, config: {} }] }],
    ["duplicate step IDs", { steps: [step, step] }],
  ])("rejects %s before counting or writing any rows", async (_reason, invalid) => {
    const playbooks = [row, { ...row, ...invalid, id: "invalid" }];
    const tables = { playbooks } as ExportFile["tables"];
    expect(exportFileSchema.shape.tables.shape.playbooks.safeParse(playbooks).success).toBe(false);
    await expect(previewPlaybooks(tables, { ...options, dryRun: true })).rejects.toThrow(ZodError);
    await expect(importPlaybooks(tx, tables, options, { created: 0, updated: 0, skipped: 0 })).rejects.toThrow(ZodError);
    expect(playbook.findMany).not.toHaveBeenCalled();
    expect(playbook.createMany).not.toHaveBeenCalled();
  });

  it("ignores a supplied parked revision and schedules the valid imported cron", async () => {
    const tables = { playbooks: [{ ...row, triggerConfig: { expression: row.triggerConfig.expression, parkedCronExpression: row.triggerConfig.expression } }] } as unknown as ExportFile["tables"];
    await importPlaybooks(tx, tables, options, { created: 0, updated: 0, skipped: 0 });
    expect(playbook.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ triggerConfig: row.triggerConfig, nextRunAt: expect.any(Date) })], skipDuplicates: true });
  });

  it("repairs a missing next run even when the expression is unchanged", async () => {
    playbook.findMany.mockResolvedValueOnce([{ id: row.id }]);
    playbook.findUnique.mockResolvedValueOnce({ ...row, teamId: null, nextRunAt: null, updatedAt: new Date() });
    const tables = { playbooks: [{ ...row, triggerConfig: { ...row.triggerConfig, parkedCronExpression: row.triggerConfig.expression } }] } as unknown as ExportFile["tables"];
    await importPlaybooks(tx, tables, options, { created: 0, updated: 0, skipped: 0 });
    expect(playbook.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ triggerConfig: row.triggerConfig, nextRunAt: expect.any(Date) }) }));
  });

  it("keeps the worker's pending occurrence when its enabled cron revision is overwritten within grace", async () => {
    const due = new Date(Date.now() - 5 * 60_000);
    playbook.findMany.mockResolvedValueOnce([{ id: row.id }]);
    playbook.findUnique.mockResolvedValueOnce({ ...row, triggerConfig: { expression: "  0   1 * * *  " }, nextRunAt: due, teamId: null, updatedAt: due });
    await importPlaybooks(tx, { playbooks: [row] } as ExportFile["tables"], options, { created: 0, updated: 0, skipped: 0 });
    expect(playbook.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ nextRunAt: true }) }));
    const update = playbook.update.mock.calls[0]![0].data;
    expect(update.triggerConfig).toEqual(row.triggerConfig);
    expect(update).not.toHaveProperty("nextRunAt");
  });

  it.each([{ expression: "0 2 * * *" }, { ...row.triggerConfig, parkedCronExpression: row.triggerConfig.expression }])(
    "recomputes the cursor for a changed or parked revision: %j", async triggerConfig => {
      const due = new Date(Date.now() - 5 * 60_000);
      playbook.findMany.mockResolvedValueOnce([{ id: row.id }]);
      playbook.findUnique.mockResolvedValueOnce({ ...row, triggerConfig, nextRunAt: due, teamId: null, updatedAt: due });
      await importPlaybooks(tx, { playbooks: [row] } as ExportFile["tables"], options, { created: 0, updated: 0, skipped: 0 });
      expect(playbook.update.mock.calls[0]![0].data.nextRunAt.getTime()).toBeGreaterThan(due.getTime());
    });

  it("imports 32 steps with five retries and writes the parsed defaults", async () => {
    const maxSteps = steps(32, 5);
    const untrimmed = maxSteps.map((s) => ({ ...s, config: { ...s.config, subject: " Status " } }));
    const tables = { servers: [], users: [], roles: [], userRoles: [], teamMembers: [], teams: [], identityTemplates: [], userServerAccess: [],
      sshKeys: [], storageNodes: [], userStorageAccess: [], commandTemplates: [], quickServices: [], alertRules: [],
      settings: [], approvalPolicyOverrides: [], aiProviders: [], announcements: [], snippets: [], playbooks: [{ ...row, steps: untrimmed, chainRetry: 5 }] } as ExportFile["tables"];
    expect(await previewPlaybooks(tables, { ...options, dryRun: true })).toEqual({ create: 1, update: 0, skip: 0 });
    const counts = { created: 0, updated: 0, skipped: 0 };
    await importPlaybooks(tx, tables, options, counts);
    expect(counts).toEqual({ created: 1, updated: 0, skipped: 0 });
    expect(playbook.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ steps: maxSteps.map((s) => ({ ...s, timeoutSec: 60 })), chainRetry: 5 })],
      skipDuplicates: true,
    });
  });
});
