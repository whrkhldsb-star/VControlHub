import { planJobCleanup } from "./retention";
import { prisma } from "@/lib/db";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import type { AiOpsFinding, AiOpsRecommendedAction } from "./types";
import { logger } from "./scan-queue";

export interface SystemHealthSignal extends AiOpsFinding {
  cleanup?: AiOpsRecommendedAction["cleanup"];
  source: string;
}

type ServerSnapshot = {
  serverId: string;
  name: string;
  sampledAt: Date;
  isOnline: boolean;
  cpuUsage: number | null;
  memUsage: number | null;
  diskUsage: number | null;
};

function samples(rows: ServerSnapshot[], metric?: "cpuUsage" | "memUsage" | "diskUsage") {
  return rows.map((row) => ({
    serverId: row.serverId, name: row.name, sampledAt: row.sampledAt.toISOString(),
    ...(metric && row[metric] !== null && { value: row[metric] }),
  }));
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
    recentMetrics,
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
    // Use a single sample for availability and pressure so one scan cannot contradict itself.
    latestSnapshotPerServer(new Date(Date.now() - 30 * 60 * 1000)).catch((error: unknown) => {
      unreadChecks.push("server.status", "server.resources");
      logger.warn("AI ops could not read server samples", { error: String(error) });
      return [];
    }),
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
      count: alertCount,
      severity: "warning",
      title: "Too many alert rules",
      body: `Currently ${alertCount} alert rules are enabled; consider reviewing whether any are redundant.`,
      source: "alert.rules",
    });
  }
  if (recentFailures > 5) {
    signals.push({
      id: "command.failure-burst",
      count: recentFailures,
      severity: "critical",
      title: "Command execution failure burst",
      body: `${recentFailures} non-zero exits in the last 24 hours; there may be script/credential issues.`,
      source: "command.execution",
    });
  }
  if (playbookFailures > 0) {
    signals.push({
      id: "playbook.failure",
      count: playbookFailures,
      severity: "warning",
      title: "Playbook failures",
      body: `${playbookFailures} Playbook failures in the last 24 hours; recommend investigating.`,
      source: "playbook.run",
    });
  }
  const offline = recentMetrics.filter((row) => !row.isOnline);
  if (offline.length > 0) {
    signals.push({
      id: "server.offline",
      count: offline.length,
      samples: samples(offline),
      severity: "critical",
      title: "Servers offline",
      body: `${offline.length} enabled server(s) are offline; please check network or SSH connectivity.`,
      source: "server.status",
    });
  }
  if (backupFailures > 0) {
    signals.push({
      id: "backup.failure",
      count: backupFailures,
      severity: "warning",
      title: "Backup failures",
      body: `${backupFailures} backup failures in the last 24 hours; recommend checking storage space or credentials.`,
      source: "backup.records",
    });
  }
  if (BigInt(staleJobs.count) > 100) {
    signals.push({
      id: "job.stale-accumulation",
      count: staleJobs.count,
      cleanup: { cutoff: staleJobs.cutoff, ids: staleJobs.ids },
      severity: "info",
      title: "Stale job accumulation",
      body: `${staleJobs.count} completed jobs older than 7 days exceed their job type's retention; check the retention workers.`,
      source: "job.queue",
    });
  }

  const online = recentMetrics.filter((row) => row.isOnline);
  const cpu = online.filter((row) => row.cpuUsage !== null && row.cpuUsage > 85);
  const memory = online.filter((row) => row.memUsage !== null && row.memUsage > 90);
  const disk = online.filter((row) => row.diskUsage !== null && row.diskUsage > 85);
  if (cpu.length > 0) {
    signals.push({
      id: "resource.high-cpu",
      count: cpu.length,
      samples: samples(cpu, "cpuUsage"),
      severity: "warning",
      title: "CPU usage too high",
      body: `${cpu.length} server(s) have CPU usage above 85%; recommend checking processes or scaling up.`,
      source: "metric.cpu",
    });
  }
  if (memory.length > 0) {
    signals.push({
      id: "resource.high-mem",
      count: memory.length,
      samples: samples(memory, "memUsage"),
      severity: "warning",
      title: "Memory usage too high",
      body: `${memory.length} server(s) have memory usage above 90%; this may affect service stability.`,
      source: "metric.memory",
    });
  }
  if (disk.length > 0) {
    signals.push({
      id: "resource.high-disk",
      count: disk.length,
      samples: samples(disk, "diskUsage"),
      severity: "critical",
      title: "Insufficient disk space",
      body: `${disk.length} server(s) have disk usage above 85%; at risk of filling up.`,
      source: "metric.disk",
    });
  }

  if (unreadChecks.length > 0) {
    signals.push({
      id: "scan.incomplete",
      count: unreadChecks.length,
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
  return prisma.$queryRaw<ServerSnapshot[]>`
    SELECT DISTINCT ON (m."serverId") m."serverId", s.name, m."createdAt" AS "sampledAt", m."cpuUsage", m."memUsage", m."diskUsage", m."isOnline"
    FROM metric_snapshots m
    JOIN servers s ON s.id = m."serverId"
    LEFT JOIN teams t ON t.id = s."teamId"
    WHERE m."createdAt" >= ${since} AND s.enabled AND t."deletedAt" IS NULL
    ORDER BY m."serverId", m."createdAt" DESC, m.id DESC
  `;
}
