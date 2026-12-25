import { withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { t } from "@/lib/i18n/service-translations";
import { apiCopy } from "@/lib/i18n/api-copy";
import { JobStatus, type Prisma } from "@prisma/client";

import { tryAcquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { config } from "@/lib/config/env";
import { decryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { prisma } from "@/lib/db";
import { computeLeaseMs } from "@/lib/job/lease";
import { quickServiceJobServerId, QUICK_SERVICE_JOB_TYPE, HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import { defineJob, type JobContext } from "@/lib/job/runner";
import { enqueueJob } from "@/lib/job/service";
import { createLogger } from "@/lib/logging";
import { ConflictError } from "@/lib/errors";
import { type QuickServiceCredential } from "@/lib/quick-service/install-notice";
import type { ServiceTemplate } from "@/lib/quick-service/types";
import { ReviewChangedError } from "./template-revision";
import {
  installService,
  resetServiceCredentials,
  startService,
  stopService,
  syncServiceStatus,
  uninstallService,
  updateService,
  type UninstallServiceOptions,
} from "./service";
import { assertQuickServiceExecutionAuthorized } from "./execution-authorization";
import type { QuickServiceLease } from "./lease";
import { toJsonValue } from "@/lib/db/json";
import { isRecord } from "@/lib/type-guards";

const logger = createLogger("quick-service-job-worker");

const QUICK_SERVICE_WORKER_INTERVAL_MS = 5_000;
const QUICK_SERVICE_WORKER_LEASE_MS = computeLeaseMs("quick-service");
const QUICK_SERVICE_WORKER_ID = `${config.app.hostname || "vcontrolhub"}:quick-service:${process.pid}`;

type QuickServiceInstallJobPayload = {
  action: "install";
  slug: string;
  template: ServiceTemplate;
  revision?: string;
  customPort?: number;
  /** "hub-host" or Server.id */
  instanceKey?: string;
  serverId?: string | null;
  installNoticeCredentials?: QuickServiceCredential[];
  installNoticeNotes?: string[];
};

type QuickServiceExistingJobPayload = {
  action: "start" | "stop" | "sync" | "update" | "reset_credentials" | "uninstall";
  slug: string;
  instanceKey?: string;
  serverId?: string | null;
  deleteVolumes?: boolean;
};

export type QuickServiceJobPayload = (QuickServiceInstallJobPayload | QuickServiceExistingJobPayload) & { endpointFingerprint?: string };

function queuedPayload(payload: QuickServiceJobPayload) {
  if (payload.action !== "install") return toJsonValue(payload);
  // A community template can put credentials under any environment name or in its command.
  const { template, installNoticeCredentials, installNoticeNotes, ...identity } = payload;
  return toJsonValue({ ...identity, secrets: { template, installNoticeCredentials, installNoticeNotes } });
}

function parseString(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`QuickService task missing ${label}`);
  return value.trim();
}

function parseTemplate(value: unknown): ServiceTemplate {
  if (!isRecord(value)) throw new Error("QuickService install task missing template");
  return value as unknown as ServiceTemplate;
}

function parseCredentials(value: unknown): QuickServiceCredential[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is QuickServiceCredential => isRecord(item) && typeof item.label === "string" && typeof item.value === "string");
}

function parseNotes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/** The enqueue and recovery checks need only the public identity of the operation. */
function parseOperation(payload: Prisma.JsonObject) {
  const action = parseString(payload.action, "action");
  const slug = parseString(payload.slug, "service identifier");
  const endpoint = payload.endpointFingerprint === undefined ? {} : { endpointFingerprint: parseString(payload.endpointFingerprint, "endpoint fingerprint") };

  const instanceKey = typeof payload.instanceKey === "string" && payload.instanceKey.trim()
    ? payload.instanceKey.trim()
    : HUB_HOST_INSTANCE_KEY;
  const serverId = quickServiceJobServerId(payload);

  if (action === "install") {
    const customPort = typeof payload.customPort === "number" && Number.isInteger(payload.customPort) ? payload.customPort : undefined;
    return {
      ...endpoint,
      action,
      slug,
      ...(typeof payload.revision === "string" && { revision: payload.revision }),
      customPort,
      instanceKey,
      serverId,
    } as const;
  }

  if (action === "start" || action === "stop" || action === "sync" || action === "update" || action === "reset_credentials" || action === "uninstall") {
    return {
      ...endpoint,
      action,
      slug,
      instanceKey,
      serverId,
      deleteVolumes: typeof payload.deleteVolumes === "boolean" ? payload.deleteVolumes : undefined,
    } as const;
  }

  throw new Error(`Unsupported QuickService action: ${action}`);
}

export function parseQuickServiceJobPayload(payload: Prisma.JsonValue): QuickServiceJobPayload {
  if (!isRecord(payload)) throw new Error("QuickService task payload invalid");
  const operation = parseOperation(payload);
  if (operation.action !== "install") return operation;
  // compat(remove by 2027-03-31): installs already queued at upgrade carry these fields directly.
  const install = payload.secrets === undefined ? payload
    : decryptJsonCredentials<Record<string, unknown>>(parseString(payload.secrets, "secrets"), t("backend.crypto.storedSecretUnreadable"));
  return {
    ...operation,
    template: parseTemplate(install.template),
    installNoticeCredentials: parseCredentials(install.installNoticeCredentials),
    installNoticeNotes: parseNotes(install.installNoticeNotes),
  };
}

/**
 * The active lifecycle job of one app on one host. Every active job of the
 * app is examined: only the first 20 were, so with 20 other hosts queued a
 * duplicate start (or a conflicting stop) for this host was queued again.
 */
async function findActiveQuickServiceJob(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY) {
  const PAGE = 200;
  let cursor: { id: string } | undefined;
  do {
    const candidates = await prisma.job.findMany({
      where: {
        type: QUICK_SERVICE_JOB_TYPE,
        status: { in: [JobStatus.PENDING, JobStatus.RUNNING] },
        payload: { path: ["slug"], equals: slug },
      },
      orderBy: [{ priority: "desc" }, { availableAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: PAGE,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    for (const job of candidates) {
      if (!isRecord(job.payload)) continue;
      try {
        const operation = parseOperation(job.payload);
        if (operation.instanceKey === instanceKey) return { job, operation };
      } catch {
        // A malformed operation cannot identify the active job for this host.
      }
    }
    cursor = candidates.length === PAGE ? { id: candidates[candidates.length - 1]!.id } : undefined;
  } while (cursor);
  return null;
}

export async function enqueueQuickServiceJob(input: {
  title: string;
  payload: QuickServiceJobPayload;
  createdBy?: string | null;
  teamId?: string | null;
  priority?: number;
}) {
  const instanceKey = input.payload.instanceKey ?? HUB_HOST_INSTANCE_KEY;
  function reuse(active: NonNullable<Awaited<ReturnType<typeof findActiveQuickServiceJob>>>) {
    const { job: activeJob, operation: activePayload } = active;
    const sameOperation = (input.teamId ?? null) === (activeJob.teamId ?? null)
      && activePayload.endpointFingerprint === input.payload.endpointFingerprint
      && activePayload.action === input.payload.action
      && (activePayload.action !== "uninstall"
        || input.payload.action !== "uninstall"
        || Boolean(activePayload.deleteVolumes) === Boolean(input.payload.deleteVolumes));
    if (sameOperation && activePayload.action === "install" && input.payload.action === "install") {
      if (activePayload.revision !== input.payload.revision) throw new ReviewChangedError();
      if ((activePayload.customPort ?? null) !== (input.payload.customPort ?? null)) {
        throw new ConflictError(t("backend.quick-service.installQueuedWithOtherPort", { port: activePayload.customPort ?? "auto" }));
      }
    }
    if (sameOperation) return { job: activeJob, taskId: `job:${activeJob.id}`, reused: true };
    throw new ConflictError(apiCopy("apiCopy.service.already.has.a.different.lifecycle.task.in.progress.8f008320", { v0: String(input.payload.slug) }));
  }
  const lockResource = `${input.payload.slug}:${instanceKey}`;
  // Hold lock across findActive → enqueue so parallel lifecycle POSTs cannot double-insert.
  const release = await tryAcquireAdvisoryLock("quick-service-enqueue", lockResource);
  if (!release) {
    // Another request is mid-enqueue; re-check after a short wait for the active job.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
      const activeJob = await findActiveQuickServiceJob(input.payload.slug, instanceKey);
      if (!activeJob) continue;
      return reuse(activeJob);
    }
    throw new ConflictError(apiCopy("apiCopy.service.lifecycle.task.is.being.scheduled.retry.shortly.2073b6a5", { v0: String(input.payload.slug) }));
  }

  try {
    const activeJob = await findActiveQuickServiceJob(input.payload.slug, instanceKey);
    if (activeJob) return reuse(activeJob);

    const job = await enqueueJob({
      type: QUICK_SERVICE_JOB_TYPE,
      title: input.title,
      payload: queuedPayload(input.payload),
      targetServerId: quickServiceJobServerId(input.payload),
      createdBy: input.createdBy ?? null,
      teamId: input.teamId ?? null,
      priority: input.priority ?? 10,
      maxAttempts: 1,
    });
    return { job, taskId: `job:${job.id}`, reused: false };
  } finally {
    await release();
  }
}

function quickServiceLogPreview(lines: Array<string | null | undefined>) {
  return lines.filter((line): line is string => typeof line === "string" && line.trim().length > 0).join("\n");
}

async function executeAuthorizedQuickServiceJob({ job, claim, signal, reportProgress: progress }: JobContext): Promise<Prisma.InputJsonValue> {
  const payload = parseQuickServiceJobPayload(job.payload);
  signal.throwIfAborted();
  const target = await assertQuickServiceExecutionAuthorized(job, payload);
  await progress(`Preparing to execute QuickService ${payload.action}: ${payload.slug}`);
  // This attempt's hold on the job. The lifecycle verbs check it before every step
  // that stops, removes or replaces a container and write the service's state and
  // audit entries under it: once lost, the job can fail and a new operation start
  // on the same service elsewhere.
  const lease: QuickServiceLease = { jobId: claim.id, workerId: claim.workerId, attempts: claim.attempts, signal };

  if (payload.action === "install") {
    const instanceKey = payload.instanceKey ?? HUB_HOST_INSTANCE_KEY;
    await progress(`Installing ${payload.slug} on ${instanceKey}: pulling image and creating container`);
    const service = await installService({
      template: payload.template,
      // Who asked for it: the service's creator and the one told when
      // it is ready (queued installs saved no creator and sent nothing).
      userId: job.createdBy ?? undefined,
      customPort: payload.customPort,
      target,
      installNoticeCredentials: payload.installNoticeCredentials,
      installNoticeNotes: payload.installNoticeNotes,
      lease,
    });
    return {
      action: payload.action,
      slug: payload.slug,
      serviceId: service.id,
      containerId: service.containerId,
      status: service.status,
      logPreview: quickServiceLogPreview([
        `Installation complete: ${payload.slug}`,
        `Host port: ${service.port ?? payload.customPort ?? payload.template.defaultPort}`,
        service.containerId ? `Container: ${service.containerId}` : null,
      ]),
    };
  }

  const requester = { ...job, expectedEndpoint: target.kind === "remote" ? target.endpoint : undefined, lease };
  if (payload.action === "start") {
    await progress(`Starting ${payload.slug}: starting or recreating container`);
    await startService(payload.slug, payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester);
    return {
      action: payload.action,
      slug: payload.slug,
      status: "running",
      logPreview: quickServiceLogPreview([`Start complete: ${payload.slug}`, "Status: running"]),
    };
  }

  if (payload.action === "stop") {
    await progress(`Stopping ${payload.slug}: stopping Docker container`);
    await stopService(payload.slug, payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester);
    return {
      action: payload.action,
      slug: payload.slug,
      status: "stopped",
      logPreview: quickServiceLogPreview([`Stop complete: ${payload.slug}`, "Status: stopped"]),
    };
  }

  if (payload.action === "sync") {
    await progress(`Refreshing ${payload.slug}: reading Docker container status`);
    const status = await syncServiceStatus(payload.slug, payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester);
    return {
      action: payload.action,
      slug: payload.slug,
      status,
      logPreview: quickServiceLogPreview([`Status refresh complete: ${payload.slug}`, `Status: ${status}`]),
    };
  }

  if (payload.action === "update") {
    await progress(`Updating ${payload.slug}: pulling image and recreating container`);
    const result = await updateService(payload.slug, payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester);
    return {
      action: payload.action,
      slug: payload.slug,
      // Container startup logs can include unlabeled one-time credentials.
      // Keep them out of both the durable job result and its completion event.
      status: result.status,
      health: result.health,
      logPreview: quickServiceLogPreview([
        `Update complete: ${payload.slug}`,
        result.health ? `Health status: ${result.health}` : null,
      ]),
    };
  }

  if (payload.action === "reset_credentials") {
    await progress(`Resetting credentials of ${payload.slug}: recreating container with fresh secrets`);
    const result = await resetServiceCredentials(payload.slug, payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester);
    return {
      action: payload.action,
      slug: payload.slug,
      status: result.status,
      // The new sign-in details go to the requester's reveal link only, never into the durable job result.
      logPreview: quickServiceLogPreview([`Credential reset complete: ${payload.slug}`, "New sign-in details: open the notification"]),
    };
  }

  const options: UninstallServiceOptions = { deleteVolumes: payload.deleteVolumes === true };
  await progress(options.deleteVolumes ? `Uninstalling ${payload.slug}: removing container and cleaning data directory` : `Uninstalling ${payload.slug}: removing container and keeping data directory`);
  const outcome = await uninstallService(payload.slug, { ...options, instanceKey: payload.instanceKey ?? HUB_HOST_INSTANCE_KEY, requester });
  // Report what was actually deleted: uninstallService refuses a deletion it cannot
  // carry out, and a directory the Docker host never had was not "cleaned".
  const removed = outcome?.removedVolumes ?? [];
  return {
    action: payload.action,
    slug: payload.slug,
    deleteVolumes: options.deleteVolumes === true,
    removedVolumes: removed,
    logPreview: quickServiceLogPreview([
      `Uninstall complete: ${payload.slug}`,
      !options.deleteVolumes ? "Kept data directory"
        : removed.length > 0 ? `Removed data directories: ${removed.join(", ")}`
        : "No data directory to remove on the Docker host",
    ]),
  };
}

/** An install not finished after this long, with no job running for it, is stuck. */
const STUCK_INSTALL_MS = 15 * 60_000;
const STUCK_INSTALL_SWEEP_MS = 5 * 60_000;
let lastStuckInstallSweep = 0;

/**
 * Re-read rows left "installing" from Docker. An install whose container was
 * already replaced but whose final save failed (or whose worker died) kept
 * the row "installing" — every other operation refuses that state — with
 * the old container's id. The status sync records what really runs.
 */
export async function reconcileStuckQuickServiceInstalls(now = new Date()): Promise<number> {
  let reconciled = 0;
  let after = "";
  while (true) {
    const stuck = await prisma.quickService.findMany({
      where: { ...(after && { id: { gt: after } }), status: "installing", updatedAt: { lt: new Date(now.getTime() - STUCK_INSTALL_MS) } },
      select: { id: true, slug: true, instanceKey: true },
      orderBy: { id: "asc" },
      take: 20,
    });
    for (const row of stuck) {
      try {
        const release = await tryAcquireAdvisoryLock("quick-service-enqueue", `${row.slug}:${row.instanceKey}`);
        if (!release) continue;
        try {
          if (await findActiveQuickServiceJob(row.slug, row.instanceKey)) continue;
          await syncServiceStatus(row.slug, row.instanceKey);
          reconciled += 1;
        } finally { await release(); }
      } catch (error) {
        logger.warn("Stuck quick-service install could not be re-read", {
          slug: row.slug,
          instanceKey: row.instanceKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (stuck.length < 20) break;
    after = stuck[stuck.length - 1]!.id;
  }
  return reconciled;
}

/** Test hook: let the next tick sweep stuck installs at once. */
export function resetStuckInstallSweepForTests() {
  lastStuckInstallSweep = 0;
}

const quickServiceWorker = defineJob<Prisma.InputJsonValue>({
  type: QUICK_SERVICE_JOB_TYPE,
  workerId: QUICK_SERVICE_WORKER_ID,
  globalKey: "__vcontrolhubQuickServiceWorker",
  intervalMs: QUICK_SERVICE_WORKER_INTERVAL_MS,
  leaseMs: QUICK_SERVICE_WORKER_LEASE_MS,
  retryAfterMs: 60_000,
  withLock(job, work) {
    const serverId = isRecord(job.payload) && quickServiceJobServerId(job.payload);
    return serverId ? withServerInUse(serverId, work) : work();
  },
  async run(context) {
    return { result: await executeAuthorizedQuickServiceJob(context) };
  },
  async onIdle() {
    if (Date.now() - lastStuckInstallSweep < STUCK_INSTALL_SWEEP_MS) return;
    lastStuckInstallSweep = Date.now();
    await reconcileStuckQuickServiceInstalls().catch((error: unknown) => {
      logger.warn("Stuck quick-service install sweep failed", { error: error instanceof Error ? error.message : String(error) });
    });
  },
  afterFailure(job, error, reason) {
    logger.error("QuickService job failed", { reason, jobId: job.id, error });
  },
  onBusy(reason) {
    logger.warn("Skipping QuickService job tick because a previous tick is still running", { reason });
  },
  onStarted(intervalMs) {
    logger.info("QuickService job worker started", { intervalMs, workerId: QUICK_SERVICE_WORKER_ID });
  },
});

export async function runQuickServiceJobWorkerOnce(state?: { running: boolean }, reason = "manual") {
  if (state?.running) return false;
  return quickServiceWorker.runNext(reason).catch(error => {
    logger.error("QuickService job tick failed", error, { reason });
    return false;
  });
}

export async function startQuickServiceJobWorker() {
  return (await quickServiceWorker.startWorker()).state;
}

export const stopQuickServiceJobWorkerForTests = quickServiceWorker.stop;
