import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  jobMocks, backupFailureCountMock, getSettingMock, providerFindFirstMock, sendChatRequestMock,
  alertJobs, boundProvider, configureProvider, platformLocale,
} from "./scan-worker-fixture";
import { AI_OPS_SCAN_LEASE_MS } from "../scan-queue";
import { runAiOpsScanWorkerOnce } from "../scan-worker";
import { prisma } from "@/lib/db";
import { providerConfigurationVersion, serializeAiOpsProviderBinding } from "../provider-binding";

describe("runAiOpsScanWorkerOnce", () => {
  it("bounds successful provider bytes before JSON parsing and withholds actions on overflow", async () => {
    configureProvider("autonomous");
    backupFailureCountMock.mockResolvedValue(1);
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); }, cancel }));
    sendChatRequestMock.mockResolvedValue({ providerType: "OPENAI", response });
    await runAiOpsScanWorkerOnce("manual");
    expect(cancel).toHaveBeenCalledOnce();
    const report = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(report.providerHealth).toMatchObject({ state: "failed" });
    expect(alertJobs()).toHaveLength(0);
  });

  it("uses the configured provider for analysis and records it on the scan log", async () => {
    configureProvider("recommendation");
    sendChatRequestMock.mockResolvedValue({
      providerType: "OPENAI_COMPATIBLE",
      response: Response.json({ choices: [{ message: { content: "Prioritize the failed backup." } }] }),
    });
    backupFailureCountMock.mockResolvedValue(1);

    await expect(runAiOpsScanWorkerOnce("manual")).resolves.toBe(true);

    expect(sendChatRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "provider-1",
        model: "ops-model",
        stream: false,
      }),
      boundProvider,
      expect.any(AbortSignal),
    );
    expect(vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data.providerHealth).toMatchObject({
      state: "success", providerName: boundProvider.name, model: boundProvider.defaultModel,
      analysisLength: "Prioritize the failed backup.".length,
    });
    const completedLog = jobMocks.completeJob.mock.calls[0]?.[2] as {
      logId?: string;
    };
    expect(completedLog.logId).toBeTruthy();
    expect(prisma.aiOpsLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ providerId: "provider-1" }),
      }),
    );
    expect(jobMocks.failJob).not.toHaveBeenCalled();
  });
  it("tells the provider which checks ran and answers in the platform language", async () => {
    configureProvider("recommendation", "glm-5.3");
    sendChatRequestMock.mockResolvedValue({ providerType: "OPENAI_COMPATIBLE", response: Response.json({ choices: [{ message: { content: "所有检查均通过。" } }] }) });
    await runAiOpsScanWorkerOnce("manual");
    const request = sendChatRequestMock.mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> };
    const payload = JSON.parse(request.messages[1]!.content) as { checks: string[]; signals: unknown[] };
    // A healthy scan sends no signals: the checks say what that silence means.
    expect(payload.signals).toEqual([]);
    expect(payload.checks.length).toBeGreaterThanOrEqual(7);
    expect(payload.checks.some((check) => check.includes("Backups"))).toBe(true);
    expect(request.messages[0]!.content).toContain("An empty `signals` list means every check ran and passed");
    expect(request.messages[0]!.content).toContain("scan.incomplete");
    expect(request.messages[0]!.content).toContain("Simplified Chinese");

    platformLocale.value = "en";
    sendChatRequestMock.mockClear();
    await runAiOpsScanWorkerOnce("manual");
    expect((sendChatRequestMock.mock.calls[0]![0] as { messages: Array<{ content: string }> }).messages[0]!.content).toContain("Write the answer in English.");
    platformLocale.value = "zh";
  });

  it("gives reasoning models room to answer and reports a budget spent on thinking", async () => {
    configureProvider("recommendation", "glm-5.3");
    sendChatRequestMock.mockResolvedValue({ providerType: "OPENAI_COMPATIBLE", response: Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] }) });
    await runAiOpsScanWorkerOnce("manual");
    expect(sendChatRequestMock.mock.calls[0]![0].max_tokens).toBeGreaterThanOrEqual(2000);
    let data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(data.providerHealth).toMatchObject({ state: "failed" });
    expect(data.findings).toEqual(expect.arrayContaining([expect.objectContaining({ source: "ai.provider" })]));

    sendChatRequestMock.mockResolvedValue({ providerType: "OPENAI_COMPATIBLE", response: Response.json({ choices: [{ finish_reason: "length", message: { content: "Check the backup first" } }] }) });
    await runAiOpsScanWorkerOnce("manual");
    data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(data.providerHealth).toMatchObject({ state: "success" });
    expect(data.notes).toContain("Check the backup first\n\n[…]");
  });

  it("preserves deterministic findings and withholds autonomous actions when the provider rejects access", async () => {
    configureProvider("autonomous", "ops-model");
    sendChatRequestMock.mockRejectedValue(new Error("403 insufficient balance secret-upstream-text"));
    backupFailureCountMock.mockResolvedValue(1);
    await expect(runAiOpsScanWorkerOnce("manual")).resolves.toBe(true);
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    expect(jobMocks.completeJob).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ status: "warning" }), 1);
    const update = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(update.findings).toEqual(expect.arrayContaining([expect.objectContaining({ source: "ai.provider" }), expect.objectContaining({ source: expect.stringContaining("backup") })]));
    expect(JSON.stringify(update)).not.toContain("secret-upstream-text");
    expect(update.actions).toEqual(expect.arrayContaining([expect.objectContaining({ executed: false })]));
  });

  it("preserves deterministic findings when the configured provider is disabled or deleted", async () => {
    getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.provider" ? "missing-provider" : "autonomous");
    backupFailureCountMock.mockResolvedValue(1);
    await runAiOpsScanWorkerOnce("manual");
    expect(sendChatRequestMock).not.toHaveBeenCalled();
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    const data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
    expect(data.providerHealth).toMatchObject({ state: "unavailable", failureKind: "configuration" });
    expect(data.findings).toEqual(expect.arrayContaining([expect.objectContaining({ source: "ai.provider" }), expect.objectContaining({ source: expect.stringContaining("backup") })]));
    expect(data.actions).toEqual(expect.arrayContaining([expect.objectContaining({ executed: false })]));
  });

});

describe("autonomous actions and provider recovery", () => {
  describe("autonomous action dispatch", () => {
    const analysis = () => ({
      providerType: "OPENAI_COMPATIBLE",
      response: Response.json({ choices: [{ message: { content: "Review the failed backup." } }] }),
    });

    beforeEach(() => {
      configureProvider("autonomous", "ops-model");
      backupFailureCountMock.mockResolvedValue(1);
      jobMocks.enqueueJob.mockClear();
    });

    it.each([
      { mode: "recommendation", executions: 0 },
      { mode: "autonomous", executions: 1 },
    ])("uses the persisted $mode mode after provider analysis", async ({ mode, executions }) => {
      const reply = Promise.withResolvers<ReturnType<typeof analysis>>();
      sendChatRequestMock.mockReturnValue(reply.promise);
      const scan = runAiOpsScanWorkerOnce("manual");
      await vi.waitFor(() => expect(sendChatRequestMock).toHaveBeenCalledOnce());
      getSettingMock.mockImplementation(async (key: string) => key === "ai.ops.mode" ? mode : key === "ai.ops.provider" ? boundProvider.id : serializeAiOpsProviderBinding(boundProvider));
      reply.resolve(analysis());
      await scan;

      expect(alertJobs()).toHaveLength(executions);
      const data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
      expect(data.findings).toEqual([expect.objectContaining({ id: "backup.failure" })]);
      expect(data.notes).toContain("Review the failed backup.");
      expect(data.actions).toEqual([expect.objectContaining({ action: "alert.evaluate", executed: executions === 1 })]);
    });

    it.each(["returns an analysis", "rejects the request"])("keeps diagnostics when the lease expires and the provider %s", async (outcome) => {
      vi.useFakeTimers();
      jobMocks.heartbeatJob.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
      const reply = Promise.withResolvers<ReturnType<typeof analysis>>();
      sendChatRequestMock.mockReturnValue(reply.promise);
      const scan = runAiOpsScanWorkerOnce("manual");
      await vi.advanceTimersByTimeAsync(0);
      const signal = sendChatRequestMock.mock.calls[0]![2] as AbortSignal;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(AI_OPS_SCAN_LEASE_MS);
      expect(signal.aborted).toBe(true);
      if (outcome === "returns an analysis") reply.resolve(analysis());
      else reply.reject(signal.reason);
      await scan;

      expect(alertJobs()).toHaveLength(0);
      expect(jobMocks.completeJob).not.toHaveBeenCalled();
      expect(jobMocks.failJob).not.toHaveBeenCalled();
      const data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
      expect(data.findings).toEqual([expect.objectContaining({ id: "backup.failure" })]);
      expect(data.actions).toEqual([expect.objectContaining({ action: "alert.evaluate", executed: false, result: expect.stringContaining("lease") })]);
      if (outcome === "returns an analysis") expect(data.notes).toContain("Review the failed backup.");
      else expect(data.providerHealth).toBeUndefined();
    });

    it("stops before scanning if the first heartbeat already lost the lease", async () => {
      jobMocks.heartbeatJob.mockResolvedValueOnce({ count: 0 });
      await runAiOpsScanWorkerOnce("manual");
      expect(sendChatRequestMock).not.toHaveBeenCalled();
      expect(alertJobs()).toHaveLength(0);
      expect(jobMocks.completeJob).not.toHaveBeenCalled();
      expect(jobMocks.failJob).not.toHaveBeenCalled();
    });

    it("checks the lease again when the dispatch mode read returns autonomous", async () => {
      vi.useFakeTimers();
      jobMocks.heartbeatJob.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
      const mode = Promise.withResolvers<string>();
      const readDispatchMode = vi.fn(() => mode.promise);
      sendChatRequestMock.mockImplementationOnce(async () => {
        getSettingMock.mockImplementation(readDispatchMode);
        return analysis();
      });
      const scan = runAiOpsScanWorkerOnce("manual");
      await vi.advanceTimersByTimeAsync(0);
      expect(readDispatchMode).toHaveBeenCalledWith("ai.ops.mode");
      const signal = sendChatRequestMock.mock.calls[0]![2] as AbortSignal;
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(AI_OPS_SCAN_LEASE_MS);
      expect(signal.aborted).toBe(true);
      mode.resolve("autonomous");
      await scan;

      expect(alertJobs()).toHaveLength(0);
      const data = vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data;
      expect(data.notes).toContain("Review the failed backup.");
      expect(data.actions).toEqual([expect.objectContaining({ executed: false, result: expect.stringContaining("lease") })]);
    });
  });

  it.each(["fingerprint", "legacy-timestamp"])("honours a %s cooldown after discovery and allows a manual retry", async (format) => {
    configureProvider("recommendation", "ops-model");
    // Each scan checks for a completed job report before looking up provider health.
    const refreshed = { ...boundProvider, updatedAt: new Date(), availableModels: '["discovered"]' };
    providerFindFirstMock.mockResolvedValue(refreshed);
    expect(providerConfigurationVersion(refreshed)).toBe(providerConfigurationVersion(boundProvider));
    expect(providerConfigurationVersion({ ...boundProvider, apiKey: "rotated" })).not.toBe(providerConfigurationVersion(refreshed));
    const history = { providerHealth: {
      state: "failed", configurationVersion: format === "legacy-timestamp" ? "2026-01-01T00:00:00.000Z" : providerConfigurationVersion(boundProvider),
      consecutiveFailures: 2, failureKind: "quota",
      httpStatus: 403, retryAt: new Date(Date.now() + 86_400_000).toISOString(),
    } };
    vi.mocked(prisma.aiOpsLog.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce(history as never)
      .mockResolvedValueOnce(null).mockResolvedValueOnce(history as never);
    jobMocks.claimNextJob.mockResolvedValueOnce({ id: "scheduled-job", payload: { reason: "interval" } });
    await runAiOpsScanWorkerOnce("interval");
    expect(sendChatRequestMock).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data.providerHealth).toMatchObject({
      state: "cooldown", consecutiveFailures: 2, configurationVersion: providerConfigurationVersion(refreshed),
    });
    jobMocks.findFirst.mockResolvedValue(null);
    sendChatRequestMock.mockResolvedValue({ providerType: "OPENAI_COMPATIBLE", response: Response.json({ choices: [{ message: { content: "Recovered" } }] }) });
    await runAiOpsScanWorkerOnce("manual");
    expect(sendChatRequestMock).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.aiOpsLog.update).mock.calls.at(-1)![0].data.providerHealth).toMatchObject({ state: "success", consecutiveFailures: 0, retryAt: null });
  });

});
