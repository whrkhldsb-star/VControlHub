/**
 * Public lifecycle API for quick services (install / uninstall / start /
 * stop / update / sync) plus the read-only listing helpers and the port
 * availability probe used by the install form.
 */

import { ownedContainer } from "./container-ownership";
import { prisma } from "@/lib/db";
import { ConflictError, BusinessError, NotFoundError, ValidationError } from "@/lib/errors";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { dockerErrorMessage, dockerExec, getContainerHealthFor, getContainerLogTailFor, isDockerNoSuchContainerError, assertContainerStarted } from "./docker-cli";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import {
  assertServiceNotBusy,
  captureQuickServiceSnapshot,
  safeContainerName,
  withServiceOperationLock,
  writeQuickServiceAudit,
} from "./service-internals";
import {
  ContainerCommittedError,
  ReplacementPendingError,
  notifyQuickServiceInstallSuccess,
  recreateDockerContainer,
} from "./service-lifecycle-install";
import { regenerateInstallSecrets } from "./install-notice";
import { resolveQuickServiceExecutionTarget, type QuickServiceRequester } from "./execution-authorization";
import { assertQuickServiceLease, rethrowIfQuickServiceLeaseLost } from "./lease";
import { SERVICE_CATALOG } from "./catalog";
import type { ServiceTemplate } from "./types";
import { saveServiceState, serviceWhere } from "./service-state";

export { listQuickServices, syncServiceStatus, checkPort } from "./service-state";
export { type UninstallServiceOptions, type UninstallServiceResult, uninstallService } from "./service-uninstall";

export { installService } from "./service-lifecycle-install";

export async function startService(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY, requester?: QuickServiceRequester) {
  const lease = requester?.lease;
  return withServiceOperationLock(`${instanceKey}:${slug}`, async () => {
    const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
    if (!svc) throw new NotFoundError(encodeStructuredMessage({ code: "backend.quick-service.serviceNotFound" }));
    const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "start", requester);
    assertServiceNotBusy(svc);
    const before = await captureQuickServiceSnapshot(slug, instanceKey, target);
    await writeQuickServiceAudit({
      target,
      action: "start",
      slug: svc.slug,
      status: "started",
      diff: { before, after: null },
      lease,
    });

    const containerName = safeContainerName(svc.slug);
    const id = await ownedContainer(target, containerName, svc.id, { storedId: svc.containerId });
    let startError: unknown = null;
    try {
      if (id) {
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["start", id], 30_000);
      }
    } catch (error) {
      rethrowIfQuickServiceLeaseLost(error, lease);
      startError = error;
    }
    if (id && !startError) {
      // `docker start` returning only means the start was accepted: hold an
      // existing container to the same acceptance as a new one, or one
      // whose process exits at once was recorded as running.
      try {
        await assertContainerStarted(target, id, lease?.signal);
      } catch (error) {
        rethrowIfQuickServiceLeaseLost(error, lease);
        const msg = dockerErrorMessage(error);
        await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: msg });
        await writeQuickServiceAudit({
          target,
          action: "start",
          slug: svc.slug,
          status: "failed",
          detail: { mode: "existing-container", error: msg },
          diff: { before, after: { status: "error", mode: "existing-container" } },
          lease,
        });
        throw error;
      }
      // Bookkeeping failures after a successful start propagate as-is; they
      // must not fall into the recreate path below.
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "running", error: null });
      await writeQuickServiceAudit({
        target,
        action: "start",
        slug: svc.slug,
        status: "succeeded",
        detail: { mode: "existing-container" },
        diff: { before, after: { status: "running", mode: "existing-container" } },
        lease,
      });
      return;
    }
    if (startError && !isDockerNoSuchContainerError(startError)) {
      // The container exists (or its state is unknown) but would not start:
      // re-creating it would not fix that and would replace a container the
      // operator may need to inspect.
      const msg = dockerErrorMessage(startError);
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: msg });
      await writeQuickServiceAudit({
        target,
        action: "start",
        slug: svc.slug,
        status: "failed",
        detail: { error: msg, mode: "existing-container" },
        diff: { before, after: { status: "error", error: msg } },
        lease,
      });
      throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.startFailedWithMessage", params: { message: msg } }));
    }
    {
      // The container is gone — re-create it from the stored template.
      const tmpl = templateFromStoredService(svc);
      try {
        await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "installing", error: null });
        await recreateDockerContainer(svc.id, tmpl, svc.port, { target, previousId: svc.containerId, auditAction: "start", lease });
        await writeQuickServiceAudit({
          target,
          action: "start",
          slug: svc.slug,
          status: "succeeded",
          detail: { mode: "recreated-container" },
          diff: { before, after: { status: "running", mode: "recreated-container" } },
          lease,
        });
      } catch (err) {
        if (err instanceof ContainerCommittedError || err instanceof ReplacementPendingError) throw err;
        rethrowIfQuickServiceLeaseLost(err, lease);
        const msg = dockerErrorMessage(err);
        await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: msg });
        await writeQuickServiceAudit({
          target,
          action: "start",
          slug: svc.slug,
          status: "failed",
          detail: { error: msg },
          diff: { before, after: { status: "error", error: msg } },
          lease,
        });
        throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.startFailedWithMessage", params: { message: msg } }));
      }
    }
  });
}

/**
 * The template to re-create a stored service from (start after the container was removed, update). The row keeps
 * the host port, but the port inside the container is a fact of the image: a template without an internalPort
 * listens on its default port, and that is not the host port the user chose at install. Rebuilt from the host
 * port, an app installed on 18096 became `-p 18096:18096` and answered nowhere while showing "running". The
 * built-in catalog entry supplies what the row does not hold (the internal port, and the permission to mount the
 * Docker socket, which Portainer and Gladys need and which validation otherwise refuses).
 */
export function templateFromStoredService(svc: {
  slug: string; name: string; category: string; icon: string; description: string; image: string; port: number;
  internalPort: number | null; path: string; envJson: string; volumesJson: string; extraPortsJson: string | null; command: string | null;
}): ServiceTemplate {
  const builtIn = SERVICE_CATALOG.find((entry) => entry.slug === svc.slug);
  return {
    slug: svc.slug,
    name: svc.name,
    category: svc.category,
    icon: svc.icon,
    description: svc.description,
    image: svc.image,
    defaultPort: builtIn?.defaultPort ?? svc.port,
    // A built-in entry that names the image's port wins over the row: installs made before the entry named it
    // stored the host port's default there (8110 for File Browser, which listens on 80) and stayed unreachable
    // through every update.
    internalPort: builtIn?.internalPort ?? svc.internalPort ?? builtIn?.defaultPort ?? undefined,
    path: svc.path,
    envJson: JSON.parse(svc.envJson),
    volumesJson: JSON.parse(svc.volumesJson),
    extraPorts: JSON.parse(svc.extraPortsJson || "[]"),
    command: svc.command ?? undefined,
    ...(builtIn?.allowDockerSocket ? { allowDockerSocket: true } : {}),
  };
}

export async function updateService(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY, requester?: QuickServiceRequester) {
  const lease = requester?.lease;
  return withServiceOperationLock(`${instanceKey}:${slug}`, async () => {
    const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
    if (!svc) throw new NotFoundError(encodeStructuredMessage({ code: "backend.quick-service.serviceNotFound" }));
    const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "update", requester);
    assertServiceNotBusy(svc);
    const containerName = safeContainerName(svc.slug);
    const before = await captureQuickServiceSnapshot(slug, instanceKey, target);
    const oldImage = svc.image;
    await writeQuickServiceAudit({
      target,
      action: "update",
      slug: svc.slug,
      status: "started",
      detail: { image: svc.image },
      diff: { before, after: null },
      lease,
    });

    const tmpl = templateFromStoredService(svc);

    try {
      // A pull can take minutes: it stops with the job's lease. Every step that
      // changes the service checks ownership again (recreateDockerContainer).
      await assertQuickServiceLease(lease);
      await dockerExec(target, ["pull", svc.image], 300_000, lease?.signal);
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "installing", error: null });
      await recreateDockerContainer(svc.id, tmpl, svc.port, { target, previousId: svc.containerId, auditAction: "update", lease });
      const health = await getContainerHealthFor(target, containerName);
      const logTail = await getContainerLogTailFor(target, containerName);
      await writeQuickServiceAudit({
        target,
        action: "update",
        slug: svc.slug,
        status: "succeeded",
        detail: { image: svc.image, health },
        diff: {
          before,
          after: { status: "running", image: svc.image, health, oldImage },
        },
        lease,
      });
      return { status: "running", health, logTail };
    } catch (err) {
      if (err instanceof ContainerCommittedError || err instanceof ReplacementPendingError) throw err;
      // Lost the job: record nothing; the next owner (or the stuck-install sweep) reads Docker.
      rethrowIfQuickServiceLeaseLost(err, lease);
      const msg = dockerErrorMessage(err);
      const failure = encodeStructuredMessage({ code: "backend.quick-service.updateFailedWithMessage", params: { message: msg } });
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: failure });
      await writeQuickServiceAudit({
        target,
        action: "update",
        slug: svc.slug,
        status: "failed",
        detail: { image: svc.image, error: msg },
        diff: { before, after: { status: "error", image: oldImage, error: failure } },
        lease,
      });
      if (err instanceof ConflictError) throw err;
      throw new BusinessError(failure);
    }
  });
}

/**
 * Recreate an installed service's container with freshly generated sign-in secrets.
 *
 * The initial credentials of an install can be confirmed away or expire; without this the only way back was
 * to uninstall and lose the configuration. Only apps whose secret takes effect on a new container are accepted
 * (see credential-reset.ts). Data directories are kept; the old secret stops working once the new container runs.
 * The new details go to the requester through the same reveal link an install uses.
 */
export async function resetServiceCredentials(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY, requester?: QuickServiceRequester) {
  const lease = requester?.lease;
  return withServiceOperationLock(`${instanceKey}:${slug}`, async () => {
    const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
    if (!svc) throw new NotFoundError(encodeStructuredMessage({ code: "backend.quick-service.serviceNotFound" }));
    const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "reset_credentials", requester);
    assertServiceNotBusy(svc);
    const fresh = regenerateInstallSecrets(templateFromStoredService(svc));
    if (!fresh) throw new ValidationError(encodeStructuredMessage({ code: "backend.quickService.credentialResetUnsupported" }));
    const where = serviceWhere(slug, instanceKey, target);
    const userId = requester?.createdBy ?? undefined;
    const notify = (containerId: string | null | undefined) => containerId && !lease?.signal.aborted
      ? notifyQuickServiceInstallSuccess(userId, fresh.template, svc.port, fresh.credentials, fresh.notes, target, containerId)
      : Promise.resolve();
    await writeQuickServiceAudit({ target, userId, action: "update", slug: svc.slug, status: "started", detail: { image: svc.image, credentialsReset: true }, lease });
    try {
      await assertQuickServiceLease(lease);
      // The new settings are saved first: a later start or update must rebuild the container from them.
      await saveServiceState(lease, where, { status: "installing", error: null, envJson: JSON.stringify(fresh.template.envJson) });
      const saved = await recreateDockerContainer(svc.id, fresh.template, svc.port, { target, previousId: svc.containerId, auditAction: "update", userId, lease });
      await notify(saved.containerId);
      return { status: "running" as const };
    } catch (err) {
      if (err instanceof ContainerCommittedError) {
        // The new container runs with the new secret although its state was not saved: the details must still reach the operator.
        await notify(err.containerId);
        throw err;
      }
      if (err instanceof ReplacementPendingError) throw err;
      rethrowIfQuickServiceLeaseLost(err, lease);
      const msg = dockerErrorMessage(err);
      const failure = encodeStructuredMessage({ code: "backend.quickService.credentialResetFailed", params: { message: msg } });
      // The previous container is back in place, and with it the previous settings.
      await saveServiceState(lease, where, { status: "error", error: failure, envJson: svc.envJson });
      await writeQuickServiceAudit({ target, userId, action: "update", slug: svc.slug, status: "failed", detail: { image: svc.image, credentialsReset: true, error: msg }, lease });
      if (err instanceof ConflictError) throw err;
      throw new BusinessError(failure);
    }
  });
}

export async function stopService(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY, requester?: QuickServiceRequester) {
  const lease = requester?.lease;
  return withServiceOperationLock(`${instanceKey}:${slug}`, async () => {
    const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
    if (!svc) throw new NotFoundError(encodeStructuredMessage({ code: "backend.quick-service.serviceNotFound" }));
    const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "stop", requester);
    assertServiceNotBusy(svc);
    const before = await captureQuickServiceSnapshot(slug, instanceKey, target);
    await writeQuickServiceAudit({
      target,
      action: "stop",
      slug: svc.slug,
      status: "started",
      diff: { before, after: null },
      lease,
    });

    const containerName = safeContainerName(svc.slug);
    try {
      const id = await ownedContainer(target, containerName, svc.id, { storedId: svc.containerId });
      if (id) {
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["stop", id], 30_000);
      }
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "stopped", error: null });
      await writeQuickServiceAudit({
        target,
        action: "stop",
        slug: svc.slug,
        status: "succeeded",
        diff: { before, after: { status: "stopped" } },
        lease,
      });
    } catch (err) {
      rethrowIfQuickServiceLeaseLost(err, lease);
      const msg = dockerErrorMessage(err);
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: msg });
      await writeQuickServiceAudit({
        target,
        action: "stop",
        slug: svc.slug,
        status: "failed",
        detail: { error: msg },
        diff: { before, after: { status: "error", error: msg } },
        lease,
      });
      throw new BusinessError(encodeStructuredMessage({ code: "backend.quick-service.stopFailedWithMessage", params: { message: msg } }));
    }
  });
}
