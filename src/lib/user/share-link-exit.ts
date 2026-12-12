/**
 * A creator leaving a customer takes no public access with them.
 *
 * Share links are public URLs into a customer's storage. Every way an account
 * stops being a member of a customer — removal, a move to another customer
 * (by an administrator or by a configuration import), promotion to platform
 * administrator — revokes the links it created in that customer, in the same
 * transaction as the membership change, so no link outlives the membership
 * that authorised it.
 */
import type { Prisma } from "@prisma/client";

export async function revokeDepartingCreatorShareLinks(
  tx: Pick<Prisma.TransactionClient, "shareLink">,
  userId: string,
  teamId: string,
): Promise<number> {
  const { count } = await tx.shareLink.updateMany({
    where: { createdBy: userId, teamId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return count;
}
