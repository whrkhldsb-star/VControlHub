import type { Prisma } from "@prisma/client";
import { isGlobalTeamManager, activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { prisma } from "@/lib/db";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";
import { getRemoteApps } from "@/lib/quick-service/app-source-sync";

export type SearchHit = {
  id: string;
  label: string;
  description?: string | null;
} & (
  | { category: "server" | "playbook" }
  | { category: "quick-service"; tab: "installed" | "store" | "community"; serverId?: string | null }
);

function includesQuery(values: Array<string | null | undefined>, query: string) {
  const normalized = query.toLowerCase();
  return values.some((value) => value?.toLowerCase().includes(normalized));
}

type SearchAccess = { servers: boolean; playbooks: boolean; quickServices: boolean };

export async function searchGlobal(session: TeamSession, { q, limit: take }: { q: string; limit: number }, access: SearchAccess) {
  const results: SearchHit[] = [];
  const contains = { contains: escapeLikeLiteral(q), mode: "insensitive" } as const;

  if (access.servers) {
    const servers = await prisma.server.findMany({
      where: {
        ...serverTeamWhere(session),
        OR: [
          { name: contains },
          { host: contains },
          { description: contains },
          { tags: { has: q } },
        ],
      },
      select: { id: true, name: true, host: true, description: true },
      orderBy: { updatedAt: "desc" },
      take,
    });
    results.push(...servers.map((server) => ({
      id: server.id,
      label: server.name,
      description: server.description ?? server.host,
      category: "server" as const,
    })));
  }

  if (access.playbooks) {
    const playbooks = await prisma.playbook.findMany({
      where: {
        AND: [
          // Strict, matching the playbook service: search must not hand a
          // `teamId: null` playbook id to a tenant that cannot run it.
          activeCustomerTeamWhere(session),
          {
            OR: [
              { name: contains },
              { description: contains },
            ],
          },
        ],
      },
      select: { id: true, name: true, description: true },
      orderBy: { updatedAt: "desc" },
      take,
    });
    results.push(...playbooks.map((playbook) => ({
      id: playbook.id,
      label: playbook.name,
      description: playbook.description,
      category: "playbook" as const,
    })));
  }

  if (access.quickServices) {
    const fields: Prisma.QuickServiceWhereInput[] = ["name", "slug", "description", "status", "instanceKey"]
      .map(field => ({ [field]: contains }));
    const separator = q.indexOf("@");
    if (separator >= 0) {
      // A remote instance was also searchable by its status@instanceKey display value.
      fields.push({
        status: { endsWith: escapeLikeLiteral(q.slice(0, separator)), mode: "insensitive" },
        instanceKey: { not: "hub-host", startsWith: escapeLikeLiteral(q.slice(separator + 1)), mode: "insensitive" },
      });
    }
    const installed = await prisma.quickService.findMany({
      where: {
        // QuickService has no teamId of its own. Remote installs
        // (serverId set) inherit their server's tenant, so scope them by
        // the strict server root to stop a team operator enumerating
        // another team's VPS inventory. Hub-host installs (serverId null)
        // run on the platform's own Docker daemon, which only platform
        // managers may address (assertHubHostDockerAccess) — the same rule
        // applies to listing them here.
        AND: [{ OR: fields }],
        OR: [
          ...(isGlobalTeamManager(session) ? [{ serverId: null }] : []),
          { server: serverTeamWhere(session) },
        ],
      },
      orderBy: [{ category: "asc" }, { name: "asc" }],
      distinct: ["slug"],
      take,
      select: { slug: true, name: true, description: true, serverId: true },
    });
    const remoteApps = await getRemoteApps(undefined, { searchQuery: q, limit: take });
    // An installed app is listed on the installed tab of its target only (the store lists what is not
    // installed there), so an installation comes first and links there.
    const matches = [
      ...installed.map(item => ({ ...item, tab: "installed" as const })),
      ...SERVICE_CATALOG.filter(item => includesQuery([item.name, item.slug, item.description, "catalog"], q))
        .map(item => ({ ...item, tab: "store" as const })),
      ...remoteApps.filter(item => includesQuery([item.name, item.slug, item.description, item.sourceName], q))
        .map(item => ({ ...item, tab: "community" as const })),
    ];
    const seen = new Set<string>();
    const quickServices = matches.filter(item => {
      if (seen.has(item.slug)) return false;
      seen.add(item.slug);
      return true;
    }).slice(0, take);

    results.push(...quickServices.map((item) => ({
      id: item.slug,
      label: item.name,
      description: item.description,
      tab: item.tab,
      serverId: item.tab === "installed" ? item.serverId : undefined,
      category: "quick-service" as const,
    })));
  }

  return results.slice(0, take * 3);
}
