/**
 * The services a server's owner marked "tell me when it stops", as the services page and the server's details show
 * them. Browser-safe.
 */
import type { ServiceState } from "./types";

/** What a read saw of a marked service: its state, or "gone" when the system no longer knows the name. */
export type WatchedState = ServiceState | "gone";

const NOT_RUNNING: ReadonlySet<string> = new Set<WatchedState>(["failed", "stopped", "restarting", "gone"]);

/** Starting, stopping and paused are on their way somewhere; "exited" is a oneshot unit that ran. */
export function isNotRunning(state: string | null): boolean {
  return state !== null && NOT_RUNNING.has(state);
}

/** At most this many marks per server: the check names each one on the command line. */
export const MAX_WATCHES_PER_SERVER = 50;

export type ServiceWatchDto = {
  name: string;
  /** Null until a read has seen it. */
  state: WatchedState | null;
  exitCode: number | null;
  /** Seen not running at two reads in a row, and not resting: what the alert counts. */
  down: boolean;
  /** Stopped from the services page: no alert until it is seen running again. */
  resting: boolean;
  seenAt: string | null;
  downSince: string | null;
};

/** The rule that tells about stopped services on this server, as far as it decides anything. */
export type ServiceWatchRuleDto = {
  id: string;
  name: string;
  /** "on": it watches this server; "off": switched off; "excluded": it leaves this server out. */
  state: "on" | "off" | "excluded";
};

export type ServiceWatchListDto = {
  watches: ServiceWatchDto[];
  /** The newest scheduled check of the marks, and why it could not read the server then (null when it could). */
  checkedAt: string | null;
  checkError: string | null;
  /** Whether this account may mark and unmark: it may file commands on the server. */
  canMark: boolean;
  rule: ServiceWatchRuleDto | null;
};

/** The answer to a mark: the mark, and the rule the platform created for it just now, if it did. */
export type ServiceWatchMarkedDto = {
  watch: ServiceWatchDto;
  rule: ServiceWatchRuleDto | null;
  /** "on": created and switched on; "off": created switched off, for an administrator to switch on. */
  ruleCreated: "on" | "off" | null;
};
