import { describe, expect, it, vi } from "vitest";
import {
  jobMocks, alertCountMock, commandFailureCountMock, playbookFailureCountMock, backupFailureCountMock,
  getSettingMock, providerFindFirstMock, sendChatRequestMock, latestSamplesMock, cleanupCandidates, alertJobs, boundProvider, configureProvider,
} from "./scan-worker-fixture";
import { requestAiOpsScan, runAiOpsScanWorkerOnce } from "../scan-worker";
import { prisma } from "@/lib/db";
import { readAiOpsSettings, AI_OPS_BINDING_KEY, serializeAiOpsProviderBinding } from "../provider-binding";

describe("runAiOpsScanWorkerOnce", () => {
  it("writes an AiOpsLog with status=ok when no system-health signals are present", async () => {
    const ok = await runAiOpsScanWorkerOnce("manual");
    expect(ok).toBe(true);
    expect(jobMocks.enqueueJob).toHaveBeenCalledTimes(1);
    expect(jobMocks.claimNextJob).toHaveBeenCalledTimes(1);
    expect(jobMocks.completeJob).toHaveBeenCalledTimes(1);
    expect(jobMocks.failJob).not.toHaveBeenCalled();
  });

  it("surfaces a warning when alert rules exceed the noise threshold", async () => {
    alertCountMock.mockResolvedValue(25);
    const ok = await runAiOpsScanWorkerOnce("manual");
    expect(ok).toBe(true);
    // completeJob is called with the log payload; status should be "warning"
    // We can introspect the result arg.
    const completeArgs = jobMocks.completeJob.mock.calls[0]?.[2] as {
      status?: string;
    };
    expect(completeArgs?.status).toBe("warning");
  });

  it("judges pressure and offline state from every server's latest sample", async () => {
    // 600 servers: the newest 500 samples of the fleet no longer stand in for all of them.
    latestSamplesMock.mockResolvedValue([
      ...Array.from({ length: 598 }, (_, i) => ({ serverId: `s${i}`, cpuUsage: 10, memUsage: 20, diskUsage: 30, isOnline: true })),
      { serverId: "full", name: "Storage", sampledAt: new Date(1000), cpuUsage: 10, memUsage: 20, diskUsage: 95, isOnline: true },
      { serverId: "down", name: "Offline", sampledAt: new Date(2000), cpuUsage: 99, memUsage: 99, diskUsage: 99, isOnline: false },
    ]);
    await expect(runAiOpsScanWorkerOnce("manual")).resolves.toBe(true);
    const findings = (vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data as { findings: Array<{ source: string; body: string }> }).findings;
    const disk = findings.find((finding) => finding.source === "metric.disk");
    // One full disk; the offline server's figures are not counted as pressure.
    expect(disk?.body).toMatch(/^1 server/);
    expect(disk).toMatchObject({ count: 1, samples: [
      { serverId: "full", name: "Storage", value: 95, sampledAt: new Date(1000).toISOString() },
    ] });
    expect(findings.find((finding) => finding.source === "server.status")).toMatchObject({
      samples: [{ serverId: "down", name: "Offline", sampledAt: new Date(2000).toISOString() }],
    });
    expect(findings.some((finding) => finding.source === "metric.cpu")).toBe(false);
    expect(String((latestSamplesMock.mock.calls[0] as unknown as [TemplateStringsArray])[0].join(""))).toContain('DISTINCT ON (m."serverId")');
    latestSamplesMock.mockResolvedValue([]);
  });

  it("flags completed jobs only beyond what each type keeps on purpose", async () => {
    // Every type keeps its latest runs (up to 200) as its history: counting all
    // week-old completed jobs flagged that on every scan and recommended a purge.
    const findings = async () => {
      await runAiOpsScanWorkerOnce("manual");
      return (vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data as { findings: Array<{ id: string; body: string }> }).findings;
    };
    cleanupCandidates.mockResolvedValueOnce([]);
    expect((await findings()).some((finding) => finding.id === "job.stale-accumulation")).toBe(false);
    cleanupCandidates.mockResolvedValueOnce([{ id: "reviewed", excess: BigInt(250) }]);
    expect((await findings()).find((finding) => finding.id === "job.stale-accumulation")?.body).toMatch(/^250 /);
  });

  it("reports a check it could not read instead of passing it", async () => {
    // Read errors fell back to 0: the scan was saved "ok" with no findings.
    commandFailureCountMock.mockRejectedValueOnce(new Error("statement timeout"));
    await runAiOpsScanWorkerOnce("manual");
    const update = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data as { status: string; findings: Array<{ id: string; body: string }> };
    expect(update.status).toBe("warning");
    expect(update.findings.find((finding) => finding.id === "scan.incomplete")?.body).toContain("command.execution");
  });

  it("filters each customer-owned failure and rule count to active customers plus platform records", async () => {
    await runAiOpsScanWorkerOnce();
    const live = { OR: [{ teamId: null }, { team: { deletedAt: null } }] };
    for (const counter of [backupFailureCountMock, alertCountMock, commandFailureCountMock]) {
      expect(counter).toHaveBeenCalledWith({ where: expect.objectContaining(live) });
    }
    expect(playbookFailureCountMock).toHaveBeenCalledWith({ where: expect.objectContaining({ playbook: live }) });
  });

  it("closes a replaced attempt and leaves acknowledgement to the lease owner when the final reservation loses", async () => {
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "retry", payload: {}, attempts: 2, maxAttempts: 2 });
    vi.mocked(prisma.job.updateMany).mockResolvedValueOnce({ count: 0 });
    await runAiOpsScanWorkerOnce("scheduled", { claimOnly: true });
    expect(prisma.aiOpsLog.updateMany).toHaveBeenCalledWith({
      where: { jobId: "retry", status: "running", completedAt: null },
      data: expect.objectContaining({ status: "skipped", completedAt: expect.any(Date) }),
    });
    expect(prisma.aiOpsLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: "retry:attempt:2" }) });
    expect(jobMocks.completeJob).not.toHaveBeenCalled();
    expect(jobMocks.failJob).not.toHaveBeenCalled();
  });

  it("files the daily timer's scan as scheduled", async () => {
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "job_1", payload: { reason: "scheduled", requestedAt: new Date().toISOString() } });
    await runAiOpsScanWorkerOnce("scheduled");
    expect(vi.mocked(prisma.aiOpsLog.create).mock.calls.at(-1)![0].data).toMatchObject({ triggerType: "scheduled" });
  });

  it("reports the alert-rule count as unread instead of failing the scan when it throws", async () => {
    // alert.rules was the one collector outside the "counted" wrapper (A7): its
    // failure failed the whole job while every other read was reported as unread.
    alertCountMock.mockRejectedValue(new Error("db down"));
    const ok = await runAiOpsScanWorkerOnce("manual");
    expect(ok).toBe(true);
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    const update = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data as { status: string; findings: Array<{ id: string; body: string }> };
    expect(update.status).toBe("warning");
    expect(update.findings.find((finding) => finding.id === "scan.incomplete")?.body).toContain("alert.rules");
  });

});

describe("scan receipts and dispatch policy", () => {
  it("calls failJob when the scan log cannot be written", async () => {
    vi.mocked(prisma.aiOpsLog.create).mockRejectedValueOnce(new Error("db down"));
    const ok = await runAiOpsScanWorkerOnce("manual");
    expect(ok).toBe(true);
    expect(jobMocks.failJob).toHaveBeenCalledTimes(1);
    const failArgs = jobMocks.failJob.mock.calls[0];
    expect(failArgs?.[2]).toMatch(/db down/);
  });

  it("acknowledges a completed scan on retry without repeating autonomous actions or clearing the report", async () => {
    getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.mode" ? "autonomous" : "");
    backupFailureCountMock.mockResolvedValue(1);
    jobMocks.enqueueJob.mockClear();
    jobMocks.claimNextJob.mockResolvedValue({ id: "job_1", payload: { reason: "manual" }, attempts: 2, maxAttempts: 2 });
    jobMocks.completeJob.mockRejectedValueOnce(new Error("ack failed"));
    await runAiOpsScanWorkerOnce();
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: { id: "job_1", status: "RUNNING", workerId: expect.any(String), attempts: 2, leaseExpiresAt: { gt: expect.any(Date) } },
      data: expect.objectContaining({ status: "PENDING", attempts: { decrement: 1 } }),
    });
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job_1", status: "RUNNING", attempts: 2, maxAttempts: 2 }),
      data: { maxAttempts: { increment: 1 } },
    });
    const writes = vi.mocked(prisma.aiOpsLog.update).mock;
    const saved = await writes.results.at(-1)!.value;
    expect(saved.findings).toEqual([expect.objectContaining({ id: "backup.failure" })]);
    expect(saved.actions).toEqual([expect.objectContaining({ executed: true })]);
    expect(vi.mocked(prisma.aiOpsLog.create).mock.calls.at(-1)?.[0].data.jobId).toBe("job_1");
    const createCount = vi.mocked(prisma.aiOpsLog.create).mock.calls.length;
    vi.mocked(prisma.aiOpsLog.findFirst).mockResolvedValueOnce({ ...saved, mode: "autonomous" });
    await runAiOpsScanWorkerOnce();
    expect(prisma.aiOpsLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ jobId: "job_1", completedAt: { not: null } }) }));
    expect(alertJobs()).toHaveLength(1);
    expect(prisma.aiOpsLog.create).toHaveBeenCalledTimes(createCount);
    expect(jobMocks.completeJob).toHaveBeenLastCalledWith("job_1", expect.any(String), expect.objectContaining({
      logId: saved.id, findingCount: 1, actionCount: 1, status: "warning",
    }), 2);
  });

  it.each(["owner demoted", "endpoint changed", "owner changed", "legacy binding"])("pauses sharing fleet health when %s", async (change) => {
    configureProvider("autonomous");
    if (change === "owner demoted") providerFindFirstMock.mockResolvedValue(null);
    if (change === "endpoint changed") providerFindFirstMock.mockResolvedValue({ ...boundProvider, baseUrl: "https://different.example/" });
    if (change === "owner changed") providerFindFirstMock.mockResolvedValue({ ...boundProvider, createdBy: "new-owner" });
    if (change === "legacy binding") getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.provider" ? boundProvider.id : key === AI_OPS_BINDING_KEY ? "" : "autonomous");
    backupFailureCountMock.mockResolvedValue(1);
    await runAiOpsScanWorkerOnce();
    expect(providerFindFirstMock).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      enabled: true, creator: { status: "ACTIVE", mustChangePassword: false, roles: { some: { role: { key: "admin" } } } },
    }) }));
    expect(sendChatRequestMock).not.toHaveBeenCalled();
    const report = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(report.providerHealth).toMatchObject({ state: "unavailable", failureKind: "configuration" });
    expect(report.findings).toContainEqual(expect.objectContaining({ id: "ai.provider-unavailable" }));
    expect(report.actions).toContainEqual(expect.objectContaining({ executed: false }));
  });

  it("holds the enqueue lock until the job insert commits", async () => {
    const { lockForTransaction } = await import("@/lib/concurrency/advisory-lock");
    const committed = Promise.withResolvers<{ id: string }>();
    jobMocks.enqueueJob.mockReturnValueOnce(committed.promise);
    const job = requestAiOpsScan("manual", "observe", "admin", "recommendation");
    await vi.waitFor(() => expect(jobMocks.enqueueJob).toHaveBeenCalledOnce());
    expect(lockForTransaction).toHaveBeenCalledWith(jobMocks.enqueueJob.mock.calls[0]![1], "ai-ops-scan-enqueue", "global");
    expect(jobMocks.enqueueJob.mock.calls[0]![0]).toMatchObject({ createdBy: "admin", payload: { mode: "recommendation" } });
    committed.resolve({ id: "queued" });
    expect(await job).toEqual({ id: "queued" });
  });

  it("withholds dispatch if the settings snapshot cannot be read", async () => {
    configureProvider("autonomous");
    getSettingMock.mockImplementation(async (key: string) => {
      if (key === "ai.ops.provider") throw new Error("setting unavailable");
      return "autonomous";
    });
    backupFailureCountMock.mockResolvedValue(1);
    await runAiOpsScanWorkerOnce("manual");
    expect(jobMocks.failJob).toHaveBeenCalledWith(expect.any(String), expect.any(String), "setting unavailable", expect.anything());
    expect(prisma.aiOpsLog.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "error", errorMessage: "setting unavailable" }),
    }));
    expect(alertJobs()).toHaveLength(0);
  });

  it("reads the mode, provider and its fleet-data binding in one database snapshot", async () => {
    configureProvider("autonomous");
    expect(await readAiOpsSettings()).toEqual({
      mode: "autonomous", providerId: boundProvider.id, binding: serializeAiOpsProviderBinding(boundProvider),
    });
    expect(prisma.setting.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { key: { in: ["ai.ops.mode", "ai.ops.provider", AI_OPS_BINDING_KEY] } }, select: { key: true, value: true },
    });
  });

  it("records a scan exception in the structured error field", async () => {
    vi.mocked(prisma.aiOpsLog.update).mockRejectedValueOnce(new Error("report write failed"));
    await runAiOpsScanWorkerOnce("manual");
    expect(prisma.aiOpsLog.updateMany).toHaveBeenCalledWith({
      where: { id: expect.any(String), status: "running", completedAt: null },
      data: { status: "error", completedAt: expect.any(Date), errorMessage: "report write failed" },
    });
  });

  it.each(["autonomous", "recommendation"])("keeps a cleanup receipt after its finding disappears under %s", async (mode) => {
    const saved = { id: "job.stale-accumulation.autonomous", action: "cache.purge:stale", risk: "low",
      executed: true, executedAt: new Date().toISOString(), result: "Pruned 110 stale completed jobs" };
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "retry", payload: { reason: "manual", actionReceipts: [saved] } });
    getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.mode" ? mode : "");
    await runAiOpsScanWorkerOnce();
    expect(vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data.actions).toContainEqual(expect.objectContaining(saved));
    expect(prisma.job.update).not.toHaveBeenCalled();
  });

  it.each([
    ["recommendation", "autonomous", "recommendation"], ["autonomous", "recommendation", "recommendation"],
  ])("honors a manual %s request under global %s and records the actor", async (requested, global, effective) => {
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "manual", createdBy: "operator", payload: { reason: "manual", mode: requested } });
    getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.mode" ? global : "");
    backupFailureCountMock.mockResolvedValue(1);
    await runAiOpsScanWorkerOnce("manual");
    expect(prisma.aiOpsLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ mode: effective, triggeredById: "operator" }) });
    expect(alertJobs()).toHaveLength(0);
  });

});
