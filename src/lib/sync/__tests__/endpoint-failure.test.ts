import { expect, it, vi } from "vitest";
import { assertSyncSourceUsable } from "../runtime-preflight";
import { buildSyncReportView } from "../report";

const command = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ssh/client", () => ({ execRemoteCommand: command }));
vi.mock("../service-crud", () => ({}));

it.each([
	[false, "source", "source"],
	[false, "target", "target"],
	[true, "source", "target"],
	[true, "target", "source"],
] as const)("records the job endpoint for reverse=%s when the leg's %s times out", async (reverse, failing, endpoint) => {
	command.mockImplementation(async ({ host }) => {
		if (host === failing) throw new Error("SSH handshake timed out");
		return { stdout: "VCH_SYNC_SOURCE=ready\n", stderr: "", exitCode: 0 };
	});
	await expect(assertSyncSourceUsable({
		reverse, sourcePath: "/a", targetPath: "/b", deleteOrphans: false,
		createMissingSource: false, confined: false,
		sourceSsh: { host: "source", username: "test", port: 22 },
		targetSsh: { host: "target", username: "test", port: 22 },
	})).rejects.toThrow(`[${endpoint}] SSH handshake timed out`);
});

it("uses the recorded duration of a failed run and leaves an unknown duration absent", () => {
	const job = { syncType: "BIDIRECTIONAL", lastSyncResult: "Failed: SSH handshake timed out" };
	expect(buildSyncReportView({ ...job, logs: [] }).summary?.durationSec).toBeNull();
	const result = buildSyncReportView({ ...job, logs: [{
		id: "run", status: "FAILED", filesScanned: 0, filesTransferred: 0, bytesTransferred: "0", filesDeleted: 0,
		durationMs: 15627, startedAt: "2026-12-20T00:00:00Z", completedAt: "2026-12-20T00:00:15.627Z",
		errorMessage: "SSH handshake timed out",
	}] });
	expect(result.summary).toMatchObject({ durationSec: 16, notes: [] });
});
