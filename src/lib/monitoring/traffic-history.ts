import { isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";

const HISTORY_ROW_LIMIT = 5000;

export async function getTrafficHistory(
  session: TeamSession, { iface, source, hours }: { iface?: string; source?: "local" | "server"; hours: number },
) {
  const since = new Date(Date.now() - hours * 3600_000);
  // Multi-tenant: remote samples are tagged with serverId; only return
  // samples for servers visible to the caller (+ local hub samples). Strict
  // `serverTeamWhere`, matching /api/traffic/summary: a null-team server is
  // quarantined legacy data, so neither its id nor its traffic curve is
  // handed to every tenant.
  const teamFilter = serverTeamWhere(session);
  // The hub host's own interfaces belong to the platform, like /api/monitoring/stats: a customer sees its servers.
  const hubVisible = isGlobalTeamManager(session);
  const rows = await prisma.trafficSnapshot.findMany({
    where: {
      sampledAt: { gte: since },
      ...(source ? { source } : {}),
      ...(iface ? { iface } : {}),
      OR: [
        ...(hubVisible ? [{ serverId: null }] : []),
        { server: { is: teamFilter } },
      ],
    },
    // Newest rows in the window, re-sorted ascending for the chart below.
    // `asc` + `take` returned the OLDEST rows instead: local samples land
    // every 5 minutes and the health collector adds one row per server per
    // tick, so a 7-day request on a modest fleet passes the cap after ~1.5
    // days — the chart silently ended days in the past while its own hint
    // claimed "the last 7 days", and the client only ever renders the tail.
    // Same truncation `service-collect.ts` had to fix for monthly traffic.
    orderBy: { sampledAt: "desc" },
    take: HISTORY_ROW_LIMIT,
    select: {
      source: true,
      serverId: true,
      iface: true,
      rxBytes: true,
      txBytes: true,
      rxRateBps: true,
      txRateBps: true,
      sampledAt: true,
    },
  });

  return rows.reverse().map((row) => ({
    source: row.source,
    serverId: row.serverId,
    iface: row.iface,
    rx: Number(row.rxRateBps),
    tx: Number(row.txRateBps),
    rxBytes: row.rxBytes.toString(),
    txBytes: row.txBytes.toString(),
    t: row.sampledAt.toISOString(),
  }));
}
