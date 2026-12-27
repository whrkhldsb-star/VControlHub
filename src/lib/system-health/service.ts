import { access, readFile } from "node:fs/promises";

import { missingAuditRecords } from "@/lib/audit/service";
import { prisma } from "@/lib/db";
import { isPgPoolTimeout, postgresErrorCode, prismaErrorCode } from "@/lib/errors/adapters";
import { config } from "@/lib/config/env";
import { configuredPlatformChannels } from "@/lib/notification/platform-channels";
import { getWorkerRuntimeHealth } from "@/lib/workers/runtime-health";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere, activeCustomerTeamWhere, isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { processAccount } from "@/lib/runtime/platform-paths";
import { runningBuildLabel } from "@/lib/runtime/build-info";
import { runHealthCheckCommand } from "./command-runner";
import { unwritableDataDirectories } from "./data-directories";
import { databaseConnectionRoom } from "./database-connections";
import { deploymentServiceChecks } from "./deployment-services";

export type SystemHealthStatus = "healthy" | "warning" | "critical";

export type SystemHealthCheck = {
  id: string;
  label: string;
  status: SystemHealthStatus;
  message: string;
  detail?: string;
  params?: Record<string, string | number>;
  messageCode?: string;
};

export type SystemHealthSummary = {
  total: number;
  healthy: number;
  warning: number;
  critical: number;
  overall: SystemHealthStatus;
};

export type SystemHealthReport = {
  generatedAt: string;
  summary: SystemHealthSummary;
  checks: SystemHealthCheck[];
};

/**
 * The installer names the units after APP_SLUG (deploy/install.sh
 * SERVICE_PREFIX), as the restore steps and scripts/restore.mjs already
 * assume. Fixed "vcontrolhub-" names made every install under another slug
 * report its three services as stopped (critical) while they were running.
 */
function insideCompose() {
  return process.env.VCONTROLHUB_DEPLOY_MODE?.trim().toLowerCase() === "compose";
}

async function serviceChecks(platform: NodeJS.Platform = process.platform) {
  // The Compose entrypoint supervises its own processes. There are no host systemd units in the image.
  if (insideCompose()) return [];
  const cgroup = platform === "linux" ? await readFile("/proc/self/cgroup", "utf8").catch(() => "") : "";
  const apache = platform === "linux" && await access("/etc/apache2/sites-enabled/next-proxy.conf").then(() => true, () => false);
  return deploymentServiceChecks({ platform, appSlug: config.app.appSlug || "vcontrolhub",
    servicePrefix: process.env.SERVICE_PREFIX, cgroup, proxy: apache ? "apache2" : process.env.SKIP_CADDY === "1" ? undefined : "caddy" });
}

function safeExecFile(file: string, args: string[]): Promise<string | null> {
  return runHealthCheckCommand({ file, args });
}

export function summarizeSystemHealth(checks: SystemHealthCheck[]): SystemHealthSummary {
  const summary = checks.reduce(
    (acc, check) => {
      acc[check.status] += 1;
      return acc;
    },
    { total: checks.length, healthy: 0, warning: 0, critical: 0, overall: "healthy" as SystemHealthStatus },
  );
  summary.overall = summary.critical > 0 ? "critical" : summary.warning > 0 ? "warning" : "healthy";
  return summary;
}

async function checkDataDirectories(projectRoot: string, platform: NodeJS.Platform = process.platform): Promise<SystemHealthCheck> {
  const refused = await unwritableDataDirectories(projectRoot);
  const check = { id: "data-directories", label: "Data directories" };
  if (!refused.length) return { ...check, status: "healthy", message: "Backups, images and the file history can be written", messageCode: "healthy" };
  const paths = refused.join("\n");
  return {
    ...check, status: "warning", message: `The service's account cannot write to ${paths}`, detail: paths,
    params: { count: refused.length, paths, user: processAccount(), platform: insideCompose() ? "compose" : platform }, messageCode: "warning",
  };
}

async function checkDatabaseConnections(): Promise<SystemHealthCheck[]> {
  // A database that does not answer is the first check's to report.
  const params = await databaseConnectionRoom().catch(() => null);
  if (!params) return [];
  const enough = params.needed <= params.room;
  return [{
    id: "database-connections", label: "Database connection limit", status: enough ? "healthy" : "warning",
    message: `The platform opens up to ${params.needed} connections; PostgreSQL has room for ${params.room}`,
    params, messageCode: enough ? "healthy" : "warning",
  }];
}

/** A running service can still have a stalled queue consumer. Check all live instances of each worker. */
async function checkWorkers(session?: TeamSession): Promise<SystemHealthCheck[]> {
  if (!session || !isGlobalTeamManager(session) || !sessionHasPermission(session, "task:read")) return [];
  const workers = await getWorkerRuntimeHealth().catch(() => null);
  const check = { id: "worker-heartbeats", label: "Background worker heartbeats" };
  if (!workers) return [{ ...check, status: "warning", message: "Worker status unavailable", messageCode: "unavailable" }];
  const missing = workers.filter(worker => !worker.healthy);
  const total = workers.length;
  const healthy = total - missing.length;
  const status = !missing.length ? "healthy" : healthy ? "warning" : "critical";
  return [{
    ...check, status, messageCode: status, message: `${healthy} of ${total} workers healthy`,
    params: { healthy, total },
    // The identifiers match the worker logs. Hostnames, process IDs and raw errors stay out of the report.
    ...(missing.length && { detail: missing.map(worker => worker.id).join(", ") }),
  }];
}

async function checkAuditRecords(): Promise<SystemHealthCheck[]> {
  // Of the last 30 days, as the sentences say.
  const count = await missingAuditRecords(new Date(Date.now() - 30 * 24 * 60 * 60_000)).catch(() => null);
  if (count === null) return [];
  const params = { count };
  return [count
    ? { id: "audit-records", label: "Audit records", status: "warning", message: `${count} audit records of the last 30 days could not be written`, params, messageCode: "warning" }
    : { id: "audit-records", label: "Audit records", status: "healthy", message: "Every audit record was written", params, messageCode: "healthy" }];
}

// Driver messages can contain credentials, connection URLs and SQL. Only the category belongs in the report.
function databaseFailure(error: unknown) {
  const postgres = postgresErrorCode(error);
  const prismaCode = prismaErrorCode(error);
  if (postgres === "53300" || prismaCode === "P2037") return "capacity";
  if (isPgPoolTimeout(error) || prismaCode === "P2024") return "timeout";
  if (postgres === "3D000" || prismaCode === "P1003") return "missing";
  if (postgres?.startsWith("28") || prismaCode === "P1000" || prismaCode === "P1010") return "access";
  return "critical";
}

async function databaseChecks(session?: TeamSession): Promise<SystemHealthCheck[]> {
  const database = { id: "database", label: "Database connection" };
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    // Don't queue more pool checkouts when the first one already failed.
    return [{ ...database, status: "critical", message: "Database is unavailable", messageCode: databaseFailure(error) }];
  }

  const [connections, audit, workers, serverCount, storageNodeCount, configured] = await Promise.all([
    checkDatabaseConnections(), checkAuditRecords(), checkWorkers(session),
    prisma.server.count({ where: session ? serverTeamWhere(session) : {} }).catch(() => -1),
    prisma.storageNode.count({ where: session ? activeCustomerTeamWhere(session) : {} }).catch(() => -1),
    configuredPlatformChannels().catch(() => null),
  ]);
  const checks: SystemHealthCheck[] = [
    { ...database, status: "healthy", message: "Database is queryable", messageCode: "healthy" },
    ...connections, ...audit, ...workers,
  ];
  checks.push({
    id: "server-inventory",
    label: "Server inventory",
    status: serverCount >= 0 ? "healthy" : "warning",
    message: serverCount >= 0 ? `${serverCount} ${serverCount === 1 ? "server" : "servers"} under management` : "Unable to read servers",
    params: serverCount >= 0 ? { count: serverCount } : undefined,
    messageCode: serverCount >= 0 ? "healthy" : "warning",
  });
  checks.push({
    id: "storage-inventory",
    label: "Cloud drive storage nodes",
    status: storageNodeCount > 0 ? "healthy" : "warning",
    message: storageNodeCount < 0 ? "Unable to read storage nodes" : storageNodeCount > 0 ? `${storageNodeCount} storage nodes configured` : "No storage nodes configured yet",
    params: storageNodeCount > 0 ? { count: storageNodeCount } : undefined,
    messageCode: storageNodeCount < 0 ? "unavailable" : storageNodeCount > 0 ? "healthy" : "warning",
  });

  const notification = { id: "notification-settings", label: "Notification channel configuration" };
  if (!configured) {
    checks.push({ ...notification, status: "warning", message: "Unable to read notification settings", messageCode: "unavailable" });
  } else if (configured.length) {
    checks.push({
      ...notification, status: "healthy", message: `${configured.length} notification channel configurations saved`,
      params: { count: configured.length, channels: configured.join(",") }, messageCode: "healthy",
    });
  } else {
    checks.push({ ...notification, status: "warning", message: "Notification channels can be configured in system settings", messageCode: "warning" });
  }
  return checks;
}

export async function collectSystemHealthChecks(options: { projectRoot?: string; session?: TeamSession; platform?: NodeJS.Platform } = {}): Promise<SystemHealthReport> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const checks = await databaseChecks(options.session);

  checks.push(await checkDataDirectories(projectRoot, options.platform));

  const serviceResults = await Promise.all((await serviceChecks(options.platform)).map(async (service): Promise<SystemHealthCheck> => {
    const state = await safeExecFile(service.file, service.args);
    if (state === service.running) {
      return { id: service.id, label: service.label, status: "healthy" as const, message: `${service.unit} is running`, params: { unit: service.unit }, messageCode: "running" };
    }
    if (state) {
      return { id: service.id, label: service.label, status: "critical" as const, message: `${service.unit} current state is ${state}`, params: { unit: service.unit, state }, messageCode: "state" };
    }
    return { id: service.id, label: service.label, status: "warning" as const, message: `${service.unit} status temporarily unreadable`, params: { unit: service.unit }, messageCode: "unreadable" };
  }));
  checks.push(...serviceResults);

  const envState = (() => {
    try {
      return config.db.url !== "REPLACE_WITH_DATABASE_URL" ? "healthy" : "critical";
    } catch {
      return "critical";
    }
  })();
  checks.push({ id: "env-database-url", label: "Database environment variable", status: envState, message: envState === "healthy" ? "DATABASE_URL is configured" : "DATABASE_URL is not configured or is still a placeholder", messageCode: envState });

  checks.push(await installedVersion(projectRoot));
  return { generatedAt: new Date().toISOString(), summary: summarizeSystemHealth(checks), checks };
}

async function installedVersion(projectRoot: string): Promise<SystemHealthCheck> {
  // A stable archive, container or staged Windows build has its own commit. A parent checkout may be unrelated.
  const build = await runningBuildLabel(projectRoot);
  const check = { id: "installed-version", label: "Installed version", status: "healthy" } as const;
  if (build) return { ...check, message: build, messageCode: "build", params: { build } };

  // For information: an install that is older than the newest commit works as it should, and one without Git
  // (a container image) has no commit to compare. Full hashes on both sides, because `rev-parse --short`
  // lengthens its output as the repository grows.
  const [headLine, remoteLine] = await Promise.all([
    safeExecFile("git", gitArgs(projectRoot, "rev-parse", "HEAD")),
    readRemoteMainCached(projectRoot),
  ]);
  const head = headLine?.trim() ?? "";
  const remote = remoteLine?.split(/\s+/)[0]?.trim() ?? "";
  const latest = remote !== "" && (remote.startsWith(head) || head.startsWith(remote));
  const params = { head: head.slice(0, 7), ...(remote && !latest ? { remote: remote.slice(0, 7) } : {}) };
  return {
    ...check,
    ...(!head ? { message: "The install directory is not a Git repository, so its commit is unknown", messageCode: "no-git" }
      : !remote ? { message: `Commit ${params.head}; origin/main cannot be queried right now`, messageCode: "no-remote", params }
      : latest ? { message: `Commit ${params.head}, the newest on origin/main`, messageCode: "latest", params }
      : { message: `Commit ${params.head}; origin/main is at ${params.remote}`, messageCode: "differs", params }),
  };
}

/**
 * The installer leaves the program directory to root while the site runs under an account of its own, and Git
 * answers nothing about another account's repository unless told that it is safe. The site's own directory is.
 */
function gitArgs(projectRoot: string, ...args: string[]) {
  return ["-c", "safe.directory=*", "-C", projectRoot, ...args];
}

/**
 * `git ls-remote` reaches GitHub on every self-check request: with no
 * route to the internet every refresh of the page stalled for the whole
 * 5 s timeout. The remote head changes rarely, so one lookup serves 10 minutes.
 */
const REMOTE_MAIN_CACHE_MS = 10 * 60_000;
let remoteMainCache: { projectRoot: string; at: number; value: Promise<string | null> } | null = null;

/** Test hook: forget the cached origin/main lookup. */
export function resetSystemHealthCachesForTests() {
  remoteMainCache = null;
}

function readRemoteMainCached(projectRoot: string): Promise<string | null> {
  const now = Date.now();
  if (remoteMainCache && remoteMainCache.projectRoot === projectRoot && now - remoteMainCache.at < REMOTE_MAIN_CACHE_MS) {
    return remoteMainCache.value;
  }
  const value = safeExecFile("git", gitArgs(projectRoot, "ls-remote", "origin", "refs/heads/main")).then((line) => {
    // A failed lookup is not worth caching for ten minutes: the next request retries.
    if (!line) remoteMainCache = null;
    return line;
  });
  remoteMainCache = { projectRoot, at: now, value };
  return value;
}
