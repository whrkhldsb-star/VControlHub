import { apiCopy } from "@/lib/i18n/api-copy";
import path, { posix } from "node:path";
import type { Prisma } from "@prisma/client";
import { dockerErrorMessage, type QuickServiceTarget } from "./docker-cli";
import { computeLeaseMs } from "@/lib/job/lease";
import { lockQuickServiceLease, type QuickServiceLease } from "./lease";
import { statDockerHostPaths, type DockerHostPathIdentity } from "./mount-check";
import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { rm } from "node:fs/promises";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ValidationError } from "@/lib/errors";
import { isValidTcpPort } from "@/lib/runtime/listen-port";
import type { ServiceTemplate } from "./types";
import { t } from "@/lib/i18n/service-translations";

/* -- Safety regexes ----------------------------------------------------- */

const SAFE_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A component separator must consume punctuation; it cannot repartition a run of letters.
const IMAGE_COMPONENT = "[a-z0-9]+(?:(?:\\.|_{1,2}|-+)[a-z0-9]+)*";
const SAFE_IMAGE_RE = new RegExp(`^(?:${IMAGE_COMPONENT}:[0-9]+/)?${IMAGE_COMPONENT}(?:/${IMAGE_COMPONENT})*(?::[A-Za-z0-9_.-]{1,128}|@[A-Za-z0-9_+.-]+:[A-Fa-f0-9=:]+)?$`);
const SAFE_VOLUME_OPTION_RE = /^(?:ro|rw|z|Z|cached|delegated|consistent|rshared|rslave|rprivate|shared|slave|private)$/;
const HOST_VOLUME_ROOTS = ["/opt/", "/srv/"];
export const TRUSTED_HOST_MOUNTS = new Set(["/etc/timezone", "/etc/localtime"]);
export const DOCKER_SOCKET = "/var/run/docker.sock";
/**
 * Under the allowed roots, the platform's own directories are still off limits:
 * a third-party template could mount /opt/VControlHub read-write into
 * a container, and an uninstall with "delete data" would rm -rf it.
 */
const PROTECTED_HOST_PREFIXES = [
  ...new Set([
    process.cwd(),
    "/opt/VControlHub",
    "/opt/vcontrolhub",
    "/srv/VControlHub",
    "/srv/vcontrolhub",
  ].map((entry) => entry.replace(/\/+$/, ""))),
];

function isProtectedHostPath(hostPath: string) {
  return PROTECTED_HOST_PREFIXES.some((prefix) => prefix.startsWith("/") && (hostPath === prefix || hostPath.startsWith(`${prefix}/`) || prefix.startsWith(`${hostPath}/`)));
}

export function safeContainerName(slug: string): string {
  if (!SAFE_CONTAINER_RE.test(slug)) throw new ValidationError(t("backend.quick-service.serviceIdentifierIsInvalid"));
  return `qs-${slug}`;
}

export function assertTcpPort(port: number, label = "Port") {
  if (!isValidTcpPort(port)) {
    throw new ValidationError(apiCopy("apiCopy.is.invalid.please.use.a.port.in.the.range.1.65535.9d95d0ea", { v0: String(label), v1: String(port) }));
  }
}

export function assertImage(image: string) {
  if (typeof image !== "string" || image.length > 1024 || !SAFE_IMAGE_RE.test(image)) throw new ValidationError(t("backend.quick-service.imageNameIsInvalid"));
}

export function normalizeVolumeEndpoint(value: unknown, label: string) {
  // A template from a third-party source may carry any JSON shape here; a
  // non-string used to surface as a TypeError (internal error) instead of a
  // validation message.
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed.startsWith("/") || trimmed.includes("\0") || trimmed.includes("..")) {
    throw new ValidationError(apiCopy("apiCopy.path.is.invalid.fd173ea1", { v0: String(label) }));
  }
  return posix.normalize(trimmed).replace(/\/+$/, "") || "/";
}

export function splitContainerPathAndOptions(raw: string) {
  const [containerPath, ...options] = raw.split(":");
  const normalizedPath = normalizeVolumeEndpoint(containerPath!, "Container mount");
  for (const option of options) {
    if (!SAFE_VOLUME_OPTION_RE.test(option)) throw new ValidationError(apiCopy("apiCopy.mount.option.is.invalid.4d595790", { v0: String(option) }));
  }
  return [normalizedPath, ...options].join(":");
}

function assertHostVolumeAllowed(hostPath: string, template: ServiceTemplate) {
  if (hostPath === DOCKER_SOCKET) {
    if (template.allowDockerSocket === true) return;
    throw new BusinessError(t("backend.quick-service.remoteApplicationsAreNotAllowedToMountThe"));
  }
  if (TRUSTED_HOST_MOUNTS.has(hostPath)) return;
  if (isProtectedHostPath(hostPath)) {
    throw new BusinessError(t("backend.quick-service.hostMountIsPlatformDirectory", { path: hostPath }));
  }
  if (!hostPath.includes(":") && HOST_VOLUME_ROOTS.some((root) => hostPath.startsWith(root))) return;
  throw new BusinessError(
    t("backend.quick-service.hostMountOutsideAllowedRoots", { path: hostPath }),
  );
}

function isRemovableHostVolume(hostPath: string) {
  if (hostPath === DOCKER_SOCKET || TRUSTED_HOST_MOUNTS.has(hostPath)) return false;
  if (hostPath === "/opt" || hostPath === "/srv") return false;
  if (isProtectedHostPath(hostPath)) return false;
  return HOST_VOLUME_ROOTS.some((root) => hostPath.startsWith(root));
}

function hostVolumePaths(rawVolumesJson: string) {
  const volumes: unknown = JSON.parse(rawVolumesJson);
  if (!Array.isArray(volumes)) throw new ValidationError(t("backend.quickService.unreadableVolumes"));
  return volumes.map((volume: { host: unknown }) => normalizeVolumeEndpoint(volume?.host, "Host mount"));
}

export function getRemovableHostVolumes(rawVolumesJson: string) {
  return [...new Set(hostVolumePaths(rawVolumesJson).filter(isRemovableHostVolume))];
}

// Docker bind mounts follow links in host paths. Resolve existing ancestors
// even when a service has not created its final data directory yet.
function physicalHostPath(host: string): string {
  try {
    return realpathSync.native(host);
  } catch (error) {
    const parent = path.dirname(host);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === host) throw error;
    return path.join(physicalHostPath(parent), path.basename(host));
  }
}

function containsPath(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

export async function assertExclusiveHostVolumes(
  serviceId: string,
  paths: string[],
  db: Pick<Prisma.TransactionClient, "quickService"> = prisma,
) {
  if (!paths.length) return;
  const candidates = paths.map(host => ({ host, physical: physicalHostPath(host) }));
  for (const { host, physical } of candidates) {
    if (process.platform !== "win32" && !isRemovableHostVolume(physical)) {
      throw new ConflictError(t("backend.quick-service.hostMountOutsideAllowedRoots", { path: host }));
    }
  }
  const others = await db.quickService.findMany({ where: { id: { not: serviceId }, OR: [{ instanceKey: "hub-host" }, { serverId: null }] }, select: { volumesJson: true } });
  for (const other of others) {
    for (const host of hostVolumePaths(other.volumesJson)) {
      const physical = physicalHostPath(host);
      const overlap = candidates.find(candidate => containsPath(physical, candidate.physical) || containsPath(candidate.physical, physical)
        || containsPath(host, candidate.host) || containsPath(candidate.host, host));
      if (overlap) throw new ConflictError(t("backend.quickService.volumeInUse", { path: overlap.host }));
    }
  }
}

/** Whether anything (even a dangling link) exists at `path` for this process. */
function hostPathPresent(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function dataDirectoryNotRemovable(path: string, reason: string, containerRemoved = false) {
  const outcome = containerRemoved
    ? "the container was removed but the data directory remains; delete it on the Docker host."
    : "nothing was removed. Uninstall again keeping the data, then delete the directory on the Docker host.";
  return new BusinessError(t("backend.quick-service.uninstallFailedWithMessage", {
    message: `the data directory ${path} on the Docker host cannot be deleted from VControlHub (${reason}); ${outcome}`,
  }));
}

/** What a hub-host uninstall with deleteVolumes will delete (`remove`), and what the Docker host never had (`absent`). */
export type HostVolumeDeletionPlan = { remove: string[]; absent: string[] };

function sameHostPath(local: BigIntStats, daemon: DockerHostPathIdentity) {
  return String(local.dev) === daemon.device && String(local.ino) === daemon.inode;
}

/**
 * Decide, before the container is touched, which hub-host data directories this process can really delete. The
 * paths name the Docker daemon's filesystem. When VControlHub itself runs in a container with only the host's Docker
 * socket mounted, they do not exist in this process's filesystem, or name something else: rm({ force: true })
 * then "removed" nothing and the uninstall reported the data deleted while it stayed on disk. Each path is compared
 * as the daemon's host sees it (a helper container, statDockerHostPaths) and as this process sees it: both must be the
 * same file, by device and inode, and not a symbolic link. A path the Docker host does not have holds nothing to
 * delete (a same-named path here is not the service's data and is left alone). Anything else refuses the deletion.
 */
export async function planHubHostVolumeDeletion(target: QuickServiceTarget, paths: string[]): Promise<HostVolumeDeletionPlan> {
  if (!paths.length) return { remove: [], absent: [] };
  let onDaemon: Array<DockerHostPathIdentity | null>;
  try {
    onDaemon = await statDockerHostPaths(target, paths);
  } catch (error) {
    throw dataDirectoryNotRemovable(paths.join(", "), `the Docker host could not be inspected: ${dockerErrorMessage(error).slice(0, 300)}`);
  }
  const plan: HostVolumeDeletionPlan = { remove: [], absent: [] };
  for (const [index, path] of paths.entries()) {
    const daemon = onDaemon[index] ?? null;
    let local: BigIntStats | null = null;
    try {
      local = lstatSync(path, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw dataDirectoryNotRemovable(path, `it cannot be read here: ${code ?? "error"}`);
    }
    if (!daemon) {
      plan.absent.push(path);
      continue;
    }
    if (daemon.type === "symbolic link" || local?.isSymbolicLink()) throw dataDirectoryNotRemovable(path, "it is a symbolic link");
    if (!local) throw dataDirectoryNotRemovable(path, "it is not visible to VControlHub, which may run in a container without the host directory");
    if (!sameHostPath(local, daemon)) throw dataDirectoryNotRemovable(path, "VControlHub sees a different directory at that path");
    plan.remove.push(path);
  }
  return plan;
}

/**
 * A large data directory takes minutes to delete, and the table stays locked until it is gone: the transaction may
 * last as long as the job's lease (Prisma would end it after five seconds).
 */
const DATA_REMOVAL_TIMEOUT_MS = computeLeaseMs("quick-service");

export async function removeExclusiveHostVolumes(serviceId: string, paths: string[], lease?: QuickServiceLease) {
  if (!paths.length) return;
  await prisma.$transaction(async (tx) => {
    // Only the job attempt that still owns this uninstall deletes data.
    if (lease) await lockQuickServiceLease(tx, lease);
    // Protect the last reference check and removal against concurrent inserts
    // and volume changes, including those from another worker.
    await tx.$executeRaw`LOCK TABLE "quick_services" IN SHARE MODE`;
    await assertExclusiveHostVolumes(serviceId, paths, tx);
    for (const path of paths) {
      // Asynchronous: meanwhile the worker's other jobs keep their heartbeats and leases.
      await rm(path, { recursive: true, force: true });
      // planHubHostVolumeDeletion proved the path existed: still there means it was not deleted.
      if (hostPathPresent(path)) throw dataDirectoryNotRemovable(path, "it is still present after deletion", true);
    }
  }, { timeout: DATA_REMOVAL_TIMEOUT_MS });
}

export function validateTemplate(template: ServiceTemplate) {
  safeContainerName(template.slug);
  assertImage(template.image);
  assertTcpPort(template.defaultPort, "Default port");
  if (template.internalPort !== undefined) assertTcpPort(template.internalPort, "Container port");
  for (const ep of template.extraPorts ?? []) {
    assertTcpPort(ep.host, "Extra port");
    assertTcpPort(ep.container, "Extra container port");
  }
  for (const key of Object.keys(template.envJson)) {
    if (!SAFE_ENV_KEY_RE.test(key)) throw new ValidationError(apiCopy("apiCopy.environment.variable.name.is.invalid.fb97e0f0", { v0: String(key) }));
  }
  for (const vol of template.volumesJson) {
    const host = normalizeVolumeEndpoint(vol.host, "Host mount");
    assertHostVolumeAllowed(host, template);
    splitContainerPathAndOptions(vol.container);
  }
}

export function parseCommandArgs(command?: string): string[] {
  if (!command?.trim()) return [];
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (const ch of command) {
    if (!/\s/.test(ch)) started = true;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        started = false;
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (escaping || quote) throw new ValidationError(t("backend.quick-service.startupCommandFormatIsInvalid"));
  if (started) args.push(current);
  return args;
}
