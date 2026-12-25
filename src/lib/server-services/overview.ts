/**
 * A server's services as an AI reads them, for the assistant and the MCP endpoint: the page's own reads, with the
 * page's access, bounded for a model's context. The list is `listServerServices` (which records what it saw on the
 * marks it lists), counted in the page's four lists, one of them chosen, searched as the page searches and cut; a
 * Windows server has some 300 services, so an answer says how many matched and whether it was cut. A log is
 * `readServiceLog`, cut to its newest lines.
 */
import type { TeamSession } from "@/lib/auth/team-scope";
import { countServiceGroups, inServiceGroup, serviceMatchesQuery, type ServiceGroup } from "./availability";
import { listServerServices, readServiceLog } from "./read";
import type { ManagedService, ServiceSystem } from "./types";
import { watchedServicesOf } from "./watch-store";

/** One service as a model reads it: what is not so (not delayed, never ended with an error) is left out. */
export type ServiceOverviewEntry = Pick<ManagedService, "name" | "description" | "state" | "startup" | "actions"> & {
  delayed?: true;
  since?: string;
  attention?: NonNullable<ManagedService["attention"]>;
  exitCode?: number;
  result?: string;
  /** Marked "tell me when it stops": down after two reads that found it not running, resting after a stop. */
  watched?: { down: boolean; resting: boolean };
  platformOwn?: true;
  platformNeeds?: true;
};

export type ServiceOverview = {
  system: ServiceSystem;
  transport: "agent" | "ssh";
  readAt: string;
  /** The list that was looked at. */
  show: ServiceGroup | "attention_and_watched";
  counts: Record<ServiceGroup, number>;
  /** How many services the chosen list and the query hold; `services` are the first `limit` of them. */
  matching: number;
  truncated: boolean;
  services: ServiceOverviewEntry[];
  /** Marked services the server no longer has. */
  watchedGone: string[];
};

function entry(service: ManagedService, mark: { down: boolean; resting: boolean } | undefined): ServiceOverviewEntry {
  return {
    name: service.name,
    description: service.description,
    state: service.state,
    startup: service.startup,
    ...(service.delayed ? { delayed: true as const } : {}),
    ...(service.since ? { since: service.since } : {}),
    ...(service.attention ? { attention: service.attention } : {}),
    ...(service.exitCode !== null ? { exitCode: service.exitCode } : {}),
    ...(service.result ? { result: service.result } : {}),
    ...(mark ? { watched: { down: mark.down, resting: mark.resting } } : {}),
    actions: service.actions,
    ...(service.platformOwn ? { platformOwn: true as const } : {}),
    ...(service.platformNeeds ? { platformNeeds: true as const } : {}),
  };
}

/**
 * `show` chooses one of the page's lists; without it, what needs attention and the marked ones, which is what a look
 * at a server is for, or all of them when a name is searched for. What needs attention comes first, then the marked ones, then the rest by name.
 */
export async function overviewServerServices(
  session: TeamSession,
  serverId: string,
  input: { show?: ServiceGroup; query?: string; limit: number },
): Promise<ServiceOverview> {
  const list = await listServerServices(session, serverId);
  // Read after the list: it has just recorded on the marks what it saw.
  const marks = new Map((await watchedServicesOf(serverId)).map((mark) => [mark.name, mark]));
  const within = (group: ServiceGroup, service: ManagedService) => inServiceGroup(group, service, marks);
  const show = input.show ?? (input.query?.trim() ? "all" : "attention_and_watched");
  const chosen = (service: ManagedService) => (show === "attention_and_watched" ? within("attention", service) || within("watched", service) : within(show, service));
  const rank = (service: ManagedService) => (within("attention", service) ? 0 : within("watched", service) ? 1 : 2);
  const matching = list.services.filter((service) => chosen(service) && serviceMatchesQuery(service, input.query ?? ""))
    .sort((a, b) => rank(a) - rank(b));
  const listed = new Set(list.services.map((service) => service.name));
  return {
    system: list.system,
    transport: list.transport,
    readAt: list.readAt,
    show,
    counts: countServiceGroups(list.services, marks),
    matching: matching.length,
    truncated: matching.length > input.limit,
    services: matching.slice(0, input.limit).map((service) => entry(service, marks.get(service.name))),
    watchedGone: [...marks.values()].filter((mark) => mark.state === "gone" && !listed.has(mark.name)).map((mark) => mark.name),
  };
}

const SECTION = /^== .+ ==$/;

/**
 * The newest `lines` of a log as the page shows it: on Linux the last lines (journalctl ends with the newest); on
 * Windows the first lines of each of its two parts (each lists its events newest first).
 */
export function newestLogLines(system: ServiceSystem, text: string, lines: number): { text: string; cut: boolean } {
  const all = text.split("\n");
  if (system === "systemd") return { text: all.slice(-lines).join("\n"), cut: all.length > lines };
  const kept: string[] = [];
  let inSection = 0;
  for (const line of all) {
    if (SECTION.test(line.trim())) {
      kept.push(line);
      inSection = 0;
    } else if (inSection++ < lines) {
      kept.push(line);
    }
  }
  return { text: kept.join("\n"), cut: kept.length < all.length };
}

export type ServiceLogLines = {
  name: string;
  system: ServiceSystem;
  order: "newest_last" | "newest_first";
  text: string;
  /** Fewer lines than the server wrote: cut to `lines`, or to the page's own size limit. */
  truncated: boolean;
  readAt: string;
};

/** A service's log as the page reads it (`command:read`, masked), cut to its newest `lines`. */
export async function readServiceLogLines(session: TeamSession, serverId: string, name: string, lines: number): Promise<ServiceLogLines> {
  const log = await readServiceLog(session, serverId, name);
  const cut = newestLogLines(log.system, log.text, lines);
  return {
    name: log.name,
    system: log.system,
    order: log.system === "systemd" ? "newest_last" : "newest_first",
    text: cut.text,
    truncated: log.truncated || cut.cut,
    readAt: log.readAt,
  };
}
