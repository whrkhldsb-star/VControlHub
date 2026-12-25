/**
 * What a read does to a mark, and what the alert reads from the marks. Pure: the store applies it and the alert
 * evaluation asks it.
 *
 * - Not running is failed, stopped, in a restart loop, or gone. Starting, stopping and paused are on their way
 *   somewhere; "exited" is a oneshot unit that ran and counts as running.
 * - Two reads in a row that find it not running make it down; one is not enough, and reads a moment apart (the page
 *   opened again while the service restarts) are one. A read that could not be made changes nothing: the store does not
 *   call this for it.
 * - A service that did not run when it was marked rests until it has: "tell me when it stops" is not news of what the
 *   person saw when they marked it.
 * - A mark rests from a stop filed on the services page or by an agent until it is seen running again after that
 *   stop; while the stop runs, a running service keeps the rest. A stop that waits for approval has stopped nothing: a
 *   service that dies meanwhile is news like any other. The first read that finds the stop approved begins the rest.
 *   A stop that was rejected or cancelled never happened, and what rests because of it ends at the next read. A command
 *   that only stops the service, typed or run by the assistant, an agent or a schedule, counts as ended (`typed-stops.ts`).
 * - A state older than three check intervals is unknown, and a server with one unknown mark says nothing: no new
 *   alert, no recovery. A clock that jumps back makes a state look younger, never older; the next check replaces it.
 */
import { isNotRunning, type WatchedState } from "./watch-types";

export type WatchMark = {
  name: string;
  state: string | null;
  exitCode: number | null;
  seenAt: Date | null;
  downSince: Date | null;
  downCount: number;
  resting: boolean;
  restCommandId: string | null;
  /** Who asked to be told. */
  markedById: string | null;
};

/** Where the stop filed for a marked service stands: waiting for approval, open (approved, running), ended, or one that never ran. */
export type RestingStop = "waiting" | "open" | "ended" | "dropped";

/** Two reads in a row make a service down. */
export const DOWN_AFTER_READS = 2;

/** Less than the shortest check interval (a minute), more than a restart takes. */
const READS_APART_MS = 45_000;

export function observeWatch(mark: WatchMark, seen: { state: WatchedState; exitCode: number | null }, at: Date, stop: RestingStop | null): WatchMark {
  const notRunning = isNotRunning(seen.state);
  let { resting, restCommandId } = mark;
  if (mark.seenAt === null && notRunning) resting = true;
  if (stop === "waiting") {
    // Not running when it was marked still rests a mark; the stop does not.
    if (!notRunning) resting = false;
  } else {
    if (stop === "open" || stop === "ended") resting = true;
    if (stop === "dropped" || (!notRunning && stop !== "open")) resting = false;
    if (stop !== "open") restCommandId = null;
  }
  const next = { ...mark, state: seen.state, exitCode: notRunning ? seen.exitCode : null, seenAt: at, resting, restCommandId };
  if (!notRunning || resting) return { ...next, downSince: null, downCount: 0 };
  const since = mark.downCount > 0 ? mark.downSince : null;
  const sameRead = since !== null && Math.abs(at.getTime() - since.getTime()) < READS_APART_MS;
  return { ...next, downSince: since ?? at, downCount: sameRead ? mark.downCount : Math.min(mark.downCount + 1, 1_000) };
}

export function isDown(mark: Pick<WatchMark, "state" | "downCount" | "resting">): boolean {
  return !mark.resting && mark.downCount >= DOWN_AFTER_READS && isNotRunning(mark.state);
}

export function isStale(seenAt: Date | null, now: Date, intervalMs: number): boolean {
  return seenAt === null || now.getTime() - seenAt.getTime() > 3 * intervalMs;
}

export type DownService = { name: string; state: WatchedState; exitCode: number | null; downSince: Date | null; markedById: string | null };

/** A server's marks as the alert reads them: unknown while any mark is, else the ones that are down. */
export type WatchStatus = { known: false } | { known: true; down: DownService[]; seenAt: Date | null };

export function watchStatus(marks: readonly WatchMark[], now: Date, intervalMs: number): WatchStatus {
  if (marks.some((mark) => isStale(mark.seenAt, now, intervalMs))) return { known: false };
  const seenAt = marks.reduce<Date | null>((newest, mark) => (mark.seenAt && (!newest || mark.seenAt > newest) ? mark.seenAt : newest), null);
  const down = marks.filter(isDown).sort((a, b) => a.name.localeCompare(b.name, "en"))
    .map((mark) => ({ name: mark.name, state: mark.state as WatchedState, exitCode: mark.exitCode, downSince: mark.downSince, markedById: mark.markedById }));
  return { known: true, down, seenAt };
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** "maibot.service 启动失败（退出码 1）、napcat.service 反复重启": what is wrong with each, in the translator's language. */
export function downServicesSentence(down: readonly Pick<DownService, "name" | "state" | "exitCode">[], t: Translate): string {
  return down.map(({ name, state, exitCode }) => {
    if (state === "failed") return exitCode !== null ? t("backend.serviceWatch.failedWithCode", { name, code: exitCode }) : t("backend.serviceWatch.failed", { name });
    if (state === "restarting") return t("backend.serviceWatch.restarting", { name });
    if (state === "gone") return t("backend.serviceWatch.gone", { name });
    return t("backend.serviceWatch.stopped", { name });
  }).join(t("backend.serviceWatch.separator"));
}
