import { prisma } from "@/lib/db";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { updateNodePublication, type NodePublicationInput } from "./nodes-admin";
import { publicSiteFields } from "./site";
import { siteConfigFromRow, type PublicSiteUpdate } from "./site-config";

export async function saveAuditedSite(input: PublicSiteUpdate, actorId: string) {
  const fields = publicSiteFields(input, actorId);
  return prisma.$transaction(async tx => {
    // Upsert the other fields first. This also locks a previously absent singleton.
    const where = { id: "default" };
    const before = await tx.publicStatusSite.upsert({ where, create: { ...where, ...fields }, update: fields, select: { enabled: true } });
    const site = siteConfigFromRow(await tx.publicStatusSite.update({ where, data: { enabled: input.enabled } }));
    await writeAuditLog({
      actorId, actorType: "USER", action: "public_status.site.update", severity: before.enabled !== site.enabled ? "WARNING" : "INFO",
      detail: { enabledBefore: before.enabled, enabled: site.enabled, metrics: site.metrics, refreshSeconds: site.refreshSeconds, defaultView: site.defaultView },
    }, tx);
    return site;
  });
}

export async function saveAuditedPublication(serverId: string, input: NodePublicationInput, actorId: string) {
  return prisma.$transaction(async tx => {
    const saved = await updateNodePublication(serverId, input, actorId, tx);
    const { published } = saved;
    const action = saved.wasPublished === published ? "public_status.node.update"
      : published ? "public_status.node.publish" : "public_status.node.unpublish";
    await writeAuditLog({
      actorType: "USER", actorId, action, severity: action === "public_status.node.publish" ? "WARNING" : "INFO",
      detail: { serverId, publicId: saved.publicId, published, maintenance: input.maintenance },
    }, tx);
    return { publicId: saved.publicId, published };
  });
}
