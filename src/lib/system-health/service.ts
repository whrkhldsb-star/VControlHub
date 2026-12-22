import { access, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { prisma } from "@/lib/db";
import { config } from "@/lib/config/env";
import { isTruthySetting } from "@/lib/settings/channel-values";
import { serverTeamWhere, teamWhere, isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { runHealthCheckCommand } from "./command-runner";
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

const RUNTIME_DIRS = ["storage", "uploads", "downloads", "backups", "logs", "tmp"];
/**
 * The installer names the units after APP_SLUG (deploy/install.sh
 * SERVICE_PREFIX), as the restore steps and scripts/restore.mjs already
 * assume. Fixed "vcontrolhub-" names made every install under another slug
 * report its three services as stopped (critical) while they were running.
 */
async function serviceChecks(platform: NodeJS.Platform = process.platform) {
  const cgroup = platform === "linux" ? await readFile("/proc/self/cgroup", "utf8").catch(() => "") : "";
  const apache = platform === "linux" && await access("/etc/apache2/sites-enabled/next-proxy.conf").then(() => true, () => false);
  return deploymentServiceChecks({ platform, appSlug: config.app.appSlug || "vcontrolhub",
    servicePrefix: process.env.SERVICE_PREFIX, cgroup, proxy: apache ? "apache2" : process.env.SKIP_CADDY === "1" ? undefined : "caddy" });
}
const SECRET_PATTERNS = [/postgres:\/\/[^\s]+:[^\s]+@/gi, /(password|token|secret|private_key)=([^\s]+)/gi];

function sanitizeDetail(value: string) {
  return SECRET_PATTERNS.reduce((text, pattern) => text.replace(pattern, (_match, key) => key ? `${key}=[REDACTED]` : "[REDACTED]"), value);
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

async function checkPathExists(projectRoot: string, dir: string): Promise<SystemHealthCheck> {
  const absolute = join(projectRoot, dir);
  try {
    await access(absolute);
    return { id: `dir-${dir}`, label: `Runtime directory ${dir}`, status: "healthy", message: "Directory exists", detail: relative(projectRoot, absolute), params: { name: dir }, messageCode: "healthy" };
  } catch {
    return { id: `dir-${dir}`, label: `Runtime directory ${dir}`, status: "warning", message: "Directory does not exist; deployment script will create it automatically", detail: dir, params: { name: dir }, messageCode: "warning" };
  }
}

export async function collectSystemHealthChecks(options: { projectRoot?: string; session?: TeamSession; platform?: NodeJS.Platform } = {}): Promise<SystemHealthReport> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const checks: SystemHealthCheck[] = [];

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.push({ id: "database", label: "Database connection", status: "healthy", message: "Database is queryable", messageCode: "healthy" });
  } catch (error) {
    checks.push({ id: "database", label: "Database connection", status: "critical", message: "Database is unavailable", detail: sanitizeDetail(error instanceof Error ? error.message : String(error)), messageCode: "critical" });
  }

  // Scope inventory counts to the caller's tenant. Without a team filter these
  // counts leak the platform-wide VPS/storage totals to every operator/viewer
  // (health:read is granted to all non-admin roles), letting one tenant infer
  // the size of every other tenant's fleet. Global managers (serverTeamWhere /
  // teamWhere → {}) still see the true totals for this control-plane page.
  const serverScope = options.session ? serverTeamWhere(options.session) : {};
  const storageScope = options.session ? teamWhere(options.session) : {};
  const [serverCount, storageNodeCount] = await Promise.all([
    prisma.server.count({ where: serverScope }).catch(() => -1),
    prisma.storageNode.count({ where: storageScope }).catch(() => -1),
  ]);
  checks.push({
    id: "server-inventory",
    label: "VPS node inventory",
    status: serverCount >= 0 ? "healthy" : "warning",
    message: serverCount >= 0 ? `${serverCount} VPS nodes under management` : "Unable to read VPS nodes",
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

  const dirChecks = await Promise.all(RUNTIME_DIRS.map((dir) => checkPathExists(projectRoot, dir)));
  const dirOk = dirChecks.filter((c) => c.status === "healthy").length;
  checks.push({ id: "runtime-directories", label: "Runtime directory baseline", status: dirOk < dirChecks.length ? "warning" : "healthy", message: `${dirOk}/${dirChecks.length} runtime directories available`, params: { ok: dirOk, total: dirChecks.length }, messageCode: dirOk < dirChecks.length ? "warning" : "healthy" });
  checks.push(...dirChecks);

  // Platform-operator disclosure gate. systemd unit states, the DATABASE_URL
  // env state, notification-channel config counts, and the deployed git commit
  // (local + origin/main) are control-plane internals: they fingerprint the
  // host topology and the exact running version, which aids targeting known
  // CVEs. health:read is granted to every non-admin role, so a tenant
  // viewer/operator would otherwise see them for a platform they do not
  // operate. Restrict these to global managers, mirroring how the inventory
  // counts above are team-scoped. A session-less (internal/worker) call is
  // trusted and gets the full report.
  const canSeePlatformInternals = options.session ? isGlobalTeamManager(options.session) : true;
  if (canSeePlatformInternals) {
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

  const settings = await prisma.setting
    .findMany({
      // The channel keys the settings page and email/Telegram delivery use.
      where: { OR: [{ key: { startsWith: "smtp." } }, { key: { startsWith: "telegram." } }] },
      take: 100,
    })
    .catch(() => []);
  const values = new Map(settings.map(row => [row.key, String(row.value ?? "").trim()]));
  const configured = [
    isTruthySetting(values.get("smtp.enabled")) && values.get("smtp.host") && values.get("smtp.from") && "email",
    isTruthySetting(values.get("telegram.enabled")) && values.get("telegram.botToken") && values.get("telegram.chatId") && "telegram",
  ].filter(Boolean);
  checks.push({
    id: "notification-settings",
    label: "Notification channel configuration",
    status: configured.length > 0 ? "healthy" : "warning",
    message:
      configured.length > 0
        ? `${configured.length} notification channel configurations saved`
        : "Notification channels can be configured in system settings",
    params: configured.length > 0 ? { count: configured.length, channels: configured.join(",") } : undefined,
    messageCode: configured.length > 0 ? "healthy" : "warning",
  });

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
  checks.push({
    id: "installed-version",
    label: "Installed version",
    status: "healthy",
    ...(!head ? { message: "The install directory is not a Git repository, so its commit is unknown", messageCode: "no-git" }
      : !remote ? { message: `Commit ${params.head}; origin/main cannot be queried right now`, messageCode: "no-remote", params }
      : latest ? { message: `Commit ${params.head}, the newest on origin/main`, messageCode: "latest", params }
      : { message: `Commit ${params.head}; origin/main is at ${params.remote}`, messageCode: "differs", params }),
  });
  }

  return { generatedAt: new Date().toISOString(), summary: summarizeSystemHealth(checks), checks };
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
