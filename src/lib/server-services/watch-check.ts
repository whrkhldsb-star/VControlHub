/**
 * The scheduled check of the marked services: one short direct read per server that has marks, naming only them,
 * over the channel the services page reads through. A server that is switched off or belongs to a deleted customer is
 * not contacted. No command request, no task per server, no audit entry: a read is no change. It records what it saw;
 * the alert evaluation decides what that means.
 */
import { setTimeout as delay } from "node:timers/promises";
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { createLimiter } from "@/lib/concurrency/limiter";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { readableSystem, readFrom } from "./read";
import { NO_SYSTEMD_MARK } from "./systemd";
import type { ServiceSystem } from "./types";
import { parseWatch, watchProgram, type WatchReading } from "./watch-program";
import { recordServiceReadings, recordWatchCheckFailure } from "./watch-store";

/** Servers read at once: each read waits for an Agent or an SSH login. */
const CONCURRENCY = 4;

/** The Agent runs a Windows program under cmd.exe, which takes 8,191 characters, its own prefix among them. */
const WINDOWS_COMMAND_LIMIT = 8_100;

/** The commands that ask for these names: one, or as many as a Windows command line needs. */
export function watchCommands(system: ServiceSystem, names: readonly string[]): { asked: string[]; command: string }[] {
	const of = (asked: string[]) => ({ asked, command: system === "windows" ? encodePowerShellProgram(watchProgram(system, asked)) : watchProgram(system, asked) });
	const parts: { asked: string[]; command: string }[] = [];
	for (const name of names) {
		const last = parts.at(-1);
		const longer = last && of([...last.asked, name]);
		if (longer && (system !== "windows" || longer.command.length <= WINDOWS_COMMAND_LIMIT)) parts[parts.length - 1] = longer;
		else parts.push(of([name]));
	}
	return parts;
}

/** A service just seen down is looked at again after this long, not at the next check: the alert needs two looks. */
const SECOND_LOOK_MS = 60_000;

const firstLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";

async function checkServer(server: Awaited<ReturnType<typeof markedServers>>[number], signal: AbortSignal): Promise<boolean> {
	const names = server.serviceWatches.map(({ name }) => name);
	const at = new Date();
	try {
		const system = readableSystem(server);
		const readings: WatchReading[] = [];
		for (const { asked, command } of watchCommands(system, names)) {
			const read = await readFrom({}, server, command);
			signal.throwIfAborted();
			const seen = read.exitCode === 0 ? parseWatch(system, read.stdout, asked) : null;
			if (!seen) {
				const reason = read.exitCode !== 0
					? apiCopy("apiCopy.services.read.failed", { v0: firstLine(maskCommandOutput(read.stderr, 2_000) ?? "") || `exit ${read.exitCode}` })
					: read.stdout.includes(NO_SYSTEMD_MARK) ? apiCopy("apiCopy.services.system.unsupported") : apiCopy("apiCopy.services.watch.incomplete");
				await recordWatchCheckFailure(server.id, reason, at);
				return false;
			}
			readings.push(...seen);
		}
		await recordServiceReadings(server.id, readings, at, { checked: true });
		return true;
	} catch (error) {
		if (signal.aborted || error instanceof LeaseLostError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		await recordWatchCheckFailure(server.id, reason, at);
		return false;
	}
}

function markedServers() {
	return prisma.server.findMany({
		where: { enabled: true, serviceWatches: { some: {} }, ...liveCustomerRowsWhere() },
		include: { sshKey: true, serviceWatches: { select: { name: true }, orderBy: { name: "asc" } } },
		orderBy: { id: "asc" },
	});
}

export async function checkWatchedServices(signal: AbortSignal, secondLookMs = SECOND_LOOK_MS): Promise<{ servers: number; read: number; unreadable: number }> {
	const servers = await markedServers();
	const limit = createLimiter(CONCURRENCY);
	const look = (some: typeof servers) => Promise.all(some.map((server) => limit(() => {
		signal.throwIfAborted();
		return checkServer(server, signal);
	})));
	const read = (await look(servers)).filter(Boolean).length;
	const suspected = await prisma.serverServiceWatch.findMany({
		where: { serverId: { in: servers.map(({ id }) => id) }, downCount: 1 }, distinct: ["serverId"], select: { serverId: true },
	});
	if (suspected.length) {
		await delay(secondLookMs, undefined, { signal });
		await look(servers.filter(({ id }) => suspected.some(({ serverId }) => serverId === id)));
	}
	return { servers: servers.length, read, unreadable: servers.length - read };
}
