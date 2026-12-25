/**
 * The marks of "tell me when it stops": who may set them, what the reads record on them, and what the alert reads.
 * Marking takes what filing a command on the server takes (`command:create` and `connect` in the customer's scope);
 * whoever may read the services list sees the marks. A foreign server answers like an unknown one.
 */
import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { getRuntimeSettingNumber } from "@/lib/settings/runtime";
import { isPlatformOwnService } from "./availability";
import { checkedServiceName, serviceSystemOf } from "./commands";
import { commandStops } from "./typed-stops";
import type { WatchReading } from "./watch-program";
import { isDown, observeWatch, watchStatus, type RestingStop, type WatchMark, type WatchStatus } from "./watch-state";
import { isNotRunning, MAX_WATCHES_PER_SERVER, type ServiceWatchDto, type ServiceWatchListDto, type WatchedState } from "./watch-types";

const logger = createLogger("service-watch");

const MARK_SELECT = {
  id: true, name: true, state: true, exitCode: true, seenAt: true, downSince: true, downCount: true, resting: true,
  restCommandId: true, markedById: true, checkedAt: true, checkError: true, updatedAt: true,
} as const;

type MarkRow = Prisma.ServerServiceWatchGetPayload<{ select: typeof MARK_SELECT }>;

export async function serviceWatchIntervalMs(): Promise<number> {
  return (await getRuntimeSettingNumber("monitoring.serviceWatchIntervalMinutes")) * 60_000;
}

function watchDto(row: MarkRow): ServiceWatchDto {
  return {
    name: row.name,
    state: row.state as WatchedState | null,
    exitCode: row.exitCode,
    down: isDown(row),
    resting: row.resting,
    seenAt: row.seenAt?.toISOString() ?? null,
    downSince: row.downSince?.toISOString() ?? null,
  };
}

/** By name: the order the page, the details and the alert name them in. */
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en", { sensitivity: "base" });

async function servicesServer(session: SessionPayload, serverId: string) {
  const server = await prisma.server.findFirst({
    where: { AND: [{ id: serverId }, serverTeamWhere(session, "connect")] },
    select: { id: true, teamId: true, operatingSystem: true, osDialect: true, username: true },
  });
  if (!server) throw new NotFoundError(apiCopy("apiCopy.server.not.found.d7783f94"));
  return server;
}

/** The marks of one server with the newest check; `server` lets the caller look up the rule that tells about them. */
export async function listServiceWatches(session: SessionPayload, serverId: string): Promise<{ list: Omit<ServiceWatchListDto, "rule">; server: { id: string; teamId: string | null } }> {
  const server = await servicesServer(session, serverId);
  const rows = await prisma.serverServiceWatch.findMany({ where: { serverId: server.id }, select: MARK_SELECT });
  const checked = rows.reduce<MarkRow | null>((newest, row) => (row.checkedAt && (!newest?.checkedAt || row.checkedAt > newest.checkedAt) ? row : newest), null);
  return {
    server: { id: server.id, teamId: server.teamId },
    list: {
      watches: rows.sort(byName).map(watchDto),
      checkedAt: checked?.checkedAt?.toISOString() ?? null,
      checkError: checked?.checkError ?? null,
      canMark: sessionHasPermission(session, "command:create"),
    },
  };
}

export async function markServiceWatch(session: SessionPayload, serverId: string, rawName: string) {
  if (!sessionHasPermission(session, "command:create")) throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  const server = await servicesServer(session, serverId);
  const system = serviceSystemOf(server);
  if (!system) throw new ValidationError(apiCopy("apiCopy.services.system.unsupported"));
  const name = checkedServiceName(system, rawName);
  // The offline rule already says when the platform's own Agent stops answering.
  if (isPlatformOwnService(name)) throw new ValidationError(apiCopy("apiCopy.services.watch.platformOwn"));
  const row = await prisma.$transaction(async (tx) => {
    await lockForTransaction(tx, "service-watch", server.id);
    const existing = await tx.serverServiceWatch.findUnique({ where: { serverId_name: { serverId: server.id, name } }, select: MARK_SELECT });
    if (existing) return existing;
    if (await tx.serverServiceWatch.count({ where: { serverId: server.id } }) >= MAX_WATCHES_PER_SERVER) {
      throw new ValidationError(apiCopy("apiCopy.services.watch.limit", { v0: MAX_WATCHES_PER_SERVER }));
    }
    return tx.serverServiceWatch.create({ data: { serverId: server.id, name, markedById: session.userId }, select: MARK_SELECT });
  });
  return { watch: watchDto(row), server: { id: server.id, teamId: server.teamId } };
}

export async function unmarkServiceWatch(session: SessionPayload, serverId: string, name: string): Promise<void> {
  if (!sessionHasPermission(session, "command:create")) throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  const server = await servicesServer(session, serverId);
  await prisma.serverServiceWatch.deleteMany({ where: { serverId: server.id, name } });
}

/**
 * A stop filed from the services page or by an agent: the mark rests until the service is seen running after it. One
 * that waits for approval is only noted: the read that finds it approved rests the mark.
 */
export async function restServiceWatch(serverId: string, name: string, stop: { id: string; waits: boolean }): Promise<void> {
  await prisma.serverServiceWatch.updateMany({
    where: { serverId, name },
    data: stop.waits ? { restCommandId: stop.id } : { resting: true, restCommandId: stop.id, downCount: 0, downSince: null },
  });
}

const OPEN_STOPS: ReadonlySet<string> = new Set(["APPROVED", "RUNNING", "CANCELLING"]);
const DROPPED_STOPS: ReadonlySet<string> = new Set(["REJECTED", "CANCELLED"]);

/** A stop retention removed has long ended. */
async function restingStops(tx: Prisma.TransactionClient, marks: MarkRow[]): Promise<Map<string, RestingStop>> {
  const ids = marks.flatMap((mark) => (mark.restCommandId ? [mark.restCommandId] : []));
  if (!ids.length) return new Map();
  const rows = await tx.commandRequest.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
  const status = new Map(rows.map((row) => [row.id, row.status as string]));
  return new Map(ids.map((id) => {
    const current = status.get(id);
    if (current === "PENDING_APPROVAL") return [id, "waiting"];
    return [id, current && OPEN_STOPS.has(current) ? "open" : current && DROPPED_STOPS.has(current) ? "dropped" : "ended"];
  }));
}

/** A command's end is recorded a moment after its effect, and the server's clock is not the hub's. */
const STOP_RECORD_MARGIN_MS = 2 * 60_000;

/**
 * Of the services a read has just found down for the first time, those somebody stopped with a command through this
 * platform since they were last seen running: typed in the command box, run by the assistant, an agent or a schedule.
 */
async function stoppedByCommand(tx: Prisma.TransactionClient, serverId: string, newlyDown: readonly MarkRow[]): Promise<Set<string>> {
  const stopped = new Set<string>();
  if (!newlyDown.length) return stopped;
  const since = new Date(Math.min(...newlyDown.map((mark) => mark.seenAt!.getTime())) - STOP_RECORD_MARGIN_MS);
  const server = await tx.server.findUnique({ where: { id: serverId }, select: { operatingSystem: true } });
  const targets = await tx.commandTarget.findMany({
    where: { serverId, OR: [{ status: "RUNNING" }, { status: "COMPLETED", finishedAt: { gte: since } }] },
    select: { commandRequest: { select: { command: true } } }, orderBy: { finishedAt: "desc" }, take: 100,
  });
  const system = server?.operatingSystem === "WINDOWS" ? "windows" : "systemd";
  for (const { commandRequest } of targets) {
    for (const mark of newlyDown) if (commandStops(commandRequest.command, system, mark.name)) stopped.add(mark.id);
  }
  return stopped;
}

/**
 * What a read saw, applied to the marks it covers. `checked`: the scheduled check, which also stamps its time and
 * clears its last failure. Each mark is written only if no other read changed it meanwhile: two reads at once count
 * once, never twice.
 */
export async function recordServiceReadings(serverId: string, readings: readonly Pick<WatchReading, "name" | "state" | "exitCode">[], at: Date, options: { checked: boolean }) {
  if (!readings.length) return;
  await prisma.$transaction(async (tx) => {
    const marks = await tx.serverServiceWatch.findMany({ where: { serverId, name: { in: readings.map((reading) => reading.name) } }, select: MARK_SELECT });
    const stops = await restingStops(tx, marks);
    const seen = new Map(readings.map((reading) => [reading.name, reading]));
    const typed = await stoppedByCommand(tx, serverId, marks.filter((mark) => mark.seenAt && !mark.resting && mark.downCount === 0 && isNotRunning(seen.get(mark.name)!.state)));
    for (const mark of marks) {
      const stop = typed.has(mark.id) ? "ended" : mark.restCommandId ? stops.get(mark.restCommandId) ?? null : null;
      const next: WatchMark = observeWatch(mark, seen.get(mark.name)!, at, stop);
      await tx.serverServiceWatch.updateMany({
        where: { id: mark.id, updatedAt: mark.updatedAt },
        data: {
          state: next.state, exitCode: next.exitCode, seenAt: next.seenAt, downSince: next.downSince, downCount: next.downCount,
          resting: next.resting, restCommandId: next.restCommandId,
          ...(options.checked ? { checkedAt: at, checkError: null } : {}),
        },
      });
    }
  });
}

/** A scheduled check that could not read the server: its marks keep what they were, and the page says why. */
export async function recordWatchCheckFailure(serverId: string, reason: string, at: Date) {
  await prisma.serverServiceWatch.updateMany({ where: { serverId }, data: { checkedAt: at, checkError: reason.slice(0, 500) || "?" } });
}

/** The page's list read covers the marks it lists; a mark it does not list is left to the check. */
export async function recordListedServices(serverId: string, services: readonly { name: string; state: WatchedState; exitCode: number | null }[]) {
  try {
    const marked = new Set((await prisma.serverServiceWatch.findMany({ where: { serverId }, select: { name: true } })).map(({ name }) => name));
    await recordServiceReadings(serverId, services.filter((service) => marked.has(service.name)), new Date(), { checked: false });
  } catch (error) {
    // The list itself was read: it is shown, and the next check records the marks.
    logger.warn("could not record the listed services on their marks", { serverId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The marks of the given servers (all marked servers when omitted) as the alert reads them. A server without marks is
 * known and has none down, so an alert left from marks since removed resolves.
 */
export async function watchedServiceStatus(serverIds?: readonly string[], now = new Date()): Promise<Map<string, WatchStatus>> {
  const [intervalMs, rows] = await Promise.all([
    serviceWatchIntervalMs(),
    prisma.serverServiceWatch.findMany({ where: serverIds ? { serverId: { in: [...serverIds] } } : {}, select: { ...MARK_SELECT, serverId: true } }),
  ]);
  const marks = new Map<string, MarkRow[]>();
  for (const row of rows) marks.set(row.serverId, [...(marks.get(row.serverId) ?? []), row]);
  const status = new Map<string, WatchStatus>();
  for (const id of serverIds ?? [...marks.keys()]) status.set(id, watchStatus(marks.get(id) ?? [], now, intervalMs));
  return status;
}

/** The marked services of one server for the assistant and MCP: what was last seen, and since when it is down. */
export async function watchedServicesOf(serverId: string): Promise<Array<{ name: string; state: WatchedState | null; since: string | null; down: boolean; resting: boolean }>> {
  const rows = await prisma.serverServiceWatch.findMany({ where: { serverId }, select: MARK_SELECT });
  return rows.sort(byName).map((row) => ({
    name: row.name, state: row.state as WatchedState | null, since: row.downSince?.toISOString() ?? null, down: isDown(row), resting: row.resting,
  }));
}

/** The marked services that are down, by name, for each of the given servers (the cards of the servers page); the caller scopes the ids. */
export async function downWatchedServicesOf(serverIds: readonly string[]): Promise<Map<string, string[]>> {
  if (!serverIds.length) return new Map();
  const rows = await prisma.serverServiceWatch.findMany({
    where: { serverId: { in: [...serverIds] } }, select: { serverId: true, name: true, state: true, downCount: true, resting: true },
  });
  const down = new Map<string, string[]>();
  for (const row of rows.filter(isDown).sort(byName)) down.set(row.serverId, [...(down.get(row.serverId) ?? []), row.name]);
  return down;
}
