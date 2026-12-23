/**
 * What an enabled server is now, from its stored verdict (`server_metric_latest`), for the servers page and the
 * dashboard. Nothing here probes a host, and nothing here judges on its own: the verdict's age and outcome are read by
 * `classifyPublicNode` (the status board's rules, with the sampler's freshness window), and a host that answered but
 * could not be managed is `isUnmanageable`, the judgement of the node status page, the offline alert and the assistant.
 * A verdict records that failure as `collect_failed` (the SSH login or the collection failed, or an Agent report was
 * unusable) and a host that did not answer as `unreachable`.
 */
import { Prisma } from "@prisma/client";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { classifyPublicNode } from "@/lib/public-status/status";
import type { FleetCounts, FleetState } from "./fleet-state-types";

export type FleetVerdictRow = {
  managementMode: string;
  agentLastSeenAt: Date | null;
  checkedAt: Date | null;
  online: boolean | null;
  offlineReason: string | null;
  intervalSeconds: number | null;
};

export function fleetStateOf(row: FleetVerdictRow, now: Date): FleetState {
  const verdict = classifyPublicNode({
    maintenance: false,
    managementMode: row.managementMode === "AGENT" ? "AGENT" : "DIRECT",
    agentLastSeenAt: row.agentLastSeenAt,
    latest: row.checkedAt && row.online !== null
      ? { checkedAt: row.checkedAt, online: row.online, offlineReason: row.offlineReason, metricsAt: null, intervalSeconds: row.intervalSeconds }
      : null,
    now,
  });
  if (verdict.status === "online") return "online";
  if (verdict.status !== "offline") return "unchecked";
  return isUnmanageable({ errorKind: verdict.offlineReason === "collect_failed" ? "collection" : "network" }) ? "unmanageable" : "offline";
}

/** Columns `fleetStateOf` reads, plus when the server last answered; join `server_metric_latest m` on `s.id`. */
export const FLEET_VERDICT_COLUMNS = Prisma.sql`s."managementMode"::text AS "managementMode", s."agentLastSeenAt",
  m."checkedAt", m.online, m."offlineReason", m."intervalSeconds",
  GREATEST(m."metricsAt", CASE WHEN m.online THEN m."checkedAt" END, s."agentLastSeenAt") AS "lastAnsweredAt"`;

export function countFleetStates(states: Iterable<FleetState>): FleetCounts {
  const counts: FleetCounts = { online: 0, offline: 0, unmanageable: 0, unchecked: 0 };
  for (const state of states) counts[state] += 1;
  return counts;
}

/** A server added, changed or enabled this recently has a result coming: its silence says nothing yet. */
const RESULT_DUE_MS = 15 * 60_000;

/** The enabled servers in the reader's scope that are not known to be online, newest first: the dashboard's rows. */
export async function serversNotOnlineOf(session: TeamSession, now = new Date()) {
  const rows = await prisma.$queryRaw<Array<FleetVerdictRow & { id: string; name: string; updatedAt: Date; lastAnsweredAt: Date | null }>>(Prisma.sql`
    SELECT s.id, s.name, s."updatedAt", ${FLEET_VERDICT_COLUMNS}
    FROM servers s LEFT JOIN server_metric_latest m ON m."serverId" = s.id
    WHERE s.enabled AND ${rawServerScope(session, "canRead")} ORDER BY s."createdAt" DESC, s.id DESC`);
  return rows.flatMap((row) => {
    const state = fleetStateOf(row, now);
    if (state === "online") return [];
    return [{
      id: row.id, name: row.name, state, lastAnsweredAt: row.lastAnsweredAt,
      waiting: state === "unchecked" && now.getTime() - row.updatedAt.getTime() < RESULT_DUE_MS,
    }];
  });
}
