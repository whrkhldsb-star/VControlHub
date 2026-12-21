// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { t } from "@/lib/i18n/service-translations";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { applyMigrationSql } from "@/test/helpers/migration-sql";
import { approveRecommendation, executeRecommendation, getAiOpsLog } from "../service";

const MIGRATION = "20261222010700_ai_ops_actions_before_recorded_approvals";

/**
 * Workers before 2026-11-22 dropped a claimed recommendation's approval metadata and recorded no lease id. The hub
 * rebuilt the approval from the audit log on every read and settled such a claim for manual review when retried; the
 * migration does both once, so the page shows the same approval and nothing is ever dispatched twice.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AI Ops actions claimed by workers before recorded approvals (PostgreSQL)", () => {
  const prefix = "w5a-ops-" + randomUUID();
  const logId = prefix + "-recommendation";
  const autonomousId = prefix + "-autonomous";
  const when = new Date("2026-11-01T01:00:00.000Z");
  const recent = new Date().toISOString();
  const interrupted = [t("backend.ai.actionInterrupted", "zh"), t("backend.ai.actionInterrupted", "en")];
  const action = (suffix: string) => ({ id: prefix + suffix, action: "alert.evaluate", risk: "low" as const });
  const oldClaim = { executed: false, executedAt: when.toISOString(), result: "in_progress" };
  const migrate = () => applyMigrationSql(MIGRATION, { ai_ops_logs: `id LIKE '${prefix}%'` });
  const alertJobs = (actionId: string) => prisma.job.count({ where: { type: "alert.evaluate", payload: { path: ["actionId"], equals: actionId } } });

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "fixture" } });
  });
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { type: "alert.evaluate", payload: { path: ["actionId"], string_starts_with: prefix } } });
    await prisma.aiOpsLog.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.auditLog.deleteMany({ where: { actorId: prefix } });
    await prisma.user.deleteMany({ where: { id: prefix } });
    await prisma.$disconnect();
  });

  it("rebuilds the approval from the audit log once and settles every old claim for manual review", async () => {
    const current = { ...action("-current"), requiresApproval: true, leaseId: "lease", executed: false, executedAt: recent, result: "in_progress" };
    const approved = { ...action("-approved"), requiresApproval: true, approved: true, approvedBy: prefix, approvedAt: when.toISOString() };
    await prisma.aiOpsLog.create({ data: { id: logId, triggerType: "manual", mode: "recommendation", status: "warning", actions: [
      { ...action("-evidence"), ...oldClaim }, { ...action("-unknown"), ...oldClaim }, current, approved,
    ] } });
    await prisma.aiOpsLog.create({ data: { id: autonomousId, triggerType: "scheduled", mode: "autonomous", status: "ok", actions: [
      { ...action("-lease"), ...oldClaim },
    ] } });
    // Only a successful approval of that action in that log counts; the newest one wins.
    await prisma.auditLog.createMany({ data: [
      { detail: { logId, actionId: prefix + "-evidence", ok: true }, createdAt: new Date(when.getTime() - 60_000) },
      { detail: { logId, actionId: prefix + "-evidence", ok: true }, createdAt: when },
      { detail: { logId, actionId: prefix + "-unknown", ok: false }, createdAt: when },
      { detail: { logId: "another-log", actionId: prefix + "-unknown", ok: true }, createdAt: when },
    ].map((row) => ({ ...row, action: "ai.ops.recommendation.approve", actorId: prefix, actorType: "USER" as const })) });

    await migrate();

    const [evidence, unknown, untouched, approvedAction] = (await getAiOpsLog(logId))!.actions;
    expect(evidence).toMatchObject({ requiresApproval: true, approved: true, approvedBy: prefix, approvedAt: when.toISOString(),
      approvalNeedsReview: false, result: "needs_manual_review" });
    expect(unknown).toMatchObject({ requiresApproval: true, approvalNeedsReview: true, result: "needs_manual_review" });
    expect(unknown).not.toHaveProperty("approved");
    for (const settled of [evidence!, unknown!]) {
      expect(interrupted).toContain("reason" in settled ? settled.reason : undefined);
      expect(interrupted).toContain(settled.errorMessage);
    }
    expect(untouched).toEqual(current);
    expect(approvedAction).toMatchObject(approved);
    expect((await getAiOpsLog(autonomousId))!.actions[0]).toMatchObject({ result: "needs_manual_review", errorMessage: expect.any(String) });
    for (const id of [prefix + "-evidence", prefix + "-unknown"]) {
      expect((await executeRecommendation({ logId, actionId: id, forceAutonomous: true })).executed).toBe(false);
      expect(await approveRecommendation({ logId, actionId: id, approvedBy: prefix })).toMatchObject({ ok: false });
      expect(await alertJobs(id)).toBe(0);
    }
    expect((await executeRecommendation({ logId: autonomousId, actionId: prefix + "-lease", forceAutonomous: true })).executed).toBe(false);
    expect(await alertJobs(prefix + "-lease")).toBe(0);

    const before = await prisma.aiOpsLog.findMany({ where: { id: { startsWith: prefix } }, orderBy: { id: "asc" }, select: { id: true, actions: true } });
    await migrate();
    expect(await prisma.aiOpsLog.findMany({ where: { id: { startsWith: prefix } }, orderBy: { id: "asc" }, select: { id: true, actions: true } }))
      .toEqual(before);
  });
});
