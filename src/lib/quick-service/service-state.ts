import { notThisService, ownedContainer } from "./container-ownership";
import { collectOptionPages } from "@/lib/db/collect-option-pages";
import { open } from "node:fs/promises";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { BusinessError, NotFoundError } from "@/lib/errors";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";
import { dockerErrorMessage, dockerExec, isDockerNoSuchContainerError, assertContainerStarted, type QuickServiceTarget } from "./docker-cli";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import {
  captureQuickServiceSnapshot,
  findPortLine,
  readListeningSockets,
  safeContainerName,
  withServiceOperationLock,
  writeQuickServiceAudit,
} from "./service-internals";
import { replacementJournal, restoreOriginalRunningState } from "./service-lifecycle-install";
import { resolveQuickServiceExecutionTarget, type QuickServiceRequester } from "./execution-authorization";
import {
  assertQuickServiceLease,
  rethrowIfQuickServiceLeaseLost,
  withQuickServiceLease,
  type QuickServiceLease,
} from "./lease";

/** Save the service row's state, fenced on the queued operation's job lease when there is one. */
export function saveServiceState(lease: QuickServiceLease | undefined, where: Prisma.QuickServiceWhereUniqueInput, data: Prisma.QuickServiceUpdateInput) {
  return withQuickServiceLease(lease, (db) => db.quickService.update({ where, data }));
}

const QUICK_SERVICE_LIST_SELECT = {
  id: true,
  slug: true,
  instanceKey: true,
  serverId: true,
  name: true,
  category: true,
  description: true,
  icon: true,
  image: true,
  port: true,
  path: true,
  internalPort: true,
  extraPortsJson: true,
  command: true,
  envJson: true,
  volumesJson: true,
  status: true,
  containerId: true,
  error: true,
  createdAt: true,
  server: { select: { id: true, name: true, host: true } },
} as const;

export async function listQuickServices(instanceKey: string = HUB_HOST_INSTANCE_KEY, teamId?: string | null) {
  const [locale, rows] = await Promise.all([getServerLocale(), collectOptionPages(page => prisma.quickService.findMany({
    where: {
      instanceKey, serverId: instanceKey === HUB_HOST_INSTANCE_KEY ? null : instanceKey,
      ...(instanceKey !== HUB_HOST_INSTANCE_KEY && teamId !== undefined ? { server: { teamId } } : {}),
    },
    orderBy: [{ category: "asc" }, { name: "asc" }, { id: "asc" }],
    ...page,
    select: QUICK_SERVICE_LIST_SELECT,
  }))]);
  return rows.map((row) => ({ ...row, error: localizeStoredText(row.error, locale) }));
}

export function serviceWhere(slug: string, instanceKey: string, target?: QuickServiceTarget) {
  return {
    instanceKey_slug: { instanceKey, slug },
    ...(target?.kind === "remote" && target.expectedTeamId !== undefined ? { server: { id: target.serverId, teamId: target.expectedTeamId, ...target.endpoint } } : {}),
  };
}

export async function syncServiceStatus(slug: string, instanceKey: string = HUB_HOST_INSTANCE_KEY, requester?: QuickServiceRequester) {
  return withServiceOperationLock(`${instanceKey}:${slug}`, () => syncServiceStatusUnlocked(slug, instanceKey, requester));
}

async function syncServiceStatusUnlocked(slug: string, instanceKey: string, requester?: QuickServiceRequester) {
  const lease = requester?.lease;
  const svc = await prisma.quickService.findUnique({ where: serviceWhere(slug, instanceKey) });
  if (!svc) throw new NotFoundError(encodeStructuredMessage({ code: "backend.quick-service.serviceNotFound" }));
  const target = await resolveQuickServiceExecutionTarget(svc, instanceKey, "sync", requester);
  const before = await captureQuickServiceSnapshot(slug, instanceKey, target);
  await writeQuickServiceAudit({
    target,
    action: "sync",
    slug: svc.slug,
    status: "started",
    diff: { before, after: null },
    lease,
  });

  const containerName = safeContainerName(svc.slug);
  const journal = replacementJournal(svc.error);
  let reconciledId: string | null = null;
  if (journal) {
    // Check both identities. A healthy process is not proof that post-install setup completed.
    const original = await ownedContainer(target, journal.previousId, svc.id, { storedId: journal.previousId });
    const current = await ownedContainer(target, containerName, svc.id, { storedId: journal.previousId, reconcile: true });
    const backupName = `${containerName}__prev_${journal.installId}`;
    if (current && current !== original) {
      if (await ownedContainer(target, containerName, svc.id, { storedId: current, installId: journal.installId }) !== current) throw notThisService();
    }
    if (original && current !== original) {
      const backup = await ownedContainer(target, backupName, svc.id, { storedId: journal.previousId });
      if (backup !== original) throw notThisService();
      if (current && journal.phase === "accepted") {
        await assertContainerStarted(target, current, lease?.signal);
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["rm", "-f", original], 15_000);
        reconciledId = current;
      } else {
        if (current) {
          await assertQuickServiceLease(lease);
          await dockerExec(target, ["rm", "-f", current], 15_000);
        }
        await assertQuickServiceLease(lease);
        await dockerExec(target, ["rename", original, containerName], 15_000);
        reconciledId = original;
      }
    } else if (original || (current && journal.phase === "accepted")) {
      reconciledId = original ?? current;
    } else {
      throw notThisService();
    }
    // Also covers interruption after rename and before start, with the original already canonical.
    if (original && reconciledId === original && journal.previousState === "running") await restoreOriginalRunningState(target, original, lease);
  }
  async function missing() {
    await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status: "stopped", containerId: null, ...(journal && { error: null }) });
    await writeQuickServiceAudit({
      target,
      action: "sync",
      slug,
      status: "succeeded",
      detail: { status: "stopped", missingContainer: true },
      diff: { before, after: { status: "stopped", containerExisted: false } },
      lease,
    });
    return "stopped";
  }
  try {
    // The container that exists now, with its id: an install whose final
    // save failed left the row "installing" with the replaced container's id.
    let id = await ownedContainer(target, containerName, svc.id, { storedId: svc.containerId, reconcile: svc.status === "installing" });
    if (journal && id !== reconciledId) throw notThisService();
    if (!id && svc.containerId) {
      // The recorded container may still run under another name: renamed on its host, or by a replacement interrupted
      // before replacements were journaled. Recording the service as stopped would drop the only id that finds it.
      id = await ownedContainer(target, svc.containerId, svc.id, { storedId: svc.containerId });
      if (id) throw notThisService();
    }
    if (!id) return missing();
    const [state = "", containerId = ""] = (await dockerExec(target, ["inspect", "--format={{.State.Status}}|{{.Id}}", id], 10_000)).trim().split("|");
    if (containerId !== id || !state) throw notThisService();
    const status = state === "running" ? "running" : "stopped";
    if (id === journal?.previousId && journal.previousState === "running" && status !== "running") throw notThisService();
    await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { status, error: null, containerId: id });
    await writeQuickServiceAudit({
      target,
      action: "sync",
      slug: svc.slug,
      status: "succeeded",
      detail: { status },
      diff: { before, after: { status, containerExisted: true } },
      lease,
    });
    return status;
  } catch (error) {
    rethrowIfQuickServiceLeaseLost(error, lease);
    if (journal) throw error;
    // Only Docker saying the container does not exist means stopped. A
    // timeout or an unreachable host says nothing about the container:
    // keep the recorded status, record why, and let the refresh fail.
    const message = dockerErrorMessage(error);
    if (!isDockerNoSuchContainerError(error)) {
      await saveServiceState(lease, serviceWhere(slug, instanceKey, target), { error: limitStoredMessage(message, 1000) });
      await writeQuickServiceAudit({
        target,
        action: "sync",
        slug: svc.slug,
        status: "failed",
        detail: { error: message },
        diff: { before, after: null },
        lease,
      });
      throw new BusinessError(limitStoredMessage(message, 500));
    }
    return missing();
  }
}

export async function checkPort(port: number): Promise<{ available: boolean; usedBy: string | null }> {
  if (!isValidTcpPort(port)) {
    return { available: false, usedBy: null };
  }
  try {
    const found = findPortLine(await readListeningSockets(), port);
    if (found) {
      const pidMatch = found.match(/pid=(\d+)/);
      let usedBy = "Unknown process";
      if (pidMatch) {
        const pid = pidMatch[1]!;
        try {
          const file = await open(`/proc/${pid}/cmdline`, "r");
          try {
            const buffer = Buffer.alloc(512);
            const { bytesRead } = await file.read(buffer);
            usedBy = buffer.toString("utf8", 0, bytesRead).replaceAll("\0", " ").trim().slice(0, 80) || `PID ${pid}`;
          } finally { await file.close(); }
        } catch {
          // /proc/<pid>/cmdline unreadable (process exited, permission) — use PID as label.
          usedBy = `PID ${pid}`;
        }
      }
      return { available: false, usedBy };
    }
    return { available: true, usedBy: null };
  } catch {
    // Port lookup/inspection failed — assume the port is available rather than blocking use.
    return { available: true, usedBy: null };
  }
}
