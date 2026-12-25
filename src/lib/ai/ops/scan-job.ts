import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { Prisma } from "@prisma/client";
import { analysisMarker } from "./scan-report";
import { pruneAiOpsLogs } from "./retention";
import { prisma } from "@/lib/db";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { defineJob, type JobAttemptContext } from "@/lib/job/runner";
import type { Claim } from "@/lib/job/claim-context";
import { AI_OPS_SCAN_JOB_TYPE, type AiOpsRecommendedAction } from "./types";
import { loadBoundAiOpsProvider, providerConfigurationVersion, readAiOpsSettings } from "./provider-binding";
import {
  SCAN_LEASE_LOST,
  createAiOpsLog,
  completeScan,
  findCompletedScanForJob,
  type CompleteScanInput,
} from "./service";
import { executeScanAction, scanActionReceipts } from "./action-executor";
import { failedProviderHealth, parseProviderHealth, type AiOpsProviderHealth } from "./provider-health";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import {
  logger,
  AI_OPS_SCAN_LEASE_MS,
  AI_OPS_SCAN_WORKER_ID,
  AI_OPS_SCAN_QUEUE_POLL_MS,
  AI_OPS_SCAN_STATE_KEY,
  requestAiOpsScan,
} from "./scan-queue";
import { collectSystemHealthSignals } from "./scan-signals";
import { requestProviderAnalysis, buildExplainableReport, buildScan } from "./scan-analysis";

const retryAfterMs = 60 * 60 * 1000;

async function analyzeProvider(
  providerId: string | null, payloadReason: string, signal: AbortSignal,
  signals: Awaited<ReturnType<typeof collectSystemHealthSignals>>,
) {
  let providerAnalysis: string | null = null;
  let providerDegraded = false;
  let providerHealth: AiOpsProviderHealth | null = null;
  const [latest, defaults] = providerId ? await Promise.all([
    prisma.aiOpsLog.findFirst({
      where: { providerId, completedAt: { not: null }, providerHealth: { not: Prisma.DbNull } },
      orderBy: { completedAt: "desc" }, select: { providerHealth: true },
    }),
    getPlatformDefaults(),
  ]) : [null, null];
  // Revalidate last, then send this credential snapshot. Looking up the
  // provider again inside the chat adapter could switch destinations.
  const provider = providerId ? await loadBoundAiOpsProvider(providerId) : null;
  if (providerId && !provider) {
    providerDegraded = true;
    providerHealth = { state: "unavailable", configurationVersion: "unavailable", consecutiveFailures: 0, failureKind: "configuration", httpStatus: null, retryAt: null };
  }
  if (provider && defaults && !signal.aborted) {
    const configurationVersion = providerConfigurationVersion(provider);
    const saved = parseProviderHealth(latest?.providerHealth);
    // Older reports stored updatedAt. A model-list refresh could change it without a credential
    // change. Carry that provider's existing backoff through the upgrade, then use the fingerprint.
    const timestampVersion = saved && /^\d{4}-\d{2}-\d{2}T/.test(saved.configurationVersion);
    const previous = saved && (saved.configurationVersion === configurationVersion || timestampVersion)
      ? saved : null;
    const coolingDown = payloadReason !== "manual" && previous?.retryAt && Date.parse(previous.retryAt) > Date.now();
    if (coolingDown) {
      providerDegraded = true;
      providerHealth = { ...previous, configurationVersion, state: "cooldown" };
    } else {
      try {
        providerAnalysis = await requestProviderAnalysis(provider, signals, signal, defaults.locale);
        providerHealth = {
          state: "success", configurationVersion, consecutiveFailures: 0, failureKind: null, httpStatus: null, retryAt: null,
          providerName: provider.name, model: provider.defaultModel, analysisLength: providerAnalysis.length,
        };
      } catch (error) {
        if (!signal.aborted) {
          providerDegraded = true;
          providerHealth = {
            ...failedProviderHealth(error, configurationVersion, previous),
            providerName: provider.name, model: provider.defaultModel,
          };
          logger.warn("AI provider analysis unavailable; retaining deterministic scan", { providerId: provider.id, httpStatus: providerHealth.httpStatus, failureKind: providerHealth.failureKind, retryAt: providerHealth.retryAt });
        }
      }
    }
  }
  return { providerHealth, providerDegraded, providerAnalysis };
}

type ScanAttempt = {
  aiOpsLogId: string | null;
  reportSaved: boolean;
  payloadReason: string;
};

function readPayload({ job, reason }: JobAttemptContext, notes?: string | null) {
  const jobPayload =
    job.payload &&
    typeof job.payload === "object" &&
    !Array.isArray(job.payload)
      ? job.payload
      : {};
  const payloadReason =
    typeof jobPayload.reason === "string" && jobPayload.reason.trim()
      ? jobPayload.reason.trim()
      : reason;
  const operatorNotes =
    typeof jobPayload.notes === "string" && jobPayload.notes.trim()
      ? jobPayload.notes.trim()
      : typeof notes === "string" && notes.trim()
        ? notes.trim()
        : null;
  const initialNotes = operatorNotes
    ? `scan reason=${payloadReason}; notes=${operatorNotes}`
    : `scan reason=${payloadReason}`;
  return { jobPayload, payloadReason, operatorNotes, initialNotes };
}

async function saveScan(context: JobAttemptContext, state: ScanAttempt, notes?: string | null) {
  const { job, checkpoint, signal } = context;
  const { jobPayload, payloadReason, operatorNotes, initialNotes } = readPayload(context, notes);
  state.payloadReason = payloadReason;
  const lastAttempt = job.attempts >= job.maxAttempts;
  // If the worker dies as soon as its report commits, the expired-lease
  // reaper must still be able to claim the Job to acknowledge that report.
  const reserveAcknowledgement = async (db: Pick<Prisma.TransactionClient, "job">) => {
    const saved = await db.job.updateMany({
      where: { id: job.id, workerId: AI_OPS_SCAN_WORKER_ID, status: "RUNNING", attempts: job.attempts,
        maxAttempts: job.maxAttempts, leaseExpiresAt: { gt: new Date() } },
      data: { maxAttempts: { increment: 1 } },
    });
    if (!saved.count) throw new LeaseLostError(job.id);
  };

  const previousScan = await findCompletedScanForJob(job.id);
  if (previousScan) {
    state.reportSaved = true;
    if (lastAttempt) await reserveAcknowledgement(prisma);
    return previousScan;
  }
  const snapshot = await readAiOpsSettings().then(
    (settings) => ({ ok: true as const, settings }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const mode = snapshot.ok && jobPayload.mode !== "recommendation" ? snapshot.settings.mode : "recommendation";
  const providerId = snapshot.ok && snapshot.settings.providerId || null;
  const log = await checkpoint(async tx => {
    // The locked Job identifies the current attempt. Any earlier running log
    // (including one without an attempt ID from an older worker) lost its lease.
    await tx.aiOpsLog.updateMany({
      where: { jobId: job.id, status: "running", completedAt: null },
      data: { status: "skipped", completedAt: new Date(), errorMessage: SCAN_LEASE_LOST },
    });
    return createAiOpsLog({
      jobId: job.id, attempt: job.attempts,
      triggerType: ["interval", "startup", "scheduled"].includes(payloadReason) ? "scheduled" : "manual",
      mode, triggeredById: payloadReason === "manual" ? job.createdBy ?? null : null,
      providerId, notes: initialNotes,
    }, tx);
  });
  state.aiOpsLogId = log.id;
  if (!snapshot.ok) throw snapshot.error;
  const settings = snapshot.settings;

  const signals = await collectSystemHealthSignals();
  const {
    findings,
    actions: plannedActions,
    status,
  } = buildScan(mode, signals);
  const { providerHealth, providerDegraded, providerAnalysis } = await analyzeProvider(providerId, payloadReason, signal, signals);
  if (providerDegraded) findings.push({ id: "ai.provider-unavailable", severity: "warning", title: "AI provider unavailable", body: "Rule-based scan results were preserved. Check provider configuration, access and balance; autonomous actions were withheld.", source: "ai.provider" });
  let actions = plannedActions;
  // A successful cleanup removes its own finding. A retry still owes the operator that receipt.
  const receipts = scanActionReceipts(jobPayload.actionReceipts);
  if (mode === "autonomous") {
    const pending = plannedActions.filter((action) => !receipts.some((saved) => saved.id === action.id));
    actions = [...receipts];
    for (const action of pending) {
      const current = signal.aborted || providerDegraded ? null : await readAiOpsSettings();
      const dispatchMode = current?.providerId === settings.providerId && current.binding === settings.binding ? current.mode : null;
      if (!signal.aborted && dispatchMode === "autonomous") {
        actions.push(await executeScanAction(job.id, AI_OPS_SCAN_WORKER_ID, job.attempts, action, signal, settings));
      } else {
        const result = signal.aborted ? "Withheld because the scan lost its job lease"
          : providerDegraded ? "Withheld because provider analysis is unavailable" : "Withheld because AI Ops is in recommendation mode";
        actions.push({ ...action, executed: false, result });
      }
    }
  } else if (receipts.length) {
    const recommendations = (plannedActions as AiOpsRecommendedAction[]).filter((action) =>
      !receipts.some((saved) => saved.id === action.id.replace(/\.reco$/, ".autonomous")));
    actions = [...recommendations, ...receipts.map((saved) => ({ ...saved, requiresApproval: false }))];
  }

  const report = buildExplainableReport(mode, signals, actions);
  const completedNotes = [
    `ai.ops.scan reason=${payloadReason}`,
    ...(operatorNotes ? [`operatorNotes=${operatorNotes}`] : []),
    report,
  ].join("\n") + (providerAnalysis ? analysisMarker + providerAnalysis : "");
  const reportToSave: CompleteScanInput = {
    logId: log.id,
    status: signal.aborted ? "skipped" : providerDegraded ? "warning" : status,
    findings,
    actions,
    notes: completedNotes,
    providerHealth,
    errorMessage: signal.aborted ? SCAN_LEASE_LOST : providerDegraded ? encodeStructuredMessage({ code: "backend.ai.providerUnavailable" }) : null,
  };
  if (signal.aborted) {
    await completeScan(reportToSave);
    throw new LeaseLostError(job.id);
  }
  const completed = await checkpoint(async tx => {
    if (lastAttempt) await reserveAcknowledgement(tx);
    return completeScan(reportToSave, tx);
  });
  state.aiOpsLogId = null;
  state.reportSaved = true;
  return completed;
}

// A committed report may be acknowledged again without consuming a scan attempt.
async function deferAcknowledgement(error: unknown, claim: Claim, schedule: () => void) {
  const message = error instanceof Error ? error.message : encodeStructuredMessage({ code: "backend.stored.scanFailed" });
  const updated = await prisma.job.updateMany({
    where: { ...claim, status: "RUNNING", leaseExpiresAt: { gt: new Date() } },
    data: {
      status: "PENDING", availableAt: new Date(Date.now() + retryAfterMs),
      attempts: { decrement: 1 }, workerId: null, workerHeartbeatAt: null,
      leaseExpiresAt: null, errorMessage: limitStoredMessage(message),
    },
  });
  if (updated.count) {
    schedule();
    logger.error("AI ops scan acknowledgement deferred", { jobId: claim.id, error: localizeStoredSentence(message, "en") });
  }
  return updated;
}

export async function runScanTick(
  scheduleNextAiOpsScan: () => void,
  reason: string,
  options?: { notes?: string | null; claimOnly?: boolean },
): Promise<boolean> {
  const state: ScanAttempt = { aiOpsLogId: null, reportSaved: false, payloadReason: reason };
  const worker = defineJob({
    type: AI_OPS_SCAN_JOB_TYPE,
    workerId: AI_OPS_SCAN_WORKER_ID,
    globalKey: AI_OPS_SCAN_STATE_KEY,
    leaseMs: AI_OPS_SCAN_LEASE_MS,
    intervalMs: AI_OPS_SCAN_QUEUE_POLL_MS,
    progress: encodeStructuredMessage({ code: "backend.stored.progress.healthSignals" }),
    runningProgress: encodeStructuredMessage({ code: "backend.stored.progress.aiOpsScan" }),
    keepLatest: 25,
    retryAfterMs,
    onBusy: () => logger.warn("Skipping AI ops scan tick because a previous tick is still running", { reason }),
    async beforePoll() {
      if (!options?.claimOnly) await requestAiOpsScan(reason, options?.notes);
    },
    async run(context) {
      const completed = await saveScan(context, state, options?.notes);
      const result = {
        logId: completed.id,
        mode: completed.mode,
        findingCount: completed.findings.length,
        actionCount: completed.actions.length,
        status: completed.status,
        reason: state.payloadReason,
      };
      return {
        result,
        async afterComplete() {
          logger.info("AI ops daily scan complete", { jobId: context.job.id, ...result });
          const pruned = await pruneAiOpsLogs(completed.id).catch(() => null);
          if (pruned?.count) logger.info("AI ops log retention pruned old logs", { pruned: pruned.count });
        },
      };
    },
    async onLeaseLost() {
      const { aiOpsLogId } = state;
      if (aiOpsLogId) await prisma.aiOpsLog.updateMany({
        where: { id: aiOpsLogId, status: "running", completedAt: null },
        data: { status: "skipped", completedAt: new Date(), errorMessage: SCAN_LEASE_LOST },
      });
    },
    recoverCompletion: (error, claim) => deferAcknowledgement(error, claim, scheduleNextAiOpsScan),
    async onError(error, job, claim) {
      const { aiOpsLogId } = state;
      const message =
        error instanceof Error ? error.message : encodeStructuredMessage({ code: "backend.stored.scanFailed" });
      if (aiOpsLogId) {
        try {
          const failed = await prisma.aiOpsLog.updateMany({
            where: { id: aiOpsLogId, status: "running", completedAt: null },
            data: { status: "error", completedAt: new Date(), errorMessage: limitStoredMessage(message) },
          });
          // A lost database reply can also mean completeScan committed.
          if (failed.count === 0) state.reportSaved = Boolean(await findCompletedScanForJob(job.id));
        } catch {
          // best-effort — avoid leaving log stuck in running
        }
      }
      if (state.reportSaved) {
        return { settle: () => deferAcknowledgement(error, claim, scheduleNextAiOpsScan) };
      }
      logger.error("AI ops scan failed", { jobId: job.id, reason: state.payloadReason, error: localizeStoredSentence(message, "en") });
      return { retryError: limitStoredMessage(message) };
    },
    afterFailure: scheduleNextAiOpsScan,
  });
  return worker.runNext(reason);
}
