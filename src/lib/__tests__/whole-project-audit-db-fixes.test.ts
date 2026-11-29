import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	userFindUnique: vi.fn(),
	userUpdateMany: vi.fn(),
	userUpdate: vi.fn(),
	apiTokenUpdateMany: vi.fn(),
	teamMemberDeleteMany: vi.fn(),
	userServerAccessDeleteMany: vi.fn(),
	userStorageAccessDeleteMany: vi.fn(),
	shareLinkFindUnique: vi.fn(),
	shareLinkUpdateMany: vi.fn(),
	teamCount: vi.fn(),
	userStorageAccessCount: vi.fn(),
	resolveOutboundAddresses: vi.fn(),
	verifyPassword: vi.fn(),
	hashPassword: vi.fn(),
	validatePasswordPolicy: vi.fn(),
	auditUserAction: vi.fn(),
	bumpUserSessionEpoch: vi.fn(),
	getApiSession: vi.fn(),
	assertSessionCredentialBinding: vi.fn(),
	captureSessionCredentialBinding: vi.fn(() => ({ fingerprint: "fp", epoch: 1 })),
	verifiedSessionExpiresAt: vi.fn(() => Date.now() + 60_000),
	lockManagedAccount: vi.fn(),
	withAccountTransaction: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
	prisma: {
		user: {
			findUnique: mocks.userFindUnique,
			updateMany: mocks.userUpdateMany,
			update: mocks.userUpdate,
		},
		apiToken: { updateMany: mocks.apiTokenUpdateMany },
		shareLink: {
			findUnique: mocks.shareLinkFindUnique,
			updateMany: mocks.shareLinkUpdateMany,
		},
		team: { count: mocks.teamCount },
		fileEntry: { findFirst: vi.fn(async () => null) },
		userStorageAccess: { count: mocks.userStorageAccessCount },
		$transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				shareLink: { findUnique: mocks.shareLinkFindUnique, updateMany: mocks.shareLinkUpdateMany },
				user: { updateMany: mocks.userUpdateMany, update: mocks.userUpdate },
				apiToken: { updateMany: mocks.apiTokenUpdateMany },
				teamMember: { deleteMany: mocks.teamMemberDeleteMany },
				userServerAccess: { deleteMany: mocks.userServerAccessDeleteMany },
				userStorageAccess: { deleteMany: mocks.userStorageAccessDeleteMany },
			}),
		),
	},
}));

vi.mock("@/lib/security/outbound-dns", () => ({
	resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));

vi.mock("@/lib/audit/service", () => ({
	auditUserAction: mocks.auditUserAction,
	auditSystemAction: vi.fn(),
}));

vi.mock("@/lib/auth/password", () => ({
	verifyPassword: mocks.verifyPassword,
	hashPassword: mocks.hashPassword,
}));

vi.mock("@/lib/auth/password-policy", () => ({
	validatePasswordPolicy: mocks.validatePasswordPolicy,
}));

vi.mock("@/lib/auth/session", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/auth/session")>();
	return {
		...actual,
		assertSessionCredentialBinding: mocks.assertSessionCredentialBinding,
		captureSessionCredentialBinding: mocks.captureSessionCredentialBinding,
		verifiedSessionExpiresAt: mocks.verifiedSessionExpiresAt,
	};
});

vi.mock("@/lib/user/row-lock", () => ({
	lockManagedAccount: mocks.lockManagedAccount,
	lockUserRow: vi.fn(),
}));

vi.mock("@/lib/user/admin-invariant", () => ({
	withAccountTransaction: mocks.withAccountTransaction,
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { ForbiddenError, NotFoundError } from "@/lib/errors";
import { assertServerHostAllowedForSession } from "@/lib/server/service-internals";
import { authorizeShareDownload } from "@/lib/share-link/service";
import { removeTeamMember } from "@/lib/team/service";
import { changePassword } from "@/lib/auth/service";
import { bumpUserSessionEpoch } from "@/lib/auth/session";
import { updateTwoFactorCredentials } from "@/lib/auth/two-factor-settings";

const fakeT = ((key: string) => key) as never;

describe("P1-2, P2-2, P2-3: DB & DNS security regression tests", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.teamCount.mockResolvedValue(0);
		mocks.userStorageAccessCount.mockResolvedValue(0);
		mocks.apiTokenUpdateMany.mockResolvedValue({ count: 2 });
		mocks.shareLinkUpdateMany.mockResolvedValue({ count: 1 });
		mocks.userUpdateMany.mockResolvedValue({ count: 1 });
		mocks.userUpdate.mockResolvedValue({});
		mocks.teamMemberDeleteMany.mockResolvedValue({ count: 1 });
		mocks.userServerAccessDeleteMany.mockResolvedValue({ count: 0 });
		mocks.userStorageAccessDeleteMany.mockResolvedValue({ count: 0 });
		mocks.withAccountTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
			fn({
				teamMember: { deleteMany: mocks.teamMemberDeleteMany },
				userServerAccess: { deleteMany: mocks.userServerAccessDeleteMany },
				userStorageAccess: { deleteMany: mocks.userStorageAccessDeleteMany },
				shareLink: { updateMany: mocks.shareLinkUpdateMany },
				user: { update: mocks.userUpdate },
			}),
		);
	});

	it("P1-2: revokes customer share links created by a removed member even when the user has zero Role rows", async () => {
		// Active share created by a customer member (roles: [], teamMembership now null after removal)
		mocks.shareLinkFindUnique.mockResolvedValue({
			id: "sh_1",
			tokenHash: "hash",
			createdBy: "cust_user_1",
			teamId: "team_1",
			storageNodeId: "node_1",
			path: "report.pdf",
			revokedAt: null,
			expiresAt: null,
			passwordHash: null,
			maxDownloads: null,
			downloadCount: 0,
			agentRootIdentity: null,
			storageNode: {
				id: "node_1",
				teamId: "team_1",
				driver: "LOCAL",
				basePath: "/srv/team_1",
				server: null,
			},
		});
		mocks.userFindUnique.mockResolvedValue({
			status: "ACTIVE",
			roles: [], // Customer accounts carry no platform Role rows
			teamMembership: null, // Member was removed from the customer
		});

		await expect(authorizeShareDownload("raw-token", undefined)).rejects.toBeInstanceOf(NotFoundError);
	});

	it("P1-2: removeTeamMember revokes active share links created by the removed member in that team", async () => {
		await removeTeamMember("team_1", "cust_user_1", {
			userId: "admin_1",
			username: "admin",
			roles: ["admin"],
			mustChangePassword: false,
			currentTeamId: null,
		});

		expect(mocks.shareLinkUpdateMany).toHaveBeenCalledWith({
			where: { createdBy: "cust_user_1", teamId: "team_1", revokedAt: null },
			data: { revokedAt: expect.any(Date) },
		});
	});

	it("P2-2: blocks customer server hosts targeting loopback variants, RFC1918, metadata, or DNS-resolved internal IPs", async () => {
		const customer = { roles: [] as never[] };
		const admin = { roles: ["admin"] as never[] };

		for (const blockedLiteral of [
			"127.0.0.2",
			"::ffff:7f00:1",
			"::7f00:1",
			"10.0.0.5",
			"172.16.0.10",
			"192.168.1.50",
			"169.254.169.254",
			"fd00:ec2::254",
			"db.internal",
			"nas.local",
		]) {
			await expect(
				assertServerHostAllowedForSession(blockedLiteral, customer, fakeT),
				blockedLiteral,
			).rejects.toBeInstanceOf(ForbiddenError);
		}

		// DNS rebinding / split-horizon hostname resolving to loopback or private IP
		mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
		await expect(
			assertServerHostAllowedForSession("localtest.me", customer, fakeT),
		).rejects.toBeInstanceOf(ForbiddenError);

		mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "10.0.0.9", family: 4 }]);
		await expect(
			assertServerHostAllowedForSession("priv.example.com", customer, fakeT),
		).rejects.toBeInstanceOf(ForbiddenError);

		// Public IP / public DNS resolves fine for customer
		mocks.resolveOutboundAddresses.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
		await expect(assertServerHostAllowedForSession("vps.example.com", customer, fakeT)).resolves.toBeUndefined();

		// Platform admin may still manage local and RFC1918 hosts
		await expect(assertServerHostAllowedForSession("127.0.0.1", admin, fakeT)).resolves.toBeUndefined();
		await expect(assertServerHostAllowedForSession("10.0.0.5", admin, fakeT)).resolves.toBeUndefined();
	});

	it("P2-3: revokes active API tokens on password change and 2FA credential updates", async () => {
		const session = {
			userId: "user_1",
			username: "alice",
			roles: ["admin"] as never[],
			mustChangePassword: false,
			currentTeamId: null,
		};

		mocks.userFindUnique.mockResolvedValueOnce({
			id: "user_1",
			passwordHash: "old_hash",
			sessionEpoch: 0,
			mustChangePassword: false,
		});
		mocks.verifyPassword.mockResolvedValueOnce(true);
		mocks.validatePasswordPolicy.mockResolvedValueOnce(null);
		mocks.hashPassword.mockResolvedValueOnce("new_hash");

		const pwRes = await changePassword(
			{
				currentPassword: "OldPassword1!",
				newPassword: "NewPassword2!",
				confirmPassword: "NewPassword2!",
			},
			session,
		);
		expect(pwRes.success).toBe(true);
		expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
			where: { createdBy: "user_1", revokedAt: null },
			data: { revokedAt: expect.any(Date) },
		});

		mocks.apiTokenUpdateMany.mockClear();
		await updateTwoFactorCredentials(
			session,
			{ passwordHash: "new_hash", sessionEpoch: 1, twoFactorEnabled: false, twoFactorSecret: null },
			{ twoFactorEnabled: true, twoFactorSecret: "sealed" },
		);
		expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
			where: { createdBy: "user_1", revokedAt: null },
			data: { revokedAt: expect.any(Date) },
		});

		mocks.apiTokenUpdateMany.mockClear();
		await bumpUserSessionEpoch("user_1");
		expect(mocks.apiTokenUpdateMany).toHaveBeenCalledWith({
			where: { createdBy: "user_1", revokedAt: null },
			data: { revokedAt: expect.any(Date) },
		});
	});
});
