/**
 * Status board site settings (one row, id "default"). A missing row means
 * the board is closed — that is the state after the migration.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
	ANNOUNCEMENT_MAX,
	DESCRIPTION_MAX,
	PUBLIC_METRIC_CATEGORIES,
	TITLE_MAX,
	cleanPlainText,
	siteConfigFromRow,
	type PublicSiteConfig,
	type PublicSiteUpdate,
} from "./site-config";

const SITE_SELECT = {
	enabled: true,
	title: true,
	description: true,
	announcement: true,
	defaultView: true,
	refreshSeconds: true,
	accent: true,
	metrics: true,
	showPlatformStatus: true,
	updatedAt: true,
} as const;

export async function loadPublicSite(db: Prisma.TransactionClient = prisma): Promise<PublicSiteConfig> {
	const row = await db.publicStatusSite.findUnique({ where: { id: "default" }, select: SITE_SELECT });
	return siteConfigFromRow(row);
}

export function publicSiteFields(input: PublicSiteUpdate, actorId: string) {
	return {
		title: cleanPlainText(input.title, TITLE_MAX),
		description: cleanPlainText(input.description, DESCRIPTION_MAX),
		announcement: cleanPlainText(input.announcement, ANNOUNCEMENT_MAX),
		defaultView: input.defaultView,
		refreshSeconds: input.refreshSeconds,
		accent: input.accent,
		metrics: PUBLIC_METRIC_CATEGORIES.filter((category) => input.metrics.includes(category)),
		showPlatformStatus: input.showPlatformStatus,
		updatedById: actorId,
	};
}

export async function savePublicSite(input: PublicSiteUpdate, actorId: string): Promise<PublicSiteConfig> {
	const data = { enabled: input.enabled, ...publicSiteFields(input, actorId) };
	const row = await prisma.publicStatusSite.upsert({
		where: { id: "default" },
		create: { id: "default", ...data },
		update: data,
		select: SITE_SELECT,
	});
	return siteConfigFromRow(row);
}
