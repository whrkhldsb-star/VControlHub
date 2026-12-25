import { randomUUID } from "node:crypto";
import { INSTANCE_LABEL, INSTALL_LABEL, notThisService, ownedContainer } from "./container-ownership";
import { verifyDockerMounts } from "./mount-check";
import { storedDockerGuidance } from "@/lib/docker/diagnostics";
/**
 * Install/start-container helpers for quick services.
 *
 * Split out from `service-lifecycle.ts` so the public lifecycle facade can
 * stay small while the install rollback/audit/notification path remains
 * isolated and testable.
 */
import { prisma } from "@/lib/db";
import { persistedPortOwners } from "./port-inventory";
import { ConflictError, BusinessError } from "@/lib/errors";
import { createNotification } from "@/lib/notification/service";
import { t } from "@/lib/i18n/service-translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { buildInstallNotice, type QuickServiceCredential } from "./install-notice";
import { issueInstallReveal } from "./install-reveal";
import {
  dockerErrorMessage,
  dockerExec,
  dockerRun,
  assertContainerStarted,
  getDockerEnvironmentStatusFor,
  instanceKeyForTarget,
  isRemotePortAvailable,
  type QuickServiceTarget,
} from "./docker-cli";
import {
  allocatePort,
  assertTemplatePortsAvailable,
  readQuickServiceSnapshot,
  parseCommandArgs,
  releasePortReservations,
  safeContainerName,
  templateReservedPorts,
  validateTemplate,
  withPortAllocationLock,
  withServiceOperationLock,
  writeQuickServiceAudit,
  type QuickServiceSnapshot,
} from "./service-internals";
import { DOCKER_SOCKET, normalizeVolumeEndpoint, splitContainerPathAndOptions, TRUSTED_HOST_MOUNTS } from "./service-template";
import type { ServiceTemplate } from "./types";
import { hubHostDockerSocketMount } from "@/lib/runtime/platform-paths";
import {
  assertQuickServiceLease,
  rethrowIfQuickServiceLeaseLost,
  withQuickServiceLease,
  type QuickServiceLease,
} from "./lease";

/** The container started and passed acceptance, but its final database write failed. */
export class ContainerCommittedError extends Error {
  constructor(readonly containerId: string, readonly cause: unknown) {
    super("Quick service container is running but its final state could not be saved");
    this.name = "ContainerCommittedError";
  }
}

export class ReplacementPendingError extends BusinessError {}

export function replacementJournal(error: string | null) {
  const match = /^replacement:v2:(preserving|replacing|accepted):([0-9a-f-]{36}):([0-9a-f]{64}):(running|stopped)$/.exec(error ?? "");
  if (!match) return null;
  return { phase: match[1]!, installId: match[2]!, previousId: match[3]!, previousState: match[4]! };
}

/** Inspect the original by immutable ID before the journal authorizes any rename or stop. */
async function originalContainerState(target: QuickServiceTarget, id: string) {
  const raw = (await dockerExec(target, ["inspect", "--format={{.State.Status}}|{{.Id}}", id], 10_000)).trim();
  if (raw === `running|${id}`) return "running";
  if (raw === `exited|${id}` || raw === `created|${id}`) return "stopped";
  throw notThisService();
}

export async function restoreOriginalRunningState(target: QuickServiceTarget, id: string, lease?: QuickServiceLease) {
  if (await originalContainerState(target, id) === "running") return;
  await assertQuickServiceLease(lease);
  await dockerExec(target, ["start", id], 30_000);
  if (await originalContainerState(target, id) !== "running") throw notThisService();
}

async function rollbackInstallToSnapshot(
  where: { id: string; instanceKey: string; slug: string; serverId: string | null },
  before: QuickServiceSnapshot | null,
  lease?: QuickServiceLease,
) {
  if (!before) {
    await withQuickServiceLease(lease, (db) => db.quickService.delete({ where }));
    return { status: "deleted", reason: "fresh-install-failed" };
  }

  await withQuickServiceLease(lease, (db) => db.quickService.update({
    where,
    data: {
      status: before.status,
      port: before.port,
      containerId: before.containerId,
      image: before.image,
      path: before.path,
      internalPort: before.internalPort,
      extraPortsJson: before.extraPortsJson,
      command: before.command,
      envJson: before.envJson,
      volumesJson: before.volumesJson,
      error: before.error ?? null,
    },
  }));
  return { ...before, rollbackReason: "restore-previous-service-row" };
}

export interface InstallOptions {
  template: ServiceTemplate;
  userId?: string;
  customPort?: number;
  /** Defaults to hub-host local Docker. Remote installs set {kind:"remote", serverId}. */
  target?: QuickServiceTarget;
  installNoticeCredentials?: QuickServiceCredential[];
  installNoticeNotes?: string[];
  /** The queued job attempt running the install: container steps and writes are fenced on it. */
  lease?: QuickServiceLease;
}
export async function installService(opts: InstallOptions) {
  const target: QuickServiceTarget = opts.target ?? { kind: "local" };
  const lockKey = `${instanceKeyForTarget(target)}:${opts.template.slug}`;
  return withServiceOperationLock(lockKey, () => installServiceUnlocked(opts));
}

async function installServiceUnlocked(opts: InstallOptions) {
  const { template, userId, customPort, installNoticeCredentials = [], installNoticeNotes = [], lease } = opts;
  const target: QuickServiceTarget = opts.target ?? { kind: "local" };
  const instanceKey = instanceKeyForTarget(target);
  const serverId = target.kind === "remote" ? target.serverId : null;
  const identity = { instanceKey, serverId, slug: template.slug };
  const server = target.kind === "remote" ? { id: target.serverId, teamId: target.expectedTeamId, ...target.endpoint } : undefined;
  const ownerScope = server ? { server } : {};
  const before = await readQuickServiceSnapshot(template.slug, instanceKey, target);
  // A queued install that stops before any container exists (no Docker on the node, a port in use, an invalid
  // template) is told to its requester like one whose container failed: they may have left the page long ago.
  // An attempt that lost its job tells nobody; the job is no longer its to report.
  const failBeforeContainer = async (error: unknown): Promise<never> => {
    rethrowIfQuickServiceLeaseLost(error, lease);
    await notifyQuickServiceInstallFailure(userId, template, target, lease?.jobId);
    throw error;
  };

  // Pre-flight: ensure Docker is available on the selected target
  const dockerStatus = await getDockerEnvironmentStatusFor(target).catch(failBeforeContainer);
  if (!dockerStatus.available) {
    await failBeforeContainer(new BusinessError(storedDockerGuidance(dockerStatus.dockerIssue ?? "daemon", target.kind === "remote")));
  }

  try {
    validateTemplate(template);
  } catch (error) {
    await failBeforeContainer(error);
  }
  await writeQuickServiceAudit({
    target,
    userId,
    action: "install",
    slug: template.slug,
    status: "started",
    detail: { image: template.image, requestedPort: customPort ?? null },
    diff: { before, after: null },
    lease,
  });

  // Port allocation:
  // - local: allocate/reserve on hub OS (held until docker bind)
  // - remote: probe VPS via SSH; never use hub-local free-port heuristics
  const portScope = target.kind === "local" ? "hub-host" : target.serverId;
  const owner = Symbol("quick-service install");
  let reservedPorts: number[] = [];
  const envStr = JSON.stringify(template.envJson);
  const volStr = JSON.stringify(template.volumesJson);
  const extraPortsStr = JSON.stringify(template.extraPorts ?? []);

  const { hostPort, svc } = await withPortAllocationLock(portScope, async () => {
    const persistedPorts = await persistedPortOwners(instanceKey, before?.id);

    let chosenPort: number;
    if (target.kind === "remote") {
      const extras = templateReservedPorts(template, customPort ?? template.defaultPort).slice(1);
      for (const port of extras) {
        if (persistedPorts.has(port) || !await isRemotePortAvailable(target, port)) {
          throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.extraPortInUseOnTarget", params: { port } }));
        }
      }
      if (customPort) {
        if (persistedPorts.has(customPort) || !await isRemotePortAvailable(target, customPort)) {
          throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.portInUseOnTarget", params: { port: customPort } }));
        }
        chosenPort = customPort;
      } else {
        let found: number | undefined;
        for (let i = 0; i <= 40; i++) {
          const candidate = i === 0 ? template.defaultPort : 10000 + Math.floor(Math.random() * 55536);
          if (!extras.includes(candidate) && !persistedPorts.has(candidate) && await isRemotePortAvailable(target, candidate)) {
            found = candidate;
            break;
          }
        }
        if (found === undefined) {
          throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.noAvailablePortOnTarget" }));
        }
        chosenPort = found;
      }
    } else {
      if (customPort && persistedPorts.has(customPort)) {
        throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.portInUseOnTarget", params: { port: customPort } }));
      }
      let port = customPort ?? (await allocatePort(persistedPorts.has(template.defaultPort) ? undefined : template.defaultPort, owner));
      while (!customPort && persistedPorts.has(port)) {
        releasePortReservations([port], owner);
        port = await allocatePort(undefined, owner);
      }
      try {
        const allPorts = templateReservedPorts(template, port);
        for (const ep of allPorts.slice(1)) {
          if (persistedPorts.has(ep)) throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.extraPortInUseOnTarget", params: { port: ep } }));
        }
        await assertTemplatePortsAvailable(template, port, owner);
      } catch (error) {
        releasePortReservations([port], owner);
        throw error;
      }
      reservedPorts = templateReservedPorts(template, port);
      chosenPort = port;
    }

    try {
      const configuration = {
        status: "installing", image: template.image, port: chosenPort, path: template.path,
        internalPort: template.internalPort ?? template.defaultPort,
        extraPortsJson: extraPortsStr, command: template.command ?? null, envJson: envStr,
        volumesJson: volStr, error: null,
      };
      // A concurrent insert after an empty snapshot must conflict. Updating it
      // would make our fresh-install rollback delete someone else's row.
      const saved = await withQuickServiceLease(lease, (db) => before
        ? db.quickService.update({ where: { id: before.id, ...identity, ...ownerScope }, data: configuration })
        : db.quickService.create({
          data: {
            instanceKey, slug: template.slug, ...(server && { server: { connect: server } }),
            ...configuration, name: template.name, category: template.category,
            icon: template.icon, description: template.description, createdBy: userId ?? null,
          },
        }));
      return { hostPort: chosenPort, svc: saved };
    } catch (err) {
      if (reservedPorts.length > 0) releasePortReservations(reservedPorts, owner);
      rethrowIfQuickServiceLeaseLost(err, lease);
      // The conditional write failed. Record the pre-install snapshot so
      // operators can see what state was supposed to be transitioned to.
      const msg = limitStoredMessage(err instanceof Error ? err.message : String(err), 500);
      await writeQuickServiceAudit({
        target,
        userId,
        action: "install",
        slug: template.slug,
        status: "failed",
        detail: { image: template.image, port: chosenPort, error: msg, phase: "upsert" },
        diff: { before, after: { status: "error", port: chosenPort, error: msg } },
      });
      throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.installFailedWithMessage", params: { message: msg } }));
    }
  }).catch(failBeforeContainer);

  try {
    return await recreateDockerContainer(svc.id, template, hostPort, { userId, credentials: installNoticeCredentials, notes: installNoticeNotes, target, previousId: before?.containerId, lease });
  } catch (err) {
    if (err instanceof ReplacementPendingError) throw err;
    if (err instanceof ContainerCommittedError) {
      // Running and accepted; only its final bookkeeping failed. The row
      // already holds the new configuration: keep it, do not roll back.
      const msg = dockerErrorMessage(err.cause);
      await writeQuickServiceAudit({
        target,
        userId,
        action: "install",
        slug: template.slug,
        status: "failed",
        detail: { image: template.image, port: hostPort, error: msg, phase: "finalize", containerId: err.containerId },
        diff: { before, after: { status: "unknown", containerId: err.containerId } },
        lease,
      }).catch(() => undefined);
      throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.installFailedWithMessage", params: { message: msg } }));
    }
    // Lost the job: no rollback, audit or notice. The row stays "installing" and the
    // stuck-install sweep records whatever Docker then runs.
    rethrowIfQuickServiceLeaseLost(err, lease);
    // recreateDockerContainer already removed any container it created and
    // restored a previous one; removing the container name again here would
    // delete that restored container (or a healthy one whose bookkeeping
    // failed afterwards).
    const msg = dockerErrorMessage(err);
    const rollback = await rollbackInstallToSnapshot({ id: svc.id, ...identity, ...ownerScope }, before, lease);
    await writeQuickServiceAudit({
      target,
      userId,
      action: "install",
      slug: template.slug,
      status: "failed",
      detail: { image: template.image, port: hostPort, error: msg, phase: "container-start", rollback: typeof rollback.status === "string" ? rollback.status : "restored" },
      diff: {
        before,
        after: rollback,
      },
      lease,
    });
    await notifyQuickServiceInstallFailure(userId, template, target, lease?.jobId);
    if (err instanceof ConflictError) throw err;
    throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.installFailedWithMessage", params: { message: msg } }));
  } finally {
    releasePortReservations(reservedPorts, owner);
  }
}

/**
 * Package-internal recreate helper (rename/rm then create). Not re-exported from
 * the public quick-service barrel — use installService / startService / updateService.
 */
export async function recreateDockerContainer(
  serviceId: string,
  tmpl: ServiceTemplate,
  hostPort: number,
  notice?: {
    previousId?: string | null; userId?: string; credentials?: QuickServiceCredential[]; notes?: string[]; target?: QuickServiceTarget;
    auditAction?: "install" | "start" | "update";
    /**
     * The queued job attempt running this. Ownership is checked before every step that changes containers
     * (rename and stop the current one, create its replacement, remove the old one) and the final state is
     * written under the job row's lock: an attempt that lost its job stops at the next step instead of
     * replacing a container while another operation runs on the same service.
     */
    lease?: QuickServiceLease;
  },
) {
  validateTemplate(tmpl);
  const target: QuickServiceTarget = notice?.target ?? { kind: "local" };
  const lease = notice?.lease;
  const containerName = safeContainerName(tmpl.slug);
  const internalPort = tmpl.internalPort ?? tmpl.defaultPort;
  const installId = randomUUID();
  const mounts: string[] = [];
  const args = [
    "run",
    "-d",
    "--name",
    containerName,
    "--label",
    "com.vcontrolhub.quick-service=true",
    "--label", `${INSTANCE_LABEL}=${serviceId}`,
    "--label", `${INSTALL_LABEL}=${installId}`,
    "--restart",
    "unless-stopped",
    "--add-host=host.docker.internal:host-gateway",
    "-p",
    `${hostPort}:${internalPort}`,
  ];
  for (const ep of tmpl.extraPorts ?? []) args.push("-p", `${ep.host}:${ep.container}`);
  // Remote nodes only get non-socket volume mounts as-is; host mkdir is skipped for remote.
  for (const vol of tmpl.volumesJson) {
    const host = normalizeVolumeEndpoint(vol.host, "Host mount");
    if (target.kind === "remote" && host === DOCKER_SOCKET) {
      // Avoid binding control-plane docker socket semantics onto remote hosts by default.
      continue;
    }
    if (target.kind === "local" && host === DOCKER_SOCKET) {
      // Templates declare the POSIX socket literal; Docker Desktop on
      // Windows needs the host side as the named pipe instead.
      args.push("-v", `${hubHostDockerSocketMount()}:${splitContainerPathAndOptions(vol.container)}`);
      continue;
    }
    if (!TRUSTED_HOST_MOUNTS.has(host)) mounts.push(host);
    args.push("-v", `${host}:${splitContainerPathAndOptions(vol.container)}`);
  }
  for (const [key, value] of Object.entries(tmpl.envJson)) {
    args.push("-e", `${key}=${value}`);
  }
  args.push(tmpl.image, ...parseCommandArgs(tmpl.command));

  await assertQuickServiceLease(lease);
  await verifyDockerMounts(target, mounts);
  const backupName = `${containerName}__prev_${installId}`;
  const previous = await ownedContainer(target, containerName, serviceId, { storedId: notice?.previousId });
  const previousState = previous ? await originalContainerState(target, previous) : null;
  const where = {
    id: serviceId, slug: tmpl.slug, instanceKey: instanceKeyForTarget(target),
    serverId: target.kind === "local" ? null : target.serverId,
    ...(target.kind === "remote" && target.expectedTeamId !== undefined ? { server: { teamId: target.expectedTeamId, ...target.endpoint } } : {}),
  };
  const journal = (phase: "preserving" | "replacing" | "accepted") => withQuickServiceLease(lease, async db => {
    const saved = await db.quickService.updateMany({ where, data: { status: "installing", containerId: previous, error: `replacement:v2:${phase}:${installId}:${previous}:${previousState}` } });
    if (!saved.count) throw notThisService();
  });
  if (previous) {
    await journal("preserving");
    // About to take the running container out of service.
    await assertQuickServiceLease(lease);
    try {
      await dockerExec(target, ["rename", previous, backupName], 15_000);
    } catch (error) {
      // Without the renamed copy there is nothing to roll back to. The
      // current container is untouched; stop instead of deleting it.
      throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.renameForRollbackFailed", params: { message: dockerErrorMessage(error) } }));
    }
    await assertQuickServiceLease(lease);
    if (previousState === "running") {
      try {
        // Renaming does not release published ports. Stop the preserved
        // container before starting its replacement, then restart it only
        // if the new container fails and rollback is required.
        await dockerExec(target, ["stop", previous], 30_000);
      } catch (error) {
        try {
          await assertQuickServiceLease(lease);
          await dockerExec(target, ["rename", previous, containerName], 15_000);
          await restoreOriginalRunningState(target, previous, lease);
        } catch (restoreError) {
          rethrowIfQuickServiceLeaseLost(restoreError, lease);
          throw new ReplacementPendingError(encodeStructuredMessage({ code: "backend.quick-service.previousKeptAsBackup", params: { name: backupName, message: dockerErrorMessage(restoreError) } }));
        }
        throw error;
      }
    }
  }

  let containerId = "";
  let health: string;
  try {
    if (previous) await journal("replacing");
    await assertQuickServiceLease(lease);
    const { stdout } = await dockerRun(target, args, 300_000);
    containerId = stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(containerId)) throw new BusinessError(encodeStructuredMessage({ code: "backend.quickService.targetMismatch" }));
    await assertQuickServiceLease(lease);
    await applyPostInstallSetup(target, tmpl, containerId);
    // `docker run -d` succeeds once the container exists. Accept the new
    // container only if it is actually up (and healthy when it has a
    // healthcheck); otherwise fall through to the rollback below while the
    // previous container still exists.
    health = await assertContainerStarted(target, containerId, lease?.signal);
  } catch (err) {
    // Lost the job: leave both containers as they are. Restoring or removing
    // either one could undo what the operation that owns the service now does;
    // the stuck-install sweep records whatever then runs under the name.
    rethrowIfQuickServiceLeaseLost(err, lease);
    const cleanupNotes: string[] = [];
    try {
      const partial = await ownedContainer(target, containerName, serviceId, { installId });
      if (partial) {
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["rm", "-f", partial], 15_000);
      }
    } catch (cleanupErr) {
      rethrowIfQuickServiceLeaseLost(cleanupErr, lease);
      cleanupNotes.push(t("backend.quick-service.cleanupLeftoverFailed", { message: localizeStoredSentence(dockerErrorMessage(cleanupErr)) }));
    }
    if (previous) {
      try {
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["rename", previous, containerName], 15_000);
        try {
          if (previousState === "running") await restoreOriginalRunningState(target, previous, lease);
        } catch (startErr) {
          rethrowIfQuickServiceLeaseLost(startErr, lease);
          cleanupNotes.push(t("backend.quick-service.previousRestoredNotStarted", { message: localizeStoredSentence(dockerErrorMessage(startErr)) }));
        }
      } catch (restoreErr) {
        rethrowIfQuickServiceLeaseLost(restoreErr, lease);
        cleanupNotes.push(t("backend.quick-service.previousKeptAsBackup", { name: backupName, message: localizeStoredSentence(dockerErrorMessage(restoreErr)) }));
      }
    }
    if (cleanupNotes.length === 0) throw err;
    if (previous) throw new ReplacementPendingError(encodeStructuredMessage({ code: "backend.quick-service.failureWithCleanupNotes", params: { message: dockerErrorMessage(err), notes: cleanupNotes.join("; ") } }));
    throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.failureWithCleanupNotes", params: { message: dockerErrorMessage(err), notes: cleanupNotes.join("; ") } }));
  }

  if (previous) {
    // The replacement runs; removing the preserved original is the last destructive step.
    try { await journal("accepted"); } catch (error) {
      rethrowIfQuickServiceLeaseLost(error, lease);
      throw new ReplacementPendingError(encodeStructuredMessage({ code: "backend.quick-service.previousKeptAsBackup", params: { name: backupName, message: dockerErrorMessage(error) } }));
    }
    await assertQuickServiceLease(lease);
    try {
      await dockerExec(target, ["rm", "-f", previous], 15_000);
    } catch (error) {
      throw new ReplacementPendingError(encodeStructuredMessage({ code: "backend.quick-service.previousKeptAsBackup", params: { name: backupName, message: dockerErrorMessage(error) } }));
    }
  }

  // The new container runs and the previous one is gone: from here a
  // database failure must not be "undone" by restoring the old row (it
  // would describe a container that no longer exists). Retry once, then
  // tell the caller the container is committed.
  const accept = () => withQuickServiceLease(lease, (db) => db.quickService.update({ where, data: { status: "running", containerId, error: null } }));
  let saved;
  try {
    saved = await accept()
      .catch(async (error: unknown) => {
        // A lost job is not retried (and not "committed" by this attempt).
        rethrowIfQuickServiceLeaseLost(error, lease);
        await new Promise((resolve) => setTimeout(resolve, 500));
        return accept();
      });
  } catch (error) {
    rethrowIfQuickServiceLeaseLost(error, lease);
    // The pre-recreate status already makes this row eligible for recovery
    // if the database remains offline through this last write.
    await withQuickServiceLease(lease, (db) => db.quickService.update({ where, data: { status: "installing", containerId } })).catch(() => undefined);
    throw new ContainerCommittedError(containerId, error);
  }
  await writeQuickServiceAudit({
    target,
    userId: notice?.userId,
    action: notice?.auditAction ?? "install",
    slug: tmpl.slug,
    status: "succeeded",
    detail: { image: tmpl.image, port: hostPort, containerId, health },
    diff: {
      after: { status: "running", port: hostPort, containerId, image: tmpl.image },
    },
    lease,
  });
  // The state is saved; an attempt that has lost its job since sends no notice of it.
  if (!lease?.signal.aborted && (!notice?.auditAction || notice.auditAction === "install")) {
    await notifyQuickServiceInstallSuccess(notice?.userId, tmpl, hostPort, notice?.credentials ?? [], notice?.notes ?? [], target, containerId);
  }
  return saved;
}

async function applyPostInstallSetup(target: QuickServiceTarget, tmpl: ServiceTemplate, containerName: string) {
  if (tmpl.slug === "alist" && tmpl.initialPassword) {
    await dockerRun(
      target,
      ["exec", containerName, "/opt/alist/alist", "admin", "set", tmpl.initialPassword, "--data", "/opt/alist/data"],
      30_000,
    );
  }
}

/**
 * Hand freshly generated sign-in details to the operator who asked for them: stored encrypted behind a
 * reveal link in their notifications, never in the job result or the task history.
 */
export async function notifyQuickServiceInstallSuccess(userId: string | undefined, tmpl: ServiceTemplate, hostPort: number, credentials: QuickServiceCredential[], notes: string[], target: QuickServiceTarget, containerId: string) {
  if (!userId) return;
  try {
    const remoteHost = target.kind === "remote"
      ? (await prisma.server.findUnique({ where: { id: target.serverId, teamId: target.expectedTeamId, ...target.endpoint }, select: { host: true } }))?.host
      : null;
    if (target.kind === "remote" && !remoteHost) return;
    const notice = buildInstallNotice(tmpl, hostPort, credentials, notes, remoteHost ? { host: remoteHost, protocol: "http:" } : undefined);
    const serverId = target.kind === "remote" ? target.serverId : null;
    const teamId = target.kind === "remote" ? target.expectedTeamId ?? null : null;
    const ref = await issueInstallReveal({ userId, teamId, serverId, slug: tmpl.slug }, containerId, notice);
    const query = new URLSearchParams({ reveal: ref, service: tmpl.slug, ...(serverId && { server: serverId }) });
    await createNotification({
      userId,
      teamId: target.kind === "remote" ? target.expectedTeamId : null,
      type: "system",
      notice: { code: "quickServiceInstalled", params: { name: tmpl.name } },
      actionUrl: `/quick-services?${query}`,
    });
  } catch {
    // Notification delivery should never flip a successfully started container into a failed install.
  }
}

/**
 * Where the failure notice leads: the page of the node the install ran on (`server`), told which install failed
 * and by which job, so it can show the job's reason to the person who opens it and link the task. The notice
 * itself never carries the reason: Docker's error text can hold anything the container was given, and the inbox
 * renders quick-service notices from their name alone.
 */
export function quickServiceInstallFailureUrl(slug: string, target?: QuickServiceTarget, jobId?: string) {
  const query = new URLSearchParams({
    ...(target?.kind === "remote" && { server: target.serverId }),
    failed: slug,
    ...(jobId && { task: `job:${jobId}` }),
  });
  return `/quick-services?${query}`;
}

async function notifyQuickServiceInstallFailure(userId: string | undefined, tmpl: ServiceTemplate, target?: QuickServiceTarget, jobId?: string) {
  if (!userId) return;
  try {
    await createNotification({
      userId,
      teamId: target?.kind === "remote" ? target.expectedTeamId : null,
      type: "system",
      notice: { code: "quickServiceInstallFailed", params: { name: tmpl.name, errorKey: "qsPage.reveal.failureDetail" } },
      actionUrl: quickServiceInstallFailureUrl(tmpl.slug, target, jobId),
    });
  } catch {
    // Preserve the original install error even if notification persistence is unavailable.
  }
}
