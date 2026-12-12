/* ── remote command result ─────────────────────────────────── */

/**
 * execRemoteCommand resolves on stream close even when the remote process
 * exits non-zero. Sync must treat that as failure — otherwise rsync/tar
 * errors (permission denied, full disk, partial transfer) are parsed as
 * success and written COMPLETED/IDLE (false success).
 *
 * exitCode null means the SSH stream closed without a status (transport /
 * abrupt disconnect). Treat null as failure too — same policy as VPS backup
 * runVpsBackupRecord — never mark COMPLETED/IDLE on soft SSH errors.
 */
export function assertSyncRemoteSucceeded(
	result: { stdout: string; stderr: string; exitCode: number | null },
	label: string,
): void {
	if (result.exitCode === 0) return;
	// rsync/tar builders often merge stderr into stdout via `2>&1`
	const detail = remoteDetail(result);
	if (result.exitCode == null) {
		throw new Error(
			detail
				? `${label} failed (SSH connection/status missing): ${detail}`
				: `${label} failed (SSH connection/status missing)`,
		);
	}
	throw new Error(
		detail
			? `${label} failed (exit ${result.exitCode}): ${detail}`
			: `${label} failed (exit ${result.exitCode})`,
	);
}

export function remoteDetail(result: { stdout: string; stderr: string }): string {
	return (result.stderr || result.stdout || "").trim().slice(0, 500);
}

/* ── rsync output parsing ─────────────────────────────────── */

/**
 * rsync --stats as numbers. Counts carry thousands separators ("1,006"), so
 * a plain \d+ read 1; a real 0 is a result, not a reason to guess from the
 * output's line count; and what this run moved is "Total transferred file
 * size", not the size of everything at the source ("Total file size").
 */
export function parseRsyncOutput(output: string) {
	const stat = (label: string): number | null => {
		const match = new RegExp(`${label}:\\s*([\\d,.]+)`).exec(output);
		if (!match) return null;
		const value = Number.parseInt(match[1]!.replace(/[,.]/g, ""), 10);
		return Number.isFinite(value) ? value : null;
	};
	const totalFiles = stat("Number of files") ?? 0;
	let transferredFiles = stat("Number of regular files transferred");
	const totalSize = stat("Total transferred file size") ?? 0;

	// No --stats block at all (tar fallback): count lines that look like files.
	if (transferredFiles === null) {
		const lines = output.split("\n").filter((l) => l && !l.startsWith("sent ") && !l.startsWith("total ") && !l.startsWith("Number") && !l.startsWith("Total") && !l.startsWith("speedup"));
		transferredFiles = lines.length;
	}

	return { totalFiles, transferredFiles, totalSize };
}
