import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { getStorageWriteCapacity } from "@/lib/storage";

/**
 * What the "copy to" and "move to" picker shows beside each storage node of the customer: the room the person's
 * grants leave there (null when no quota limits it). Bytes are strings: a quota can pass 2^53.
 */
export async function listTransferDestinations(session: SessionPayload) {
  const nodes = await prisma.storageNode.findMany({
    where: teamWhere(session), select: { id: true }, orderBy: { name: "asc" }, take: 200,
  });
  return {
    nodes: await Promise.all(nodes.map(async ({ id }) => {
      const capacity = await getStorageWriteCapacity({ session, storageNodeId: id, relativePath: "" });
      return {
        id,
        remainingBytes: capacity.remainingBytes === null ? null : capacity.remainingBytes.toString(),
        maxFileBytes: capacity.maxFileBytes === null ? null : capacity.maxFileBytes.toString(),
      };
    })),
  };
}
