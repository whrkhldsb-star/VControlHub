/** Reserve ports and install a quick service, rolling the service row back if its replacement fails. */
import { storedDockerGuidance } from "@/lib/docker/diagnostics";
import { persistedPortOwners } from "./port-inventory";
import { ConflictError, BusinessError } from "@/lib/errors";
import { createNotification } from "@/lib/notification/service";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import type { QuickServiceCredential } from "./install-notice";
import {
  dockerErrorMessage,
  getDockerEnvironmentStatusFor,
  instanceKeyForTarget,
  isRemotePortAvailable,
  type QuickServiceTarget,
} from "./docker-cli";
import {
  allocatePort,
  assertTemplatePortsAvailable,
  readQuickServiceSnapshot,
  releasePortReservations,
  templateReservedPorts,
  validateTemplate,
  withPortAllocationLock,
  withServiceOperationLock,
  writeQuickServiceAudit,
  type QuickServiceSnapshot,
} from "./service-internals";
import type { ServiceTemplate } from "./types";
import { rethrowIfQuickServiceLeaseLost, withQuickServiceLease, type QuickServiceLease } from "./lease";
import {
  ContainerCommittedError,
  ReplacementPendingError,
  recreateDockerContainer,
} from "./container-replacement";

export {
  ContainerCommittedError,
  ReplacementPendingError,
  replacementJournal,
  restoreOriginalRunningState,
  recreateDockerContainer,
  notifyQuickServiceInstallSuccess,
} from "./container-replacement";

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
