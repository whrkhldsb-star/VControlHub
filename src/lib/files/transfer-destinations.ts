import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { expandStorageBasePath, freeBytesOn, getStorageWriteCapacity, UPLOAD_DISK_RESERVE_BYTES } from "@/lib/storage";
import { storageDriverCapabilities } from "@/lib/storage/client";

/**
 * What the "copy to" and "move to" picker shows beside each storage node of the customer: the room the person's
 * grants leave there (null when no quota limits it) and, on the platform's own disks, what a file may still take of
 * the disk (null where only the other machine knows). Bytes are strings: a quota can pass 2^53.
 */
export async function listTransferDestinations(session: SessionPayload) {
  const nodes = await prisma.storageNode.findMany({
    where: activeCustomerTeamWhere(session), select: { id: true, driver: true, basePath: true }, orderBy: { name: "asc" }, take: 200,
  });
  return {
    nodes: await Promise.all(nodes.map(async ({ id, driver, basePath }) => {
      const onThisMachine = Object.hasOwn(storageDriverCapabilities, driver) && storageDriverCapabilities[driver as keyof typeof storageDriverCapabilities].transport === "filesystem";
      const [capacity, free] = await Promise.all([
        getStorageWriteCapacity({ session, storageNodeId: id, relativePath: "" }),
        onThisMachine ? freeBytesOn(expandStorageBasePath(basePath)) : null,
      ]);
      return {
        id,
        remainingBytes: capacity.remainingBytes === null ? null : capacity.remainingBytes.toString(),
        freeBytes: free === null ? null : String(Math.max(0, free - UPLOAD_DISK_RESERVE_BYTES)),
        maxFileBytes: capacity.maxFileBytes === null ? null : capacity.maxFileBytes.toString(),
      };
    })),
  };
}
