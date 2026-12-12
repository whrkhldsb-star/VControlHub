import { isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLinuxServerProfile } from "./profiles/create-linux";
import { updateLinuxServerProfile } from "./profiles/update-linux";
import { enrichServer, type ProfileSession } from "./service-internals";
import { serverCommandCounts, SERVER_PROFILE_INCLUDE } from "./service-profile-includes";
import type { CreateProfileInput, UpdateServerInput } from "./service-profile-input";
import { createProfileForPlatform, updateProfileForPlatform } from "./service-profile-writes";

export { toggleServerEnabled } from "./profiles/enablement";
export { resolveAuthorizedPolicyTags, type UpdateServerInput } from "./service-profile-input";

export async function createServerProfile(
  input: CreateProfileInput,
  session?: ProfileSession | null,
) {
  return createProfileForPlatform(input, session, createLinuxServerProfile);
}

export async function updateServerProfile(
  serverId: string,
  input: UpdateServerInput,
  session?: TeamSession | null,
) {
  return updateProfileForPlatform(serverId, input, session, updateLinuxServerProfile);
}

function serverProfileListWhere(session?: TeamSession) {
  return session === undefined ? undefined : serverTeamWhere(session);
}

/**
 * Every visible profile, for the pickers that list them all (Docker,
 * tickets, schedules, templates…). It used to stop at the newest 500, with
 * nothing saying so: a page that then kept only enabled ones could show none
 * while an older enabled node existed. Read in pages; `enabledOnly` filters
 * in the database rather than after a cut.
 */
export async function listServerProfiles(
  session?: TeamSession,
  options: { enabledOnly?: boolean } = {},
) {
  const where = { ...serverProfileListWhere(session), ...(options.enabledOnly ? { enabled: true } : {}) };
  const PAGE = 500;
  const servers: ReturnType<typeof enrichServer>[] = [];
  let cursor: { id: string } | undefined;
  do {
    const page = await prisma.server.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: SERVER_PROFILE_INCLUDE,
      take: PAGE,
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    const counts = await serverCommandCounts(page, session);
    const includePolicyTags = !session || isGlobalTeamManager(session);
    servers.push(...page.map(server => enrichServer(server, counts.get(server.id), { includePolicyTags })));
    cursor = page.length === PAGE ? { id: page[page.length - 1]!.id } : undefined;
  } while (cursor);

  return servers;
}

/** Count visible profiles without hydrating credential-bearing relations. */
export async function countServerProfiles(session?: TeamSession) {
  return prisma.server.count({ where: serverProfileListWhere(session) });
}
