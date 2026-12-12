import { Prisma } from "@prisma/client";
import { pruneAiOpsLogs } from "./retention";
import { prisma } from "@/lib/db";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { claimNextJob, completeJob, failJob, heartbeatJob, pruneCompletedJobsByType } from "@/lib/job/service";
import { t } from "@/lib/i18n/service-translations";
import { getSingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";
import { AI_OPS_SCAN_JOB_TYPE, type AiOpsRecommendedAction } from "./types";
import { loadBoundAiOpsProvider, providerConfigurationVersion, readAiOpsSettings } from "./provider-binding";
import {
  SCAN_LEASE_LOST,
  createAiOpsLog,
  completeScan,
  findCompletedScanForJob,
  type CompleteScanInput,
} from "./service";
import { executeScanAction, lockScanAttempt, scanActionReceipts } from "./action-executor";
import { failedProviderHealth, parseProviderHealth, type AiOpsProviderHealth } from "./provider-health";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import {
  logger,
  AI_OPS_SCAN_LEASE_MS,
  AI_OPS_SCAN_WORKER_ID,
  type AiOpsScanWorkerState,
  AI_OPS_SCAN_STATE_KEY,
  enqueueScanJob,
} from "./scan-queue";
import { collectSystemHealthSignals } from "./scan-signals";
import { requestProviderAnalysis, buildExplainableReport, buildScan } from "./scan-analysis";

export async function runScanTick(
  scheduleNextAiOpsScan: () => void,
  reason: string,
  options?: { notes?: string | null; claimOnly?: boolean },
): Promise<boolean> {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (state.running) {
    logger.warn(
      "Skipping AI ops scan tick because a previous tick is still running",
      {
        reason,
      },
    );
    return false;
  }
  state.running = true;
  try {
    if (!options?.claimOnly) await enqueueScanJob(reason, options?.notes);
    const job = await claimNextJob({
      workerId: AI_OPS_SCAN_WORKER_ID,
      types: [AI_OPS_SCAN_JOB_TYPE],
      leaseMs: AI_OPS_SCAN_LEASE_MS,
    });
    if (!job) return false;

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
        : typeof options?.notes === "string" && options.notes.trim()
          ? options.notes.trim()
          : null;
    const initialNotes = operatorNotes
      ? `scan reason=${payloadReason}; notes=${operatorNotes}`
      : `scan reason=${payloadReason}`;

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

    let aiOpsLogId: string | null = null;
    let reportSaved = false;
    try {
      const initialHeartbeat = await heartbeatJob(job.id, AI_OPS_SCAN_WORKER_ID, {
        leaseMs: AI_OPS_SCAN_LEASE_MS,
        progress: "Collecting system health signals",
      });
      if (initialHeartbeat.count === 0) throw new LeaseLostError(job.id);
      const completed = await runWithLeaseHeartbeat({
        jobId: job.id,
        leaseMs: AI_OPS_SCAN_LEASE_MS,
        heartbeat: () => heartbeatJob(job.id, AI_OPS_SCAN_WORKER_ID, {
          leaseMs: AI_OPS_SCAN_LEASE_MS,
          progress: "Running AI operations scan",
        }),
        run: async (signal) => {
          const previousScan = await findCompletedScanForJob(job.id);
          if (previousScan) {
            reportSaved = true;
            if (lastAttempt) await reserveAcknowledgement(prisma);
            return previousScan;
          }
          const snapshot = await readAiOpsSettings().then(
            (settings) => ({ ok: true as const, settings }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          const mode = snapshot.ok && jobPayload.mode !== "recommendation" ? snapshot.settings.mode : "recommendation";
          const providerId = snapshot.ok && snapshot.settings.providerId || null;
          const log = await prisma.$transaction(async (tx) => {
            await lockScanAttempt(tx, job.id, AI_OPS_SCAN_WORKER_ID, job.attempts);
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
          aiOpsLogId = log.id;
          if (!snapshot.ok) throw snapshot.error;
          const settings = snapshot.settings;

          const signals = await collectSystemHealthSignals();
          const {
            findings,
            actions: plannedActions,
            status,
          } = buildScan(mode, signals);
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
                providerHealth = { state: "success", configurationVersion, consecutiveFailures: 0, failureKind: null, httpStatus: null, retryAt: null };
              } catch (error) {
                if (!signal.aborted) {
                  providerDegraded = true;
                  providerHealth = failedProviderHealth(error, configurationVersion, previous);
                  logger.warn("AI provider analysis unavailable; retaining deterministic scan", { providerId: provider.id, httpStatus: providerHealth.httpStatus, failureKind: providerHealth.failureKind, retryAt: providerHealth.retryAt });
                }
              }
            }
          }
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
          const completedNotes = operatorNotes
            ? `ai.ops.scan reason=${payloadReason}\noperatorNotes=${operatorNotes}\n${report}${providerAnalysis ? `\nproviderAnalysis:\n${providerAnalysis}` : ""}`
            : `ai.ops.scan reason=${payloadReason}\n${report}${providerAnalysis ? `\nproviderAnalysis:\n${providerAnalysis}` : ""}`;
          const reportToSave: CompleteScanInput = {
            logId: log.id,
            status: signal.aborted ? "skipped" : providerDegraded ? "warning" : status,
            findings,
            actions,
            notes: completedNotes,
            providerHealth,
            errorMessage: signal.aborted ? SCAN_LEASE_LOST : providerDegraded ? t("backend.ai.providerUnavailable") : null,
          };
          if (signal.aborted) {
            await completeScan(reportToSave);
            throw new LeaseLostError(job.id);
          }
          const completed = await prisma.$transaction(async (tx) => {
            await lockScanAttempt(tx, job.id, AI_OPS_SCAN_WORKER_ID, job.attempts);
            if (lastAttempt) await reserveAcknowledgement(tx);
            return completeScan(reportToSave, tx);
          });
          reportSaved = true;
          aiOpsLogId = null;
          return completed;
        },
      });

      const acknowledged = await completeJob(job.id, AI_OPS_SCAN_WORKER_ID, {
        logId: completed.id,
        mode: completed.mode,
        findingCount: completed.findings.length,
        actionCount: completed.actions.length,
        status: completed.status,
        reason: payloadReason,
      });
      if (acknowledged.count === 0) throw new LeaseLostError(job.id);
      logger.info("AI ops daily scan complete", {
        jobId: job.id,
        logId: completed.id,
        mode: completed.mode,
        findingCount: completed.findings.length,
        actionCount: completed.actions.length,
      });

      // Retention: prune old AI ops logs (AI_OPS_LOG_RETENTION_KEEP)
      try {
        const result = await pruneAiOpsLogs(completed.id);
        if (result.count) logger.info("AI ops log retention pruned old logs", { pruned: result.count });
      } catch {
        // Retention is best-effort; don't fail the scan
      }

      // Also prune old completed scan jobs (keep latest 25)
      try {
        await pruneCompletedJobsByType({
          type: AI_OPS_SCAN_JOB_TYPE,
          keepLatest: 25,
        });
      } catch {
        // best-effort
      }

      return true;
    } catch (error) {
      // The heartbeat runner reports lease loss after the callback saves its diagnostics.
      // Leave the durable job to its owner and keep this scan's findings intact.
      if (error instanceof LeaseLostError) {
        if (aiOpsLogId) await prisma.aiOpsLog.updateMany({
          where: { id: aiOpsLogId, status: "running", completedAt: null },
          data: { status: "skipped", completedAt: new Date(), errorMessage: SCAN_LEASE_LOST },
        });
        return true;
      }
      const message =
        error instanceof Error ? error.message : "AI ops scan failed";
      if (aiOpsLogId) {
        try {
          const failed = await prisma.aiOpsLog.updateMany({
            where: { id: aiOpsLogId, status: "running", completedAt: null },
            data: { status: "error", completedAt: new Date(), errorMessage: message.slice(0, 2000) },
          });
          // A lost database reply can also mean completeScan committed.
          if (failed.count === 0) reportSaved = Boolean(await findCompletedScanForJob(job.id));
        } catch {
          // best-effort — avoid leaving log stuck in running
        }
      }
      const retryAfterMs = 60 * 60 * 1000;
      if (reportSaved) {
        // A failed acknowledgement consumes no scan attempt. Even on the last
        // attempt the queue can claim this Job again to acknowledge the report.
        await prisma.job.updateMany({
          where: { id: job.id, status: "RUNNING", workerId: AI_OPS_SCAN_WORKER_ID, attempts: job.attempts },
          data: {
            status: "PENDING", availableAt: new Date(Date.now() + retryAfterMs),
            attempts: { decrement: 1 }, workerId: null, workerHeartbeatAt: null,
            leaseExpiresAt: null, errorMessage: message.slice(0, 2000),
          },
        });
      } else {
        await failJob(job.id, AI_OPS_SCAN_WORKER_ID, message.slice(0, 2000), { retryAfterMs });
      }
      // Wake for that retry, whichever path ran this scan (startup, manual,
      // scheduled): the timer otherwise slept until the next daily slot.
      scheduleNextAiOpsScan();
      logger.error(reportSaved ? "AI ops scan acknowledgement deferred" : "AI ops scan failed", {
        reason: payloadReason,
        jobId: job.id,
        error: message,
      });
      return true;
    }
  } finally {
    state.running = false;
  }
}
