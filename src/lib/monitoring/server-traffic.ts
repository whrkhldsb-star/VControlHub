/**
 * Each server's traffic as its last background sample left it (`server_metric_latest`, written by the sampler and by
 * the Agents' reports): the rate over the last sampling interval, the counters since the host started, and this
 * month's total with the allowance it counts against. Reading it touches no server, so a host that does not answer
 * holds nothing up, and a server the hub reaches only through its Agent (Windows included) has its figures too.
 */
import type { TeamSession } from "@/lib/auth/team-scope";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { startOfMonthInAppTimeZone } from "@/lib/datetime/time-zone";
import { prisma } from "@/lib/db";
import { counterDto, type CounterDto } from "./counters";
import { freshnessWindowMs } from "./sample-interval";

const SERVER_LIMIT = 200;
/** Counting that began later than this after the month did is said, not passed off as the whole month. */
const MONTH_GRACE_MS = 60 * 60 * 1000;

export type ServerTraffic = {
  serverId: string;
  serverName: string;
  host: string;
  /** `stale`: sampled once, but not lately (the sampler or the Agent stopped). `unknown`: never sampled. */
  state: "online" | "offline" | "stale" | "unknown";
  sampledAt: string | null;
  iface: string | null;
  /** Bytes per second over the last sampling interval; null when the newest sample says nothing about now. */
  rxRate: number | null;
  txRate: number | null;
  /** Since the host started. */
  rxBytes: CounterDto | null;
  txBytes: CounterDto | null;
  /** This calendar month. */
  monthRxBytes: CounterDto | null;
  monthTxBytes: CounterDto | null;
  monthSince: string | null;
  quotaBytes: CounterDto | null;
  quotaMode: string | null;
};

const LATEST_TRAFFIC_SELECT = {
  online: true, checkedAt: true, metricsAt: true, intervalSeconds: true, netIface: true, netRxBytes: true, netTxBytes: true,
  rxRateBps: true, txRateBps: true, periodStart: true, periodSince: true, periodRxBytes: true, periodTxBytes: true,
} as const;

const counter = (value: bigint | null | undefined) => (value == null ? null : counterDto(value));

export async function listServerTraffic(session: TeamSession, now = new Date()): Promise<{ servers: ServerTraffic[]; truncated: boolean }> {
  const rows = await prisma.server.findMany({
    where: { enabled: true, ...serverTeamWhere(session) },
    select: { id: true, name: true, host: true, trafficQuotaBytes: true, trafficQuotaMode: true, metricLatest: { select: LATEST_TRAFFIC_SELECT } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: SERVER_LIMIT + 1,
  });
  const monthStart = startOfMonthInAppTimeZone(now).getTime();
  const servers = rows.slice(0, SERVER_LIMIT).map((server): ServerTraffic => {
    const latest = server.metricLatest;
    const isCurrent = (at: Date | null | undefined) => at != null && now.getTime() - at.getTime() <= freshnessWindowMs(latest?.intervalSeconds);
    const online = isCurrent(latest?.metricsAt) && latest?.online === true;
    const counted = latest?.netIface != null;
    const thisMonth = counted && latest.periodStart?.getTime() === monthStart;
    return {
      serverId: server.id,
      serverName: server.name,
      host: server.host,
      state: online ? "online" : latest && !latest.online && isCurrent(latest.checkedAt) ? "offline" : latest ? "stale" : "unknown",
      sampledAt: latest?.metricsAt?.toISOString() ?? null,
      iface: latest?.netIface ?? null,
      rxRate: online ? latest.rxRateBps : null,
      txRate: online ? latest.txRateBps : null,
      rxBytes: counted ? counter(latest.netRxBytes) : null,
      txBytes: counted ? counter(latest.netTxBytes) : null,
      monthRxBytes: thisMonth ? counter(latest.periodRxBytes) : null,
      monthTxBytes: thisMonth ? counter(latest.periodTxBytes) : null,
      monthSince: thisMonth && latest.periodSince && latest.periodSince.getTime() - monthStart > MONTH_GRACE_MS ? latest.periodSince.toISOString() : null,
      quotaBytes: counter(server.trafficQuotaBytes),
      quotaMode: server.trafficQuotaMode,
    };
  });
  return { servers, truncated: rows.length > SERVER_LIMIT };
}
