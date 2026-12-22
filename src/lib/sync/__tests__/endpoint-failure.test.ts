import { expect, it, vi } from "vitest";
import { assertSyncSourceUsable } from "../runtime-preflight";
import { buildSyncReportView } from "../report";
import { atSyncEndpoint, remoteFailure, remoteStep, SyncEndpointError } from "../endpoint-failure";
import { AgentOfflineError, HostKeyNotPinnedError } from "@/lib/ssh/refusals";
import { decodeStructuredMessage, localizeStructuredMessage } from "@/lib/i18n/structured-message";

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
		createMissingSource: false, confined: false, sourceName: `${failing === "source" ? "reading" : "writing"} server`, targetName: `${failing === "target" ? "reading" : "writing"} server`,
		sourceSsh: { host: "source", username: "test", port: 22 },
		targetSsh: { host: "target", username: "test", port: 22 },
	})).rejects.toMatchObject({ status: 422, details: { side: endpoint, reason: "timeout" }, message: expect.stringContaining("reading server") });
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

const at = { side: "target", server: "backup box", directory: "/srv/copy" } as const;

it.each([
	[{ exitCode: 127, detail: "stand-in: command not available" }, "realpath", { reason: "missingCommand", command: "realpath" }],
	[{ exitCode: 127, detail: "sh: 1: realpath: not found" }, undefined, { reason: "missingCommand", command: "realpath" }],
	[{ exitCode: 1, detail: "bash: rsync: command not found" }, undefined, { reason: "missingCommand", command: "rsync" }],
	[{ detail: "connect ECONNREFUSED 127.0.0.1:43022" }, undefined, { reason: "unreachable" }],
	[{ detail: "Timed out while waiting for handshake" }, undefined, { reason: "timeout" }],
	[{ detail: "All configured authentication methods failed" }, undefined, { reason: "authentication" }],
	[{ exitCode: 2, detail: "mkdir: cannot create directory '/srv/copy': Permission denied" }, undefined, { reason: "checkFailed" }],
] as const)("[P2-5] says why a step on a server failed: %o", (failure, command, expected) => {
	const error = remoteFailure(at, failure, command);
	expect(error).toBeInstanceOf(SyncEndpointError);
	// A refusal a person can act on: 422, never the 500 of an internal error.
	expect(error.status).toBe(422);
	expect(error.details).toMatchObject({ side: "target", reason: expected.reason });
	const stored = decodeStructuredMessage(error.stored)!;
	expect(stored.code).toBe(`backend.stored.sync.${expected.reason}.target`);
	if ("command" in expected) expect(stored.params?.command).toBe(expected.command);
	for (const locale of ["zh", "en"] as const) {
		const sentence = localizeStructuredMessage(stored, locale)!;
		expect(sentence).toContain("backup box");
		expect(sentence).toContain("/srv/copy");
	}
	expect(error.english).toBe(localizeStructuredMessage(stored, "en"));
});

it.each([
	["its Agent is away and no SSH login is stored", () => new AgentOfflineError(), "agentOffline"],
	["its host key was never confirmed", () => new HostKeyNotPinnedError(), "hostKey"],
] as const)("names the server nothing connects to because %s", async (_, refusal, reason) => {
	const error = await atSyncEndpoint(at, Promise.reject(refusal())).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(SyncEndpointError);
	expect(error).toMatchObject({ status: 422, details: { side: "target", reason } });
	expect((error as SyncEndpointError).message).toContain("backup box");
	expect((error as SyncEndpointError).english).toContain("backup box");
});

it("[P2-5] passes a stop request and an already typed refusal through unchanged", async () => {
	const stop = Object.assign(new Error("aborted"), { name: "AbortError" });
	await expect(remoteStep(at, Promise.reject(stop))).rejects.toBe(stop);
	const typed = new SyncEndpointError(at, "directoryMissing");
	await expect(remoteStep(at, Promise.reject(typed))).rejects.toBe(typed);
	await expect(remoteStep(at, Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" }))).resolves.toMatchObject({ stdout: "ok" });
});
