import type { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, serverProfileTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import { resolveOutboundAddresses } from "@/lib/security/outbound-dns";
import { isUnsafePublicHttpHost } from "@/lib/security/public-http-url";

export type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

export async function lockStorageServer(tx: Prisma.TransactionClient, serverId: string, teamId: string | null) {
  const matches = await tx.$queryRaw<{ id: string; operatingSystem: string }[]>`
    SELECT id, "operatingSystem" FROM servers WHERE id = ${serverId} AND "teamId" IS NOT DISTINCT FROM ${teamId} FOR SHARE`;
  if (!matches.length) throw new ValidationError(t("backend.storage.serverOwnerMismatch"));
  return matches[0]!;
}

export async function assertServerInTeamScope(
  serverId: string | null | undefined,
  session?: TeamSession | null,
) {
  if (!serverId || !session) return;
  const server = await prisma.server.findFirst({
    where: { id: serverId, ...serverTeamWhere(session, "connect") },
    select: { id: true },
  });
  if (!server) {
    const t = await serviceT();
    throw new NotFoundError(t("backend.storage.nodeNotFound"));
  }
}

function isCustomerSession(session?: TeamSession | null): session is TeamSession {
  return Boolean(session && !isGlobalTeamManager(session));
}

/**
 * A storage node bound to a server inherits that server's SSH credentials or
 * Agent channel. Customer accounts may bind, re-root or unbind such a node only
 * for servers whose profile they could edit themselves (customer-origin and
 * `manage` access) — the same rule as editing Server.storagePath/host/user.
 */
export async function assertServersManageableForStorage(
  serverIds: Array<string | null | undefined>,
  session: TeamSession | null | undefined,
  db: Pick<Prisma.TransactionClient, "server"> = prisma,
) {
  if (!isCustomerSession(session)) return;
  const ids = [...new Set(serverIds.filter((id): id is string => Boolean(id)))];
  for (const id of ids) {
    const server = await db.server.findFirst({
      where: { id, ...serverProfileTeamWhere(session) },
      select: { id: true },
    });
    if (!server) throw new ForbiddenError(t("backend.customer.platformOnly"));
  }
}

/** Customer-supplied SFTP endpoints must be public: no hub loopback or intranet probing. */
export async function assertCustomerSftpHostAllowed(host: string | null | undefined, session: TeamSession | null | undefined) {
  if (!host || !isCustomerSession(session)) return;
  const message = t("backend.r14.storageSftpHostNotPublic");
  if (isUnsafePublicHttpHost(host)) throw new ValidationError(message);
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolveOutboundAddresses(host, AbortSignal.timeout(15_000));
  } catch {
    throw new ValidationError(message);
  }
  if (addresses.length === 0 || addresses.some((entry) => isUnsafePublicHttpHost(entry.address))) {
    throw new ValidationError(message);
  }
}

export async function ensureDefaultNodeState(
  isDefault?: boolean,
  teamId?: string | null,
  excludeId?: string,
  db: Pick<Prisma.TransactionClient, "storageNode"> = prisma,
) {
  if (isDefault) {
    await db.storageNode.updateMany({
      where: {
        teamId: teamId ?? null,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      data: { isDefault: false },
    });
  }
}
