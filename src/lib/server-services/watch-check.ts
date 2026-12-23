/**
 * The scheduled check of the marked services: one short direct read per server that has marks, naming only them,
 * over the channel the services page reads through. A server that is switched off, belongs to a deleted customer or
 * is in maintenance on the status board is not contacted. No command request, no task per server, no audit entry:
 * a read is no change. It records what it saw; the alert evaluation decides what that means.
 */
import { liveCustomerRowsWhere } from "@/lib/auth/team-scope";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { maskCommandOutput } from "@/lib/command/output-masker";
import { createLimiter } from "@/lib/concurrency/limiter";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { readableSystem, readFrom } from "./read";
import { NO_SYSTEMD_MARK } from "./systemd";
import { parseWatch, watchProgram, type WatchReading } from "./watch-program";
import { recordServiceReadings, recordWatchCheckFailure } from "./watch-store";

/** Servers read at once: each read waits for an Agent or an SSH login. */
const CONCURRENCY = 4;

/** The Agent runs a Windows program under cmd.exe, which takes 8,191 characters: more names than these are asked for in turn. */
const WINDOWS_NAMES_PER_READ = 25;

const firstLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";

async function checkServer(server: Awaited<ReturnType<typeof markedServers>>[number], signal: AbortSignal): Promise<boolean> {
	const names = server.serviceWatches.map(({ name }) => name);
	const at = new Date();
	try {
		const system = readableSystem(server);
		const perRead = system === "windows" ? WINDOWS_NAMES_PER_READ : names.length;
		const readings: WatchReading[] = [];
		for (let from = 0; from < names.length; from += perRead) {
			const asked = names.slice(from, from + perRead);
			const program = watchProgram(system, asked);
			const read = await readFrom({}, server, system === "windows" ? encodePowerShellProgram(program) : program);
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
		where: { enabled: true, serviceWatches: { some: {} }, ...liveCustomerRowsWhere(), NOT: { publicStatusNode: { is: { maintenance: true } } } },
		include: { sshKey: true, serviceWatches: { select: { name: true }, orderBy: { name: "asc" } } },
		orderBy: { id: "asc" },
	});
}

export async function checkWatchedServices(signal: AbortSignal): Promise<{ servers: number; read: number; unreadable: number }> {
	const servers = await markedServers();
	const limit = createLimiter(CONCURRENCY);
	const outcomes = await Promise.all(servers.map((server) => limit(() => {
		signal.throwIfAborted();
		return checkServer(server, signal);
	})));
	const read = outcomes.filter(Boolean).length;
	return { servers: servers.length, read, unreadable: servers.length - read };
}
