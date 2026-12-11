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

const { db, ownerSession } = vi.hoisted(() => {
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
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: ownerSession }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: () => true }));
vi.mock("@/lib/crypto/service", () => ({ encrypt: (value: string) => `sealed:${value}`, decrypt: (value: string) => value.replace(/^sealed:/, "") }));
vi.mock("@/lib/auth/session", async (original) => ({
	...await original<typeof import("@/lib/auth/session")>(),
	assertSessionCredentialBinding: vi.fn(),
	captureSessionCredentialBinding: vi.fn(() => ({ passwordFingerprint: "bound", sessionEpoch: 5 })),
}));
import { acknowledgeInstallReveal, INSTALL_REVEAL_TTL_MS, issueInstallReveal, readInstallReveal } from "@/lib/quick-service/install-reveal";
import { CREDENTIAL_RESET_SLUGS, supportsCredentialReset } from "@/lib/quick-service/credential-reset";
import { regenerateInstallSecrets } from "@/lib/quick-service/install-notice";
import { quickServiceCapability } from "@/lib/quick-service/target-identity";
const session = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: "team_1" } as unknown as SessionPayload;

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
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
