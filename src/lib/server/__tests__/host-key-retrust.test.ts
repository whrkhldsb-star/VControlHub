/**
 * Fable UX audit · Wave 1B regressions (Shard 2 + Shard 5 P1 findings).
 *
 * The service- and helper-level halves of the fixes live here. Their route and
 * component halves are next to the code they exercise:
 *   src/app/api/{users,docker,system/import,quick-services,auth}/**\/__tests__
 *   src/app/{servers,docker,settings,customers,quick-services,users}/__tests__
 *   src/components/__tests__/{customer-switcher,ssh-terminal-manager}.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";

const { db, ssh, audit, ownerSession, profile } = vi.hoisted(() => {
	const db = {
		$transaction: vi.fn(),
		server: { update: vi.fn() },
		storageNode: { updateMany: vi.fn() },
		setting: { create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn() },
		quickService: { findFirst: vi.fn() },
		user: { update: vi.fn(), updateMany: vi.fn() },
		apiToken: { updateMany: vi.fn(), count: vi.fn() },
	};
	return {
		db,
		ssh: { execRemoteCommand: vi.fn() },
		audit: { auditUserAction: vi.fn(), auditSystemAction: vi.fn() },
		ownerSession: vi.fn(),
		profile: { findServerProfileForSession: vi.fn() },
	};
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/ssh/client", () => ({ execRemoteCommand: ssh.execRemoteCommand }));
vi.mock("@/lib/audit/service", () => audit);
vi.mock("@/lib/server/lifecycle-lock", () => ({ withServerLifecycleLock: (_id: string, work: () => unknown) => work() }));
vi.mock("@/lib/server/service-profile-includes", () => ({
	findServerProfileForSession: profile.findServerProfileForSession,
	probeEndpointWhere: (server: { id: string; hostKeySha256: string | null }, enabled: boolean) => ({ id: server.id, hostKeySha256: server.hostKeySha256, enabled }),
}));
vi.mock("@/lib/i18n/service-locale", () => ({ serviceT: async () => (key: string) => key }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: ownerSession }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: () => true }));
vi.mock("@/lib/crypto/service", () => ({ encrypt: (value: string) => `sealed:${value}`, decrypt: (value: string) => value.replace(/^sealed:/, "") }));
vi.mock("@/lib/auth/session", async (original) => ({
	...await original<typeof import("@/lib/auth/session")>(),
	assertSessionCredentialBinding: vi.fn(),
	captureSessionCredentialBinding: vi.fn(() => ({ passwordFingerprint: "bound", sessionEpoch: 5 })),
}));

import { requireApprovedSshHostKey, isHostKeyReplacement, SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { boundStorageNodeWhere, hostKeyEndpoint, reverifyServerHostKey } from "@/lib/server/host-key-reverify";

const OLD = "SHA256:" + "A".repeat(43);
const NEW = "SHA256:" + "B".repeat(43);
const session = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: "team_1" } as unknown as SessionPayload;

/** The host presents `fingerprint`; a probe never accepts it, so the command itself is refused. */
function hostPresents(fingerprint: string) {
	ssh.execRemoteCommand.mockImplementation(async (input: { onHostKeySha256?: (value: string) => void }) => {
		input.onHostKeySha256?.(fingerprint);
		throw new Error("host key rejected after capture");
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
});

describe("S2-P1-1 · a changed SSH host key can be trusted again", () => {
	const endpoint = { host: "203.0.113.7", port: 22, username: "root" };

	it("no longer returns a stale pin: a different live key asks for approval with both fingerprints", async () => {
		hostPresents(NEW);
		const error = await requireApprovedSshHostKey({ ssh: endpoint, pinnedHostKeySha256: OLD }).catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(SshHostKeyApprovalRequiredError);
		expect(error).toMatchObject({ hostKeySha256: NEW, previousHostKeySha256: OLD });
	});

	it("keeps the pin when the host still presents it, or cannot be reached at all", async () => {
		hostPresents(OLD);
		await expect(requireApprovedSshHostKey({ ssh: endpoint, pinnedHostKeySha256: OLD })).resolves.toBe(OLD);
		// Unreachable: the caller's connectivity check reports the real failure, not a fingerprint prompt.
		ssh.execRemoteCommand.mockRejectedValue(new Error("ECONNREFUSED"));
		await expect(requireApprovedSshHostKey({ ssh: endpoint, pinnedHostKeySha256: OLD })).resolves.toBe(OLD);
	});

	it("lets an explicitly approved fingerprint replace the pin, and still asks on first contact", async () => {
		await expect(requireApprovedSshHostKey({ ssh: endpoint, pinnedHostKeySha256: OLD, approvedHostKeySha256: NEW })).resolves.toBe(NEW);
		expect(ssh.execRemoteCommand).not.toHaveBeenCalled();
		hostPresents(NEW);
		const first = await requireApprovedSshHostKey({ ssh: endpoint }).catch((reason: unknown) => reason);
		expect(first).toMatchObject({ hostKeySha256: NEW, previousHostKeySha256: null });
		expect(isHostKeyReplacement(OLD, NEW)).toBe(true);
		expect(isHostKeyReplacement(OLD, OLD)).toBe(false);
		expect(isHostKeyReplacement(null, NEW)).toBe(false);
	});

	const server = {
		id: "srv_1", teamId: "team_1", origin: "PLATFORM", operatingSystem: "LINUX", host: "203.0.113.7", port: 22, username: "root",
		enabled: true, hostKeySha256: OLD, storageNode: { id: "node_1", driver: "SFTP", host: null, port: null, username: null },
	};

	it("re-verify probes first and writes nothing until that exact fingerprint is confirmed", async () => {
		profile.findServerProfileForSession.mockResolvedValue(server);
		hostPresents(NEW);
		const probe = await reverifyServerHostKey("srv_1", session).catch((reason: unknown) => reason);
		expect(probe).toMatchObject({ name: "SshHostKeyApprovalRequiredError", hostKeySha256: NEW, previousHostKeySha256: OLD });
		// An approval for a key the host does not present is no approval.
		await expect(reverifyServerHostKey("srv_1", session, OLD.replace(/A/g, "C"))).rejects.toBeInstanceOf(SshHostKeyApprovalRequiredError);
		expect(db.server.update).not.toHaveBeenCalled();
		expect(db.storageNode.updateMany).not.toHaveBeenCalled();
		expect(audit.auditUserAction).not.toHaveBeenCalled();
	});

	it("re-verify with the confirmed fingerprint re-pins the server and its bound storage nodes, with a WARNING audit entry", async () => {
		profile.findServerProfileForSession.mockResolvedValue(server);
		db.storageNode.updateMany.mockResolvedValue({ count: 2 });
		hostPresents(NEW);
		await expect(reverifyServerHostKey("srv_1", session, NEW)).resolves.toEqual({
			previousHostKeySha256: OLD, hostKeySha256: NEW, changed: true, storageNodesUpdated: 2,
		});
		// Fenced on the row that was probed: an endpoint edited in between is another host.
		expect(db.server.update).toHaveBeenCalledWith({ where: { id: "srv_1", hostKeySha256: OLD, enabled: true }, data: { hostKeySha256: NEW } });
		expect(db.storageNode.updateMany).toHaveBeenCalledWith({
			where: expect.objectContaining({ serverId: "srv_1", teamId: "team_1" }),
			data: expect.objectContaining({ hostKeySha256: NEW, healthStatus: "UNKNOWN" }),
		});
		expect(audit.auditUserAction).toHaveBeenCalledWith("u_admin", "server.host_key.retrust", {
			serverId: "srv_1", previousHostKeySha256: OLD, hostKeySha256: NEW, storageNodesUpdated: 2, via: "reverify",
		}, "WARNING", "team_1");
	});

	it("reports an unchanged key without writing, and only re-pins nodes that share the probed endpoint", async () => {
		profile.findServerProfileForSession.mockResolvedValue(server);
		hostPresents(OLD);
		await expect(reverifyServerHostKey("srv_1", session, NEW)).resolves.toMatchObject({ changed: false, hostKeySha256: OLD });
		expect(db.server.update).not.toHaveBeenCalled();

		// A node with its own host or port talks to another SSH daemon: the server's pin is not copied onto it.
		expect(boundStorageNodeWhere(server as never, 22)).toEqual({
			serverId: "srv_1", teamId: "team_1",
			AND: [
				{ OR: [{ host: null }, { host: { equals: "203.0.113.7", mode: "insensitive" } }] },
				{ OR: [{ port: 22 }, { port: null }] },
			],
		});
		// Windows pins its OpenSSH endpoint (the SFTP node's port), not the RDP port.
		expect(hostKeyEndpoint({ ...server, operatingSystem: "WINDOWS", port: 3389, storageNode: { driver: "SFTP", port: 2222, username: "files" } } as never))
			.toEqual({ host: "203.0.113.7", port: 2222, username: "files" });
		expect(hostKeyEndpoint({ ...server, operatingSystem: "WINDOWS", storageNode: null } as never)).toBeNull();
		expect(boundStorageNodeWhere({ ...server, operatingSystem: "WINDOWS" } as never, 2222).AND).toEqual([
			expect.anything(), { OR: [{ port: 2222 }] },
		]);
	});
});
