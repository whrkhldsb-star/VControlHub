import { serverProfileTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { AGENT_FRESH_MS } from "@/lib/ssh/agent-transport";
import { isNativeAgentOutdated } from "../agent-version";
import { nativeWindowsAgentRelease } from "./native-release";

export type OutdatedAgent = { id: string; name: string; online: boolean };
export type OutdatedAgents = { latest: string; servers: OutdatedAgent[] };

/**
 * The servers whose native Agent is older than the build this hub pins, among all the session may change: nothing
 * replaces such an Agent by itself, and a server's details are the only other place that says so.
 */
export async function listOutdatedNativeAgents(session: TeamSession): Promise<OutdatedAgents | null> {
  const latest = nativeWindowsAgentRelease()?.version;
  if (!latest) return null;
  const servers = await prisma.server.findMany({
    where: {
      operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, agentVersion: { startsWith: "vch-agent/" },
      AND: serverProfileTeamWhere(session),
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, agentVersion: true, agentLastSeenAt: true },
  });
  const fresh = Date.now() - AGENT_FRESH_MS;
  return {
    latest,
    servers: servers
      .filter((server) => isNativeAgentOutdated(server.agentVersion, latest))
      .map((server) => ({ id: server.id, name: server.name, online: (server.agentLastSeenAt?.getTime() ?? 0) > fresh })),
  };
}
