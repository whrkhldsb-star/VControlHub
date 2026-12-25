import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { findStorageDriverCapabilities } from "./drivers/capabilities";
import { t } from "@/lib/i18n/service-translations";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";

const SFTP_NODE_SELECT = {
  id: true,
  name: true,
  driver: true,
  basePath: true,
  host: true,
  port: true,
  username: true,
  teamId: true,
  hostKeySha256: true,
  serverId: true,
  server: { select: SSH_CONNECTION_SERVER_SELECT },
} as const;

type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/**
 * Resolve an SFTP storage node (and decrypted SSH credentials) for remote ops.
 *
 * When `session` is provided, the node is loaded with `activeCustomerTeamWhere` so a
 * team-scoped caller cannot open another team's StorageNode by id (IDOR).
 * Callers that already enforce a stronger boundary may omit session only when
 * the node id is known to be pre-scoped.
 */
export async function getSftpNodeConnection(
  nodeId: string,
  session?: TeamSession | null,
) {
  const node = await prisma.storageNode.findFirst({
    where: {
      id: nodeId,
      ...(session ? activeCustomerTeamWhere(session) : {}),
    },
    select: SFTP_NODE_SELECT,
  });
  if (!node) throw new NotFoundError(t("backend.storage.nodeNotFoundShort"));
  if (findStorageDriverCapabilities(node.driver)?.serverBinding !== "ssh") throw new ValidationError(t("backend.storage.notSftpNode"));
  try {
    return { node, credentials: resolveStorageSshCredentials(node) };
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : "Missing remote host address or connection credentials, cannot connect");
  }
}
