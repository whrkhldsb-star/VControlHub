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
import { acknowledgeInstallReveal, INSTALL_REVEAL_TTL_MS, issueInstallReveal, readInstallReveal } from "@/lib/quick-service/install-reveal";
import { CREDENTIAL_RESET_SLUGS, supportsCredentialReset } from "@/lib/quick-service/credential-reset";
import { regenerateInstallSecrets } from "@/lib/quick-service/install-notice";
import { quickServiceCapability } from "@/lib/quick-service/target-identity";
import { bumpUserSessionEpoch, revokeUserApiTokens } from "@/lib/auth/session";
import { applyTwoFactorCredentials } from "@/lib/auth/two-factor-settings";
import { updateUserSchema, USER_PATCH_ACTIONS } from "@/lib/user/schema";
import { importOptionsSchema } from "@/lib/system/config-schema";
import { safeImportFailureReason } from "@/lib/system/import-failure";
import { ValidationError } from "@/lib/errors";
import {
	annotateControlPlane,
	assertControlPlaneActionAllowed,
	classifyControlPlane,
	ControlPlaneTargetError,
	findAddressedContainer,
	hubSelfIdentity,
} from "@/lib/docker/self-protection";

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

describe("S2-P1-2 · initial quick-service credentials are not lost on the first mishap", () => {
	const binding = { userId: "u_admin", teamId: "team_1", serverId: "srv_1", slug: "minio" };
	const notice = { accessUrl: "http://203.0.113.7:9000", credentials: [{ label: "Initial password", value: "s3cret-value" }], notes: [] };
	const stored = (ageMs: number) => ({ value: `sealed:${JSON.stringify({ containerId: "c_new", notice })}`, updatedAt: new Date(Date.now() - ageMs) });

	beforeEach(() => {
		ownerSession.mockResolvedValue({ userId: "u_admin", roles: ["admin"] });
		db.quickService.findFirst.mockResolvedValue({ containerId: "c_new" });
	});

	it("keeps the details for 24 hours and stores them sealed", async () => {
		expect(INSTALL_REVEAL_TTL_MS).toBe(24 * 60 * 60_000);
		const ref = await issueInstallReveal(binding, "c_new", notice);
		expect(ref).toMatch(/^[0-9a-f-]{36}$/);
		const row = db.setting.create.mock.calls[0]![0].data as { key: string; value: string };
		expect(row.key).toMatch(/^quick-service\.reveal\.[0-9a-f]{64}$/);
		expect(row.value.startsWith("sealed:")).toBe(true);
	});

	it("can be read again and again: reading deletes nothing", async () => {
		db.setting.findUnique.mockResolvedValue(stored(23 * 60 * 60_000));
		const first = await readInstallReveal("ref", binding, session);
		const second = await readInstallReveal("ref", binding, session);
		expect(first.notice).toEqual(notice);
		expect(second.notice).toEqual(notice);
		// About an hour left of the 24.
		expect(first.expiresAt.getTime() - Date.now()).toBeGreaterThan(55 * 60_000);
		expect(first.expiresAt.getTime() - Date.now()).toBeLessThan(65 * 60_000);
		expect(db.setting.deleteMany).not.toHaveBeenCalled();
	});

	it("is deleted only by the operator's acknowledgement, and then is gone", async () => {
		db.setting.findUnique.mockResolvedValue(stored(60_000));
		db.setting.deleteMany.mockResolvedValue({ count: 1 });
		await expect(acknowledgeInstallReveal("ref", binding, session)).resolves.toBeUndefined();
		expect(db.setting.deleteMany).toHaveBeenCalledTimes(1);
		db.setting.findUnique.mockResolvedValue(null);
		await expect(readInstallReveal("ref", binding, session)).rejects.toMatchObject({ status: 404 });
	});

	it("still refuses an expired reveal, another operator and a replaced container", async () => {
		db.setting.findUnique.mockResolvedValue(stored(INSTALL_REVEAL_TTL_MS + 1_000));
		await expect(readInstallReveal("ref", binding, session)).rejects.toMatchObject({ status: 404 });
		db.setting.findUnique.mockResolvedValue(stored(60_000));
		ownerSession.mockResolvedValue({ userId: "u_other", roles: ["admin"] });
		await expect(readInstallReveal("ref", binding, session)).rejects.toMatchObject({ status: 404 });
		ownerSession.mockResolvedValue({ userId: "u_admin", roles: ["admin"] });
		db.quickService.findFirst.mockResolvedValue({ containerId: "c_replaced" });
		await expect(readInstallReveal("ref", binding, session)).rejects.toMatchObject({ status: 404 });
	});

	it("offers a credential reset only where a new container changes the password", () => {
		const template = (slug: string, envJson: Record<string, string> = {}) =>
			({ slug, name: slug, category: "x", icon: "", description: "", image: "img", defaultPort: 9000, path: "/", envJson, volumesJson: [] }) as never;
		expect(CREDENTIAL_RESET_SLUGS).toEqual(["alist", "minio", "code-server", "n8n", "pihole"]);
		expect(quickServiceCapability.reset_credentials).toBe("manage");

		const minio = regenerateInstallSecrets(template("minio", { MINIO_ROOT_USER: "minioadmin", MINIO_ROOT_PASSWORD: "old-password" }))!;
		const fresh = minio.template.envJson.MINIO_ROOT_PASSWORD!;
		expect(fresh).not.toBe("old-password");
		expect(fresh.length).toBeGreaterThanOrEqual(16);
		expect(minio.credentials).toEqual([{ label: "Account", value: "minioadmin" }, { label: "Initial password", value: fresh }]);

		const alist = regenerateInstallSecrets(template("alist"))!;
		expect((alist.template as { initialPassword?: string }).initialPassword).toEqual(expect.any(String));

		// PhotoPrism and Halo read the password on first initialisation only: a reset would report one that does not work.
		for (const slug of ["photoprism", "halo", "nextcloud"]) {
			expect(supportsCredentialReset(slug)).toBe(false);
			expect(regenerateInstallSecrets(template(slug, { PHOTOPRISM_ADMIN_PASSWORD: "kept" }))).toBeNull();
		}
	});
});

describe("S2-P1-4 · an administrator can reset a locked-out account's two-factor", () => {
	it("accepts reset_2fa without a password, alongside the existing actions", () => {
		expect(USER_PATCH_ACTIONS).toContain("reset_2fa");
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_2fa" }).success).toBe(true);
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_password" }).success).toBe(false);
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_everything" }).success).toBe(false);
	});
});

describe("S5-P1-1 · API tokens are not revoked without a word", () => {
	const verified = { passwordHash: "hash", sessionEpoch: 4, twoFactorEnabled: true, twoFactorSecret: "sealed" };

	it("regenerating recovery codes leaves the account's API tokens alone", async () => {
		db.user.updateMany.mockResolvedValue({ count: 1 });
		const outcome = await applyTwoFactorCredentials(session, verified, { twoFactorRecoveryCodes: ["h1"] }, db as never, { revokeApiTokens: false });
		expect(outcome.revokedApiTokens).toBe(0);
		expect(db.apiToken.updateMany).not.toHaveBeenCalled();
		// Other sessions are still retired with the change.
		expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sessionEpoch: { increment: 1 } }) }));
	});

	it("turning the second factor off revokes them and says how many", async () => {
		db.user.updateMany.mockResolvedValue({ count: 1 });
		db.apiToken.updateMany.mockResolvedValue({ count: 3 });
		const outcome = await applyTwoFactorCredentials(session, verified, { twoFactorEnabled: false, twoFactorSecret: null }, db as never);
		expect(outcome.revokedApiTokens).toBe(3);
		expect(db.apiToken.updateMany).toHaveBeenCalledWith({ where: { createdBy: "u_admin", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
	});

	it("signing out everywhere reports the number of tokens it revoked", async () => {
		db.apiToken.updateMany.mockResolvedValue({ count: 2 });
		await expect(bumpUserSessionEpoch("u_admin")).resolves.toEqual({ revokedApiTokens: 2 });
		expect(db.user.update).toHaveBeenCalledWith({ where: { id: "u_admin" }, data: { sessionEpoch: { increment: 1 } } });
		// A driver that reports no count is not a crash.
		db.apiToken.updateMany.mockResolvedValue(undefined);
		await expect(revokeUserApiTokens(db as never, "u_admin")).resolves.toBe(0);
	});
});

describe("S5-P1-3 · a config import is safe by default and says why it failed", () => {
	it("does not overwrite existing records unless the caller asks for it", () => {
		expect(importOptionsSchema.parse({})).toMatchObject({ overwriteExisting: false, dryRun: false });
		expect(importOptionsSchema.parse({ overwriteExisting: true }).overwriteExisting).toBe(true);
	});

	it("passes on a typed error's sentence and nothing from a database error", () => {
		expect(safeImportFailureReason(new ValidationError("Customers referenced by the file do not exist: team_x"))).toBe("Customers referenced by the file do not exist: team_x");
		expect(safeImportFailureReason(new Error('duplicate key value violates unique constraint "users_username_key"'))).toBeUndefined();
		expect(safeImportFailureReason(Object.assign(new Error("Invalid `prisma.user.create()` invocation"), { code: "P2002" }))).toBeUndefined();
		expect(safeImportFailureReason("boom")).toBeUndefined();
		expect(safeImportFailureReason(new ValidationError("x".repeat(900)))).toHaveLength(500);
	});
});

describe("S5-P1-4 · the hub host's own containers are recognised and protected", () => {
	const SELF_ID = "0123456789ab" + "c".repeat(52);
	const identity = { hostname: "0123456789ab", composeProject: null, databaseHost: "postgres" };
	const containers: Array<{ Id: string; Names: string[]; Labels: Record<string, string> }> = [
		{ Id: SELF_ID, Names: ["/vcontrolhub-app-1"], Labels: { "com.docker.compose.project": "vcontrolhub" } },
		{ Id: "db" + "0".repeat(62), Names: ["/vcontrolhub-postgres-1"], Labels: { "com.docker.compose.project": "vcontrolhub" } },
		{ Id: "pg" + "1".repeat(62), Names: ["/postgres"], Labels: {} },
		{ Id: "aa" + "2".repeat(62), Names: ["/customer-nginx"], Labels: { "com.docker.compose.project": "shop" } },
	];
	const [self, database, namedDatabase, customer] = containers as [typeof containers[0], typeof containers[0], typeof containers[0], typeof containers[0]];

	it("finds the container this process runs in, its Compose project and the database host", () => {
		const roles = classifyControlPlane(containers, identity);
		expect(roles.get(self.Id)).toBe("self");
		expect(roles.get(database.Id)).toBe("member");
		expect(roles.get(namedDatabase.Id)).toBe("member");
		expect(roles.has(customer.Id)).toBe(false);
		expect(annotateControlPlane(containers, identity).map((container) => container.VchControlPlane)).toEqual(["self", "member", "member", undefined]);
		// Not running in a container (bare-metal install): nothing is marked.
		expect(classifyControlPlane(containers, { hostname: "build-host", composeProject: null, databaseHost: null }).size).toBe(0);
	});

	it("reads its identity from the environment", () => {
		expect(hubSelfIdentity({ HOSTNAME: "0123456789AB", DATABASE_URL: "postgresql://u:p@postgres:5432/vch", VCONTROLHUB_COMPOSE_PROJECT: " hub " } as never))
			.toEqual({ hostname: "0123456789ab", composeProject: "hub", databaseHost: "postgres" });
		// A loopback database names no container.
		expect(hubSelfIdentity({ HOSTNAME: "h", DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/vch" } as never).databaseHost).toBeNull();
	});

	it("refuses to stop or remove itself, whatever the confirmation", () => {
		for (const action of ["stop", "remove", "down"] as const) {
			const refusal = (() => {
				try { assertControlPlaneActionAllowed({ containers, targets: [self], action, confirmSelfTarget: true, identity }); } catch (error) { return error; }
				return null;
			})();
			expect(refusal).toBeInstanceOf(ControlPlaneTargetError);
			expect(refusal).toMatchObject({ status: 409, requiresConfirmation: false, details: { selfTarget: true, requiresConfirmation: false, action } });
		}
	});

	it("needs the typed confirmation for everything else on the control plane", () => {
		const attempt = (target: typeof self, action: "stop" | "restart" | "remove" | "up", confirmSelfTarget?: boolean) =>
			() => assertControlPlaneActionAllowed({ containers, targets: [target], action, confirmSelfTarget, identity });
		expect(attempt(self, "restart")).toThrow(ControlPlaneTargetError);
		expect(attempt(database, "stop")).toThrow(ControlPlaneTargetError);
		expect(attempt(namedDatabase, "remove")).toThrow(ControlPlaneTargetError);
		try { attempt(database, "stop")(); } catch (error) { expect(error).toMatchObject({ requiresConfirmation: true, details: { containers: ["vcontrolhub-postgres-1"] } }); }
		expect(attempt(self, "restart", true)).not.toThrow();
		expect(attempt(database, "stop", true)).not.toThrow();
		// Everyone else's containers are untouched by the guard.
		expect(attempt(customer, "stop")).not.toThrow();
		expect(attempt(customer, "remove")).not.toThrow();
	});

	it("resolves a request's container by id, id prefix or name", () => {
		expect(findAddressedContainer(containers, SELF_ID)).toBe(self);
		expect(findAddressedContainer(containers, "0123456789ab")).toBe(self);
		expect(findAddressedContainer(containers, "/customer-nginx")).toBe(customer);
		expect(findAddressedContainer(containers, "postgres")).toBe(namedDatabase);
		expect(findAddressedContainer(containers, "missing")).toBeUndefined();
	});
});
