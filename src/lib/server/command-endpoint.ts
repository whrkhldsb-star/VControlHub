import { prisma } from "@/lib/db";
import { SSH_CONNECTION_SERVER_SELECT, type SshEndpointIdentity } from "@/lib/ssh/server-connection-select";
import { serializeDialect, type OsDialect } from "@/lib/ssh/os-dialect";
import { probeEndpointWhere } from "./service-profile-includes";

type AuthorizedEndpoint = { id: string; teamId: string | null } & SshEndpointIdentity;

/** Recheck the exact authorized endpoint before loading its credentials. */
export function loadCommandEndpoint(endpoint: AuthorizedEndpoint) {
  return prisma.server.findUnique({
    where: { ...endpoint, enabled: true },
    select: { ...SSH_CONNECTION_SERVER_SELECT, osDialect: true },
  });
}

export async function saveDetectedDialect(
  endpoint: AuthorizedEndpoint,
  server: NonNullable<Awaited<ReturnType<typeof loadCommandEndpoint>>>,
  dialect: OsDialect,
) {
  const saved = await prisma.server.updateMany({
    where: { ...endpoint, ...probeEndpointWhere(server, true) },
    data: { osDialect: serializeDialect(dialect), osInfo: dialect.distroName },
  });
  return saved.count > 0;
}
