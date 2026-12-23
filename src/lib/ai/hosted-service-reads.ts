/**
 * The assistant's `list_services` and `read_service_log`: the services page's own reads (`src/lib/server-services`)
 * with the page's access (`connect` on the server; a log also `command:read`), never a command text of their own and
 * never a command request. Bounded for the model's context: a Windows server has some 300 services, and a log line
 * of a Windows event up to 600 characters.
 */
import type { TeamSession } from "@/lib/auth/team-scope";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { overviewServerServices, readServiceLogLines, SERVICE_GROUPS } from "@/lib/server-services";

const DEFAULT_SERVICES = 30;
const MAX_SERVICES = 60;
const DEFAULT_LOG_LINES = 50;
const MAX_LOG_LINES = 200;
/** As much of a log as the other read tools give of an output. */
const LOG_CHARS = 6_000;

export const SERVICE_READ_ACTION_TYPES: ReadonlySet<string> = new Set(["list_services", "read_service_log"]);

function count(value: unknown, fallback: number, max: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;
}

/** The newest part of a log that fits, cut at a line: its end when the newest line is last, else its start. */
function withinChars(text: string, order: "newest_last" | "newest_first"): { text: string; cut: boolean } {
	if (text.length <= LOG_CHARS) return { text, cut: false };
	return order === "newest_last"
		? { text: text.slice(-LOG_CHARS).replace(/^[^\n]*\n/, ""), cut: true }
		: { text: text.slice(0, LOG_CHARS).replace(/\n[^\n]*$/, ""), cut: true };
}

export async function executeServiceRead(
	actionType: string,
	serverId: string,
	params: Record<string, unknown>,
	session: TeamSession,
	locale: Locale,
): Promise<{ success: boolean; data: unknown }> {
	if (actionType === "list_services") {
		const show = SERVICE_GROUPS.find((group) => group === params.show);
		const query = typeof params.query === "string" && params.query.trim() ? params.query.trim().slice(0, 200) : undefined;
		const limit = count(params.limit, DEFAULT_SERVICES, MAX_SERVICES);
		const overview = await overviewServerServices(session, serverId, { show, query, limit });
		return {
			success: true,
			data: {
				serviceManager: overview.system,
				readAt: overview.readAt,
				counts: overview.counts,
				show: show ?? "attention_and_watched",
				...(query ? { query } : {}),
				matching: overview.matching,
				...(overview.truncated ? { truncated: true, more: t("backend.ai.servicesCut", locale, { returned: limit, matching: overview.matching, max: MAX_SERVICES }) } : {}),
				services: overview.services,
				...(overview.watchedGone.length ? { watchedGone: overview.watchedGone } : {}),
			},
		};
	}
	const name = typeof params.serviceName === "string" ? params.serviceName.trim() : "";
	const log = await readServiceLogLines(session, serverId, name, count(params.lines, DEFAULT_LOG_LINES, MAX_LOG_LINES));
	const shown = withinChars(log.text, log.order);
	return {
		success: true,
		data: {
			service: log.name,
			serviceManager: log.system,
			order: log.order,
			readAt: log.readAt,
			...(log.truncated || shown.cut ? { truncated: true } : {}),
			text: shown.text,
		},
	};
}
