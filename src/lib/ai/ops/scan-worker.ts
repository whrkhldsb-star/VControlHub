/**
 * TR-032 E02: Smart AI ops — daily scan worker.
 *
 * Schedules a `ai.ops.scan` durable job for the next 02:00 in APP_TIME_ZONE
 * (the deployment's wall clock, not the host's local zone — see
 * src/lib/datetime/time-zone.ts). The scan logic
 * (calling the AI provider, collecting findings) is intentionally
 * minimal for v1: it surfaces known system-health signals (CPU, memory,
 * disk, alert-rule noise) and writes a `AiOpsLog` row so the UI has
 * findings and optionally asks the configured AI provider to explain and
 * prioritize those facts. Provider output never expands the action allow-list.
 *
 * Pattern: same shape as `src/lib/cost/snapshot-worker.ts` and
 * `src/lib/operation-task/retention-worker.ts`.
 *   - durable job type `ai.ops.scan`
 *   - claimNextJob / heartbeatJob / completeJob / failJob
 *   - next-local-time setTimeout + fire-once-on-startup
 *   - globalThis state mirror for re-entrancy
 */
import { Prisma } from "@prisma/client";
import { migrateLegacyProviderKeys } from "../service-crud";
import { recoverPendingKnowledgeDocuments } from "../knowledge";
import { planJobCleanup, pruneAiOpsLogs } from "./retention";
import { prisma } from "@/lib/db";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { APP_TIME_ZONE, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { LeaseLostError, runWithLeaseHeartbeat } from "@/lib/job/heartbeat-runner";
import { computeLeaseMs } from "@/lib/job/lease";
import {
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  heartbeatJob,
  pruneCompletedJobsByType,
} from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { t } from "@/lib/i18n/service-translations";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { sendChatRequestToProvider } from "@/lib/ai/service-runtime";
import { getSingletonIntervalWorkerState, type SingletonIntervalWorkerState } from "@/lib/workers/singleton-interval-worker";

import {
  AI_OPS_DEFAULT_SCHEDULE_HOUR,
  AI_OPS_SCAN_JOB_TYPE,
  type AiOpsExecutedAction,
  type AiOpsFinding,
  type AiOpsFindingSeverity,
  type AiOpsMode,
  type AiOpsRecommendedAction,
} from "./types";
import { loadBoundAiOpsProvider, providerConfigurationVersion, readAiOpsSettings } from "./provider-binding";
import { acknowledgeableScan, SCAN_LEASE_LOST, createAiOpsLog, completeScan, findCompletedScanForJob, type CompleteScanInput } from "./service";
import { executeScanAction, lockScanAttempt, scanActionReceipts } from "./action-executor";
import { failedProviderHealth, parseProviderHealth, type AiOpsProviderHealth } from "./provider-health";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";

const logger = createLogger("ai-ops-scan-worker");

export const AI_OPS_SCAN_LEASE_MS = computeLeaseMs("ai-ops-scan");
const AI_OPS_SCAN_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:ai-ops-scan:${process.pid}`;

type AiOpsScanWorkerState = SingletonIntervalWorkerState & { dailyDueAt?: number };
// Same singleton state as the interval workers, but driven by a setTimeout chain toward the next daily slot (scheduleNextAiOpsScan).
const AI_OPS_SCAN_STATE_KEY = "__vcontrolhubAiOpsScanWorker";

async function hasActiveScanJob(tx: Prisma.TransactionClient): Promise<boolean> {
  const row = await tx.job.findFirst({
    where: {
      type: AI_OPS_SCAN_JOB_TYPE,
      status: { in: ["PENDING", "RUNNING"] },
    },
    select: { id: true },
  });
  return row !== null;
}

/** Queue a scan for the worker (A7-04); null when one is already pending or running. */
export async function requestAiOpsScan(reason: string, notes?: string | null, triggeredById?: string, mode?: AiOpsMode) {
  return enqueueScanJob(reason, notes, triggeredById, mode);
}

async function enqueueScanJob(reason: string, notes?: string | null, triggeredById?: string, mode?: AiOpsMode, scheduledDay?: string) {
  return prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "ai-ops-scan-enqueue", "global");
    if (scheduledDay) {
      const key = "ai.ops.lastScheduledDay";
      const previous = await tx.setting.findUnique({ where: { key }, select: { value: true } });
      if (previous && previous.value >= scheduledDay) return null;
      await tx.setting.upsert({ where: { key }, create: { key, value: scheduledDay }, update: { value: scheduledDay } });
    } else if (await hasActiveScanJob(tx)) return null;
    return await enqueueJob({
      type: AI_OPS_SCAN_JOB_TYPE,
      title: "AI ops daily scan",
      createdBy: triggeredById,
      payload: {
        reason,
        ...(scheduledDay && { scheduledDay }),
        ...(mode && { mode }),
        requestedAt: new Date().toISOString(),
        ...(notes ? { notes } : {}),
      },
      priority: -2, // Below user-triggered scans but above nightly snapshots
      maxAttempts: 2,
    }, tx);
  });
}

const AI_OPS_ANALYSIS_MAX_TOKENS = 3000;

/**
 * Every rule `collectSystemHealthSignals` runs; `signals` carries only the
 * ones that tripped. Without this list a healthy scan sent `signals: []`
 * alone, and the model read the silence as a broken collector.
 */
const AI_OPS_CHECKS = [
  "Enabled alert rules: more than 20",
  "Command executions: more than 5 failures in the last 24 hours",
  "Playbook runs: any failure in the last 24 hours",
  "Servers: any reported offline in the last 30 minutes",
  "Backups: any failure in the last 24 hours",
  "Job queue: more than 100 completed jobs beyond their type's retention",
  "Server resources in the last 30 minutes: CPU above 85%, memory above 90%, disk above 85%",
] as const;

async function requestProviderAnalysis(
  provider: NonNullable<Awaited<ReturnType<typeof loadBoundAiOpsProvider>>>,
  signals: SystemHealthSignal[],
  signal: AbortSignal,
  locale: string,
): Promise<string> {
  const { response, providerType } = await sendChatRequestToProvider(
    {
      providerId: provider.id,
      model: provider.defaultModel,
      stream: false,
      temperature: 0.1,
      // Reasoning models spend completion tokens thinking before they answer:
      // at 700 GLM-5.3 returned a cut-off sentence and GLM-5.3-flash nothing.
      // 3000 leaves room for both and still finishes inside the 90 s
      // non-streaming provider timeout at ~45 tokens/s.
      max_tokens: AI_OPS_ANALYSIS_MAX_TOKENS,
      messages: [
        {
          role: "system",
          content: [
            "You are an infrastructure operations reviewer. Analyze only the supplied health facts. Prioritize impact, explain likely relationships, and suggest verification steps. Do not invent measurements, credentials, hosts, or commands. Keep the response concise.",
            "`checks` lists every check that ran; `signals` holds only the checks that found a problem. A check whose data could not be read appears as a `scan.incomplete` signal naming it: say that check's result is unknown. An empty `signals` list means every check ran and passed: say so in one or two sentences.",
            `Write the answer in ${locale === "en" ? "English" : "Simplified Chinese"}.`,
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({ collectedAt: new Date().toISOString(), checks: AI_OPS_CHECKS, signals: signals.map(({ id, severity, title, body, source }) => ({ id, severity, title, body, source })) }),
        },
      ],
    },
    provider,
    signal,
  );
  const payload = JSON.parse(await readResponseTextLimited(response, 256 * 1024)) as
    | {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
        content?: Array<{ type?: string; text?: unknown }>;
      }
    | null;
  const openAiText = payload?.choices?.[0]?.message?.content;
  const anthropicText = payload?.content
    ?.filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  const text =
    (typeof openAiText === "string" ? openAiText : anthropicText)?.trim() ?? "";
  const truncated = payload?.choices?.[0]?.finish_reason === "length";
  if (!text) {
    throw new Error(
      truncated
        ? `AI Ops provider (${providerType}) used the whole ${AI_OPS_ANALYSIS_MAX_TOKENS}-token budget before answering`
        : `AI Ops provider (${providerType}) returned no analysis text`,
    );
  }
  return `${text.replace(/\0/g, "").slice(0, 4000)}${truncated ? "\n\n[…]" : ""}`;
}

interface SystemHealthSignal {
  cleanup?: AiOpsRecommendedAction["cleanup"];
  id: string;
  severity: AiOpsFindingSeverity;
  title: string;
  body: string;
  source: string;
}

/**
 * Surface measured system-health signals as findings. These remain the
 * auditable fact source even when a provider is configured for analysis.
 */
export async function collectSystemHealthSignals(): Promise<SystemHealthSignal[]> {
  const signals: SystemHealthSignal[] = [];
  // A check whose read failed is unknown, not clean. Each used to fall back
  // to 0, and a scan that could not read half its data was saved as "ok".
  const unreadChecks: string[] = [];
  const counted = (check: string, read: Promise<number>) =>
    read.catch((error: unknown) => {
      unreadChecks.push(check);
      logger.warn("AI ops check could not read its data", { check, error: error instanceof Error ? error.message : String(error) });
      return 0;
    });

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60_000);
  const [
    alertCount,
    recentFailures,
    playbookFailures,
    offlineServers,
    backupFailures,
    staleJobs,
  ] = await Promise.all([
    counted("alert.rules", prisma.alertRule.count({ where: { enabled: true, ...liveCustomerRowsWhere() } })),
    counted("command.execution", prisma.commandRequest.count({
      where: {
        status: "FAILED", ...liveCustomerRowsWhere(),
        createdAt: { gte: since24h },
      },
    })),
    counted("playbook.run", prisma.playbookRun.count({
      where: {
        status: "failed", playbook: liveCustomerRowsWhere(),
        createdAt: { gte: since24h },
      },
    })),
    // Servers whose latest sample in the last 30 minutes says offline.
    counted("server.status", latestSnapshotPerServer(new Date(Date.now() - 30 * 60 * 1000))
      .then((rows) => rows.filter((row) => !row.isOnline).length)),
    // Backup records that failed in the last 24h
    counted("backup.records", prisma.backupRecord.count({
      where: {
        status: "FAILED", ...liveCustomerRowsWhere(),
        createdAt: { gte: since24h },
      },
    })),
    planJobCleanup(cutoff).catch(() => {
      unreadChecks.push("job.queue");
      return { count: 0, cutoff: cutoff.toISOString(), ids: [] };
    }),
  ]);

  if (alertCount > 20) {
    signals.push({
      id: "alert.noise",
      severity: "warning",
      title: "Too many alert rules",
      body: `Currently ${alertCount} alert rules are enabled; consider reviewing whether any are redundant.`,
      source: "alert.rules",
    });
  }
  if (recentFailures > 5) {
    signals.push({
      id: "command.failure-burst",
      severity: "critical",
      title: "Command execution failure burst",
      body: `${recentFailures} non-zero exits in the last 24 hours; there may be script/credential issues.`,
      source: "command.execution",
    });
  }
  if (playbookFailures > 0) {
    signals.push({
      id: "playbook.failure",
      severity: "warning",
      title: "Playbook failures",
      body: `${playbookFailures} Playbook failures in the last 24 hours; recommend investigating.`,
      source: "playbook.run",
    });
  }
  if (offlineServers > 0) {
    signals.push({
      id: "server.offline",
      severity: "critical",
      title: "Servers offline",
      body: `${offlineServers} enabled server(s) are offline; please check network or SSH connectivity.`,
      source: "server.status",
    });
  }
  if (backupFailures > 0) {
    signals.push({
      id: "backup.failure",
      severity: "warning",
      title: "Backup failures",
      body: `${backupFailures} backup failures in the last 24 hours; recommend checking storage space or credentials.`,
      source: "backup.records",
    });
  }
  if (staleJobs.count > 100) {
    signals.push({
      id: "job.stale-accumulation",
      cleanup: { cutoff: staleJobs.cutoff, ids: staleJobs.ids },
      severity: "info",
      title: "Stale job accumulation",
      body: `${staleJobs.count} completed jobs older than 7 days exceed their job type's retention; check the retention workers.`,
      source: "job.queue",
    });
  }

  // Check latest metric snapshots for resource pressure
  try {
    const recentMetrics = await latestSnapshotPerServer(new Date(Date.now() - 30 * 60 * 1000));
    let highCpuCount = 0;
    let highMemCount = 0;
    let highDiskCount = 0;
    for (const m of recentMetrics) {
      // An offline sample carries no usable usage figures.
      if (!m.isOnline) continue;
      if (m.cpuUsage !== null && m.cpuUsage > 85) highCpuCount++;
      if (m.memUsage !== null && m.memUsage > 90) highMemCount++;
      if (m.diskUsage !== null && m.diskUsage > 85) highDiskCount++;
    }
    if (highCpuCount > 0) {
      signals.push({
        id: "resource.high-cpu",
        severity: "warning",
        title: "CPU usage too high",
        body: `${highCpuCount} server(s) have CPU usage above 85%; recommend checking processes or scaling up.`,
        source: "metric.cpu",
      });
    }
    if (highMemCount > 0) {
      signals.push({
        id: "resource.high-mem",
        severity: "warning",
        title: "Memory usage too high",
        body: `${highMemCount} server(s) have memory usage above 90%; this may affect service stability.`,
        source: "metric.memory",
      });
    }
    if (highDiskCount > 0) {
      signals.push({
        id: "resource.high-disk",
        severity: "critical",
        title: "Insufficient disk space",
        body: `${highDiskCount} server(s) have disk usage above 85%; at risk of filling up.`,
        source: "metric.disk",
      });
    }
  } catch (error) {
    unreadChecks.push("server.resources");
    logger.warn("AI ops check could not read its data", { check: "server.resources", error: error instanceof Error ? error.message : String(error) });
  }

  if (unreadChecks.length > 0) {
    signals.push({
      id: "scan.incomplete",
      severity: "warning",
      title: "Scan incomplete",
      body: `${unreadChecks.length} check(s) could not read their data, so their result is unknown: ${unreadChecks.join(", ")}.`,
      source: "ai-ops.scan",
    });
  }

  return signals;
}

export function buildExplainableReport(
  mode: AiOpsMode,
  signals: SystemHealthSignal[],
  actions: Array<AiOpsRecommendedAction | AiOpsExecutedAction>,
): string {
  const severityCounts = { info: 0, warning: 0, critical: 0 };
  for (const signal of signals) severityCounts[signal.severity] += 1;
  const executed = actions.filter(
    (action) => "executed" in action && action.executed,
  ).length;
  const failed = actions.filter(
    (action) => "executed" in action && !action.executed,
  ).length;
  return [
    `mode=${mode}`,
    `findings=${signals.length} (critical=${severityCounts.critical}, warning=${severityCounts.warning}, info=${severityCounts.info})`,
    `actions=${actions.length} (executed=${executed}, not_executed=${failed})`,
    ...signals
      .slice(0, 10)
      .map(
        (signal) =>
          `[${signal.severity}] ${signal.title}: ${signal.body} (source=${signal.source})`,
      ),
  ].join("\n");
}

function buildScan(
  mode: AiOpsMode,
  signals: SystemHealthSignal[],
): {
  findings: AiOpsFinding[];
  actions: AiOpsRecommendedAction[] | AiOpsExecutedAction[];
  status: "ok" | "warning";
} {
  const findings: AiOpsFinding[] = signals.map((s) => ({
    id: s.id,
    severity: s.severity,
    title: s.title,
    body: s.body,
    source: s.source,
  }));

  if (mode === "autonomous") {
    const actions = signals.reduce<AiOpsExecutedAction[]>((out, s) => {
      const action =
        s.id === "job.stale-accumulation"
          ? "cache.purge:stale"
          : s.severity === "warning"
            ? "alert.evaluate"
            : null;
      if (action) {
        out.push({
          id: `${s.id}.autonomous`,
          ...(s.cleanup && { cleanup: s.cleanup }),
          action,
          risk: "low",
          executed: false,
          result: `Pending safe executor processing; source=${s.source}`,
        });
      }
      return out;
    }, []);
    return {
      findings,
      actions,
      status: signals.length > 0 ? "warning" : "ok",
    };
  }

  const actions: AiOpsRecommendedAction[] = signals.map((s) => {
    // Map signal source to an actionable recommendation.
    // Critical signals → alert.evaluate with high risk + requires approval
    // Info signals about stale jobs → cache.purge:stale (safe, no approval)
    // Warning signals → alert.evaluate with low risk (safe, no approval)
    const isStaleJobSignal = s.id === "job.stale-accumulation";
    const action = isStaleJobSignal ? "cache.purge:stale" : "alert.evaluate";
    const risk =
      s.severity === "critical" ? ("high" as const) : ("low" as const);
    return {
      id: `${s.id}.reco`,
      ...(s.cleanup && { cleanup: s.cleanup }),
      action,
      risk,
      requiresApproval: s.severity === "critical",
      reason: s.body,
    };
  });
  return {
    findings,
    actions,
    status: signals.length > 0 ? "warning" : "ok",
  };
}

/**
 * Each server's latest sample since `since`. The newest 500 samples of the
 * whole fleet used to stand in for this: with frequent sampling they covered
 * only some servers, so pressure and offline signals missed the rest.
 *
 * Only servers in service: samples outlive a disabled server and a deleted
 * customer (they are history), and counted them as current faults.
 */
export async function latestSnapshotPerServer(since: Date) {
  // Values are null when the server was online with nothing measured.
  return prisma.$queryRaw<Array<{ serverId: string; cpuUsage: number | null; memUsage: number | null; diskUsage: number | null; isOnline: boolean }>>`
    SELECT DISTINCT ON (m."serverId") m."serverId", m."cpuUsage", m."memUsage", m."diskUsage", m."isOnline"
    FROM metric_snapshots m
    JOIN servers s ON s.id = m."serverId"
    LEFT JOIN teams t ON t.id = s."teamId"
    WHERE m."createdAt" >= ${since} AND s.enabled AND t."deletedAt" IS NULL
    ORDER BY m."serverId", m."createdAt" DESC
  `;
}

export async function runAiOpsScanWorkerOnce(
  reason = "manual",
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

export async function startAiOpsScanWorker() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (state.started) return state;
  state.started = true;

  void migrateLegacyProviderKeys().catch(() => logger.warn("AI provider credential migration could not finish"));
  void recoverPendingKnowledgeDocuments().catch(() => logger.warn("Pending knowledge documents could not be indexed"));
  // A restart must not re-bill a provider call for a scan that just ran (the
  // worker used to fire a real scan on every boot). Skip when a scan already
  // completed within the guard window; the next scheduled slot still runs.
  void maybeRunStartupScan();
  scheduleNextAiOpsScan();

  logger.info("AI ops scan durable job worker started", {
    workerId: AI_OPS_SCAN_WORKER_ID,
    scheduleHourLocal: AI_OPS_DEFAULT_SCHEDULE_HOUR,
    timeZone: APP_TIME_ZONE,
  });
  return state;
}

/** How recently a successful scan may have completed for the startup run to skip. */
const AI_OPS_STARTUP_SKIP_WITHIN_MS = 6 * 60 * 60 * 1000;

async function maybeRunStartupScan() {
  try {
    const recent = await prisma.aiOpsLog.findFirst({
      where: {
        ...acknowledgeableScan,
        completedAt: { gte: new Date(Date.now() - AI_OPS_STARTUP_SKIP_WITHIN_MS) },
      },
      select: { id: true, completedAt: true },
      orderBy: { completedAt: "desc" },
    });
    if (recent) {
      logger.info("AI ops startup scan skipped; a scan completed recently", {
        lastCompletedAt: recent.completedAt?.toISOString() ?? null,
        withinMs: AI_OPS_STARTUP_SKIP_WITHIN_MS,
      });
      return;
    }
  } catch (error) {
    // A guard lookup failure must not suppress the scheduled scan cadence —
    // fall through and run the startup scan as before.
    logger.warn("AI ops startup-scan guard lookup failed; running startup scan", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await runAiOpsScanWorkerOnce("startup").catch((error) => {
    logger.error("AI ops scan worker tick failed", {
      reason: "startup",
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * Wall-clock fields of `now` rendered in APP_TIME_ZONE, so the daily schedule
 * fires at the same civil hour regardless of the host's local zone (a UTC host
 * used to scan at 02:00 UTC = 10:00 Beijing).
 */
function wallClockInAppTimeZone(now: Date): {
  year: number;
  month: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const record: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") record[part.type] = Number(part.value);
  }
  return {
    year: record.year!,
    month: record.month!,
    day: record.day!,
  };
}

const APP_TIME_ZONE_WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function instantOfWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
): Date | null {
  const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00`;
  if (!APP_TIME_ZONE_WALL_CLOCK_RE.test(value)) return null;
  try {
    return zonedDateTimeToDate(value);
  } catch {
    // Nonexistent wall-clock time (DST spring-forward) — treat as unschedulable.
    return null;
  }
}

export function millisecondsUntilNextLocalHour(
  hour: number,
  now = new Date(),
): number {
  const { year, month, day } = wallClockInAppTimeZone(now);
  const today = instantOfWallClock(year, month, day, hour);
  if (today && today.getTime() > now.getTime()) {
    return today.getTime() - now.getTime();
  }
  // Tomorrow's wall-clock date in APP_TIME_ZONE (UTC-safe day arithmetic).
  const tomorrowUtc = new Date(Date.UTC(year, month - 1, day + 1));
  const tomorrow = instantOfWallClock(
    tomorrowUtc.getUTCFullYear(),
    tomorrowUtc.getUTCMonth() + 1,
    tomorrowUtc.getUTCDate(),
    hour,
  );
  if (tomorrow) return tomorrow.getTime() - now.getTime();
  // Unreachable for fixed-offset zones; kept so a DST edge can never wedge the
  // scheduler (a day of drift is better than no scan at all).
  return 24 * 60 * 60 * 1000;
}

/**
 * When a scan waiting for a retry becomes due. A failed scan goes back to the
 * queue for an hour later, but the worker only woke at the daily slot: the
 * retry the failure promised waited for the next day.
 */
async function nextPendingScanDelayMs(): Promise<number | null> {
  const pending = await prisma.job.findFirst({
    where: { type: AI_OPS_SCAN_JOB_TYPE, status: "PENDING" },
    orderBy: { availableAt: "asc" },
    select: { availableAt: true },
  });
  const at = pending?.availableAt instanceof Date ? pending.availableAt.getTime() : null;
  return at === null ? null : Math.max(1_000, at - Date.now());
}

function scheduleNextAiOpsScan() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (!state.started) return;
  state.dailyDueAt ??= Date.now() + millisecondsUntilNextLocalHour(AI_OPS_DEFAULT_SCHEDULE_HOUR);
  void nextPendingScanDelayMs()
    .catch(() => null)
    .then((retryMs) => armAiOpsScanTimer(retryMs));
}

/**
 * How often the worker looks at the queue. "Scan now" queues its job from the
 * web process, which cannot wake this timer: armed once for the daily hour,
 * the worker ran a scan asked for in the morning at 02:00 the next day.
 */
const AI_OPS_SCAN_QUEUE_POLL_MS = 15_000;

function armAiOpsScanTimer(retryMs: number | null) {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (!state.started) return;
  if (state.timer) clearTimeout(state.timer);
  const dailyDueAt = state.dailyDueAt!;
  const retryDueAt = retryMs === null ? Infinity : Date.now() + retryMs;
  const delayMs = Math.max(1_000, Math.min(dailyDueAt - Date.now(), retryMs ?? Infinity, AI_OPS_SCAN_QUEUE_POLL_MS));
  state.timer = setTimeout(() => {
    state.timer = null;
    void (async () => {
      const now = Date.now();
      if (now >= dailyDueAt) {
        const { year, month, day } = wallClockInAppTimeZone(new Date(dailyDueAt));
        const scheduledDay = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        await enqueueScanJob("scheduled", undefined, undefined, undefined, scheduledDay);
        state.dailyDueAt = dailyDueAt + millisecondsUntilNextLocalHour(AI_OPS_DEFAULT_SCHEDULE_HOUR, new Date(dailyDueAt));
      } else if (now < retryDueAt) return;
      await runAiOpsScanWorkerOnce("scheduled", { claimOnly: true });
    })().catch((error) => logger.error("AI ops scan worker tick failed", { error: String(error) })).finally(scheduleNextAiOpsScan);
  }, delayMs);
  state.timer.unref?.();
}

export function stopAiOpsScanWorkerForTests() {
  const state: AiOpsScanWorkerState = getSingletonIntervalWorkerState(AI_OPS_SCAN_STATE_KEY);
  if (state.timer) clearTimeout(state.timer);
  state.dailyDueAt = undefined;
  state.started = false;
  state.running = false;
  state.timer = null;
}
