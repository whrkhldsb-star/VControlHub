import { prisma } from "@/lib/db";

/** Probe and installation must reserve the same primary and additional host ports. */
export async function persistedPortOwners(instanceKey: string, excludeServiceId?: string) {
  const persistedRows = await prisma.quickService.findMany({
    where: { instanceKey, ...(excludeServiceId && { id: { not: excludeServiceId } }) },
    select: { slug: true, port: true, extraPortsJson: true },
  });
  const persistedPortOwner = new Map<number, string>();
  for (const row of persistedRows) {
    if (typeof row.port === "number" && row.port > 0) persistedPortOwner.set(row.port, row.slug);
    if (typeof row.extraPortsJson === "string" && row.extraPortsJson) {
      try {
        const parsed = JSON.parse(row.extraPortsJson);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const hostPort = Number((item as { host?: unknown })?.host);
            if (Number.isInteger(hostPort) && hostPort > 0) persistedPortOwner.set(hostPort, row.slug);
          }
        }
      } catch { /* ignore malformed historical JSON */ }
    }
  }
  return persistedPortOwner;
}
