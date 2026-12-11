/**
 * Announcement levels and how the interface shows them. Client-safe.
 */

/** The status-badge tones an announcement level maps to. */
export type AnnouncementLevelTone = "info" | "warning" | "danger";

const ANNOUNCEMENT_LEVEL_TONES: Record<string, AnnouncementLevelTone> = {
	info: "info",
	warning: "warning",
	urgent: "danger",
};

export function announcementLevelTone(level: string): AnnouncementLevelTone {
	return ANNOUNCEMENT_LEVEL_TONES[level] ?? "info";
}

/** Built-in levels are translated; an unknown level shows as stored. */
export function announcementLevelLabel(t: (key: string) => string, level: string): string {
	const key = `announcementsPage.level.${level}`;
	const translated = t(key);
	return translated === key ? level : translated;
}
