import { planJobCleanup } from "./retention";
import { prisma } from "@/lib/db";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import type { AiOpsFindingSeverity, AiOpsRecommendedAction } from "./types";
import { logger } from "./scan-queue";

export interface SystemHealthSignal {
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
  if (BigInt(staleJobs.count) > 100) {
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
