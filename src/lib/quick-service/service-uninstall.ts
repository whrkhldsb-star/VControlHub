import { ownedContainer } from "./container-ownership";
import { prisma } from "@/lib/db";
import { ConflictError, BusinessError, NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { dockerErrorMessage, dockerExec } from "./docker-cli";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import {
  assertServiceNotBusy,
  captureQuickServiceSnapshot,
  getRemovableHostVolumes,
  assertExclusiveHostVolumes,
  planHubHostVolumeDeletion,
  removeExclusiveHostVolumes,
  safeContainerName,
  withServiceOperationLock,
  writeQuickServiceAudit,
  type HostVolumeDeletionPlan,
} from "./service-internals";
import { resolveQuickServiceExecutionTarget, type QuickServiceRequester } from "./execution-authorization";
import { assertQuickServiceLease, rethrowIfQuickServiceLeaseLost, withQuickServiceLease } from "./lease";
import { createLogger } from "@/lib/logging";
import { saveServiceState, serviceWhere } from "./service-state";

const qsLogger = createLogger("quick-service-lifecycle");

export interface UninstallServiceOptions {
  deleteVolumes?: boolean;
}

/** What an uninstall did with the service's host data: what it deleted, and what the Docker host never had. */
export type UninstallServiceResult = { removedVolumes: string[]; absentVolumes: string[] };

export async function uninstallService(
  slug: string,
  options: UninstallServiceOptions & { instanceKey?: string; requester?: QuickServiceRequester } = {},
): Promise<UninstallServiceResult> {
  const instanceKey = options.instanceKey ?? HUB_HOST_INSTANCE_KEY;
  const lease = options.requester?.lease;
  return withServiceOperationLock(`${instanceKey}:${slug}`, async () => {
    const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
    if (!svc) throw new NotFoundError(t("backend.quick-service.serviceNotFound"));
    const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "uninstall", options.requester);
    assertServiceNotBusy(svc, "uninstall");
    const hostPaths = options.deleteVolumes ? getRemovableHostVolumes(svc.volumesJson) : [];
    // Host paths in volumesJson live on the Docker host. A remote host's paths
    // cannot be bounded from here: the request refuses that deletion, and so does
    // the job (an older queued one), instead of reporting data deleted it kept.
    if (target.kind === "remote" && hostPaths.length > 0) {
      throw new BusinessError(apiCopy("apiCopy.remote.data.directory.deletion.is.not.supported.because.the.host.d20afa43"));
    }
    if (target.kind === "local") await assertExclusiveHostVolumes(svc.id, hostPaths);
    // Settled while the container still runs: every directory is proven to be the
    // daemon's own and deletable from here, or the whole uninstall is refused.
    const deletion: HostVolumeDeletionPlan = target.kind === "local"
      ? await planHubHostVolumeDeletion(target, hostPaths)
      : { remove: [], absent: [] };
    const before = await captureQuickServiceSnapshot(slug, instanceKey, target);
    await writeQuickServiceAudit({
      target,
      action: "uninstall",
      slug: svc.slug,
      status: "started",
      detail: { deleteVolumes: options.deleteVolumes === true },
      diff: { before, after: null },
      lease,
    });

    const containerName = safeContainerName(svc.slug);
    try {
      const id = await ownedContainer(target, containerName, svc.id, { storedId: svc.containerId });
      if (id) {
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["rm", "-f", id], 15_000);
      }
    } catch (err) {
      rethrowIfQuickServiceLeaseLost(err, lease);
      const msg = dockerErrorMessage(err);
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "error", error: `Uninstall failed: ${msg}` });
      await writeQuickServiceAudit({
        target,
        action: "uninstall",
        slug: svc.slug,
        status: "failed",
        detail: { error: msg.slice(0, 500) },
        diff: { before, after: { status: "error", error: `Uninstall failed: ${msg}` } },
        lease,
      });
      if (err instanceof ConflictError) throw err;
      throw new BusinessError(
        t("backend.quick-service.uninstallFailedWithMessage", {
          message: msg,
        }),
      );
    }

    // Only directories planHubHostVolumeDeletion proved to be the daemon's.
    if (deletion.remove.length > 0) await removeExclusiveHostVolumes(svc.id, deletion.remove, lease);

    try {
      await withQuickServiceLease(lease, (db) => db.quickService.delete({ where: serviceWhere(slug, instanceKey, target) }));
    } catch (err) {
      rethrowIfQuickServiceLeaseLost(err, lease);
      // The container is already gone but the DB row deletion failed
      // (e.g. transient connection drop) — keep the row but mark the
      // service as stopped so a follow-up uninstall can retry the
      // delete cleanly. The diff captures the "should have been
      // deleted" intent for the audit reader.
      const msg = err instanceof Error ? err.message.slice(0, 500) : String(err);
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "stopped", error: `Uninstall rollback: DB delete failed ${msg}` }).catch((err) => { qsLogger.warn("quickService status update failed", { error: err instanceof Error ? err.message : String(err) }); });
      await writeQuickServiceAudit({
        target,
        action: "uninstall",
        slug: svc.slug,
        status: "failed",
        detail: { error: msg, phase: "db-delete" },
        diff: { before, after: { status: "stopped", error: `Uninstall rollback: DB delete failed ${msg}` } },
        lease,
      });
      throw new BusinessError(
        t("backend.quick-service.uninstallRollbackFailed", { message: msg }),
      );
    }
    await writeQuickServiceAudit({
      target,
      action: "uninstall",
      slug: svc.slug,
      status: "succeeded",
      detail: { deleteVolumes: options.deleteVolumes === true, removedVolumes: deletion.remove.length },
      diff: { before, after: { status: "deleted" } },
      lease,
    });
    return { removedVolumes: deletion.remove, absentVolumes: deletion.absent };
  });
}
