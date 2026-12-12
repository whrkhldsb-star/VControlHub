import { prisma } from "@/lib/db";

/** Cheap admission check before reading a chunk. The poll transaction revalidates the binding. */
export async function hasFileAgentCredential(tokenHash: string): Promise<boolean> {
  const share = await prisma.agentFileShare.findFirst({ where: { tokenHash }, select: { id: true } });
  return Boolean(share);
}
