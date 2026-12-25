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

/**
 * The newest part of a log that fits, cut at a line: its end when the newest line is last. A Windows log is two parts,
 * each with its newest line first: a long first one (the Service Control Manager's) must not push out the second, where
 * a program's crash stands. The shorter part is given what it needs, the other the rest.
 */
function withinChars(text: string, order: "newest_last" | "newest_first"): { text: string; cut: boolean } {
  if (text.length <= LOG_CHARS) return { text, cut: false };
  if (order === "newest_last") return { text: text.slice(-LOG_CHARS).replace(/^[^\n]*\n/, ""), cut: true };
  const parts = text.split(/\n(?=== )/);
  const room = new Map<number, number>();
  let left = LOG_CHARS;
  [...parts.keys()].sort((a, b) => parts[a]!.length - parts[b]!.length).forEach((part, done) => {
    const share = Math.min(parts[part]!.length, Math.floor(left / (parts.length - done)));
    room.set(part, share);
    left -= share;
  });
  const fitting = (part: string, chars: number) => (part.length <= chars ? part : part.slice(0, chars).replace(/\n[^\n]*$/, ""));
  return { text: parts.map((part, index) => fitting(part, room.get(index)!)).join("\n"), cut: true };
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
        show: overview.show,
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
