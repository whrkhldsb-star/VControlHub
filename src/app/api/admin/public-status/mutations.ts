import { prisma } from "@/lib/db";
import { writeAuditLog } from "@/lib/audit/service";
import { updateNodePublication, type NodePublicationInput } from "@/lib/public-status/nodes-admin";
import {
	ANNOUNCEMENT_MAX, DESCRIPTION_MAX, PUBLIC_METRIC_CATEGORIES, TITLE_MAX, cleanPlainText,
	siteConfigFromRow, type PublicSiteUpdate,
} from "@/lib/public-status/site-config";

export async function saveAuditedSite(input: PublicSiteUpdate, actorId: string) {
	const fields = {
		title: cleanPlainText(input.title, TITLE_MAX), description: cleanPlainText(input.description, DESCRIPTION_MAX),
		announcement: cleanPlainText(input.announcement, ANNOUNCEMENT_MAX), defaultView: input.defaultView,
		refreshSeconds: input.refreshSeconds, accent: input.accent, showPlatformStatus: input.showPlatformStatus,
		metrics: PUBLIC_METRIC_CATEGORIES.filter(category => input.metrics.includes(category)), updatedById: actorId,
	};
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
