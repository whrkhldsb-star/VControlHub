import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import type { NormalizedServerInput } from "./config";

type ExistingServerForDuplicateCheck = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  enabled: boolean;
};

/** Held while a server at this address is created, edited or deleted. A host name is one address in any case of its letters. */
export const lockServerHost = (host: string) => acquireAdvisoryLock("server-host", host.toLowerCase());

export function formatServerEndpoint(
  server: Pick<ExistingServerForDuplicateCheck, "host" | "port" | "username">,
) {
  return `${server.username}@${server.host}:${server.port}`;
}

export function buildDuplicateServerError(existing: ExistingServerForDuplicateCheck) {
  // Same address and port (and kind of node): another port of a shared address is another machine.
  return t("backend.server.duplicateEndpoint", { name: existing.name, endpoint: formatServerEndpoint(existing) });
}

/**
 * What makes two profiles the same machine: the address, the port the platform connects to (SSH for Linux, RDP
 * for Windows) and the kind of node. The address alone refused hosts behind one NAT gateway, each forwarded on
 * its own port, and a Windows desktop beside a Linux server sharing a public IP.
 */
export type DuplicateServerEndpoint = Pick<NormalizedServerInput, "host" | "port"> & { operatingSystem?: "LINUX" | "WINDOWS" | string };

export function duplicateServerEndpointWhere(endpoint: DuplicateServerEndpoint) {
  return { host: { equals: endpoint.host, mode: "insensitive" as const }, port: Number(endpoint.port), operatingSystem: endpoint.operatingSystem === "WINDOWS" ? "WINDOWS" : "LINUX" };
}

export async function assertNoDuplicateServerHost(
  normalized: DuplicateServerEndpoint,
  options: { excludeId?: string; session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null } = {},
) {
  // The duplicate report names the colliding node and its `user@host:port`, so
  // the lookup has to stay inside the caller's tenant. Unscoped, adding a VPS
  // whose IP another team already manages answered with that team's node name
  // and SSH user — an unauthenticated-by-design probe: `server:write` is an
  // ordinary operator permission, and the host is the only input needed.
  //
  // `serverTeamWhere` (not the loose `teamWhere`) is the right filter here for
  // the same reason it is everywhere else on this model: a `teamId: null` row is
  // quarantined legacy data, not a node shared with every tenant. A caller with
  // no team therefore collides with nothing, which is the safe direction — the
  // uniqueness of `host` is a UX guard against managing one box twice, never a
  // platform-wide invariant (the column has no @@unique).
  const teamScope = options.session ? serverTeamWhere(options.session) : {};
  const duplicate = await prisma.server.findFirst({
    where: {
      ...duplicateServerEndpointWhere(normalized),
      ...teamScope,
      ...(options.excludeId ? { id: { not: options.excludeId } } : {}),
    },
    select: {
      id: true,
      name: true,
      host: true,
      port: true,
      username: true,
      enabled: true,
    },
  });
  if (duplicate) {
    throw new ConflictError(buildDuplicateServerError(duplicate));
  }
}
