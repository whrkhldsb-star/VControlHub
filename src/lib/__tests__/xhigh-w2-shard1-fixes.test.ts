/**
 * Wave A / W2 shard 1 regressions: auth, RBAC, audit, tenant boundaries,
 * WebSocket sign-out and the system configuration import/export.
 *
 * One block per finding (F1–F13). The database is an in-memory stand-in; the
 * code under test is the real module everywhere a finding lives.
 */
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const db = {
		$transaction: vi.fn(),
		$queryRaw: vi.fn(),
		$executeRaw: vi.fn(),
		user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), createMany: vi.fn(), update: vi.fn() },
		revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
		role: { findUnique: vi.fn() },
		team: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
		teamMember: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), update: vi.fn() },
		identityTemplate: { findMany: vi.fn() },
		userServerAccess: { deleteMany: vi.fn() },
		userStorageAccess: { deleteMany: vi.fn(), findMany: vi.fn() },
		userRole: { upsert: vi.fn(), deleteMany: vi.fn() },
		shareLink: { updateMany: vi.fn() },
		snippet: { create: vi.fn(), findMany: vi.fn() },
		commandRequest: { findFirst: vi.fn(), findMany: vi.fn() },
		server: { findMany: vi.fn() },
		aiHostedAction: { findFirst: vi.fn() },
		aiMessage: { findMany: vi.fn() },
		auditLog: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
		deploymentRun: { findMany: vi.fn() },
		deploymentRollbackRun: { findMany: vi.fn() },
		ticket: { findMany: vi.fn() },
		storageNode: { findFirst: vi.fn(), findMany: vi.fn() },
		fileEntry: { findFirst: vi.fn() },
		setting: { findMany: vi.fn(), findUnique: vi.fn() },
		apiToken: { create: vi.fn(), updateMany: vi.fn() },
	};
	return {
		db,
		revoked: new Map<string, { sid: string; userId: string; expiresAt: Date }>(),
		publish: vi.fn(),
		getApiSession: vi.fn(),
		session: { current: null as unknown },
		previewImport: vi.fn(),
		executeImport: vi.fn(),
		createCommandRequest: vi.fn(),
		fetchTargetOutputTails: vi.fn(),
		csrfFetch: vi.fn(),
		apiPost: vi.fn(),
	};
});

vi.mock("@/lib/db", () => ({ prisma: h.db, isUniqueViolation: () => false }));
vi.mock("@/lib/ws/notification-bus", () => ({ getNotificationBus: () => ({ publish: h.publish }) }));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: h.getApiSession }));
vi.mock("@/lib/http/api-guard", () => ({
	withApiRoute: async (request: Request, _options: unknown, handler: (ctx: { session: unknown; body: unknown }) => Promise<Response>) => {
		try {
			const body = await request.clone().json().catch(() => undefined);
			return await handler({ session: h.session.current, body });
		} catch (error) {
			const status = (error as { status?: number }).status ?? 500;
			return new Response(JSON.stringify({ error: (error as Error).message, kind: (error as Error).name }), { status });
		}
	},
}));
vi.mock("@/lib/system/import-service", () => ({ previewImport: h.previewImport, executeImport: h.executeImport }));
vi.mock("@/lib/command/service", () => ({
	createCommandRequest: h.createCommandRequest,
	cancelCommandRequest: vi.fn(),
	listCommandRequestPage: vi.fn(),
}));
vi.mock("@/lib/command/target-output", () => ({ COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000, fetchTargetOutputTails: h.fetchTargetOutputTails }));
vi.mock("@/lib/command/visibility", async (original) => ({
	...(await original<typeof import("@/lib/command/visibility")>()),
	withVisibleCommandLogs: async (rows: unknown[]) => rows,
}));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: h.csrfFetch }));
vi.mock("@/lib/http/api-client", async (original) => ({
	...(await original<typeof import("@/lib/http/api-client")>()),
	api: { post: h.apiPost },
}));

import { handleLocalStorageGet } from "@/app/api/storage/local/route-get";
import { POST as signOutRoute } from "@/app/api/auth/signout/route";
import { POST as submitCommand } from "@/app/api/commands/route";
import { POST as importRoute } from "@/app/api/system/import/route";
import { DirectCommandComposer } from "@/app/commands/direct-command-composer";
import { SignOutButton } from "@/components/sign-out-button";
import { createApiToken } from "@/lib/api-token/service";
import { getAuditEvidenceChain } from "@/lib/audit/chain-service";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { listAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import {
	createPending2faToken,
	createSessionToken,
	getPending2faCookieName,
	getSessionCookieName,
	reissueSessionForTeam,
	revokePending2faToken,
	revokeSessionToken,
	verifyPending2faToken,
	verifySessionToken,
	type SessionPayload,
} from "@/lib/auth/session";
import { isTurnstileSecretRejected, turnstileConfigRejected } from "@/lib/auth/turnstile-preflight";
import { createTwoFactorRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { openTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { canPassSecondFactor, twoFactorSeedUsable, usableRecoveryCodeCount } from "@/lib/auth/two-factor-usability";
import { encrypt } from "@/lib/crypto/service";
import { AuthError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import { ApiError } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { createSnippet } from "@/lib/snippet/service";
import { assertStorageAccess, getStorageAccessCapabilities } from "@/lib/storage/access-control";
import { listStorageNodes } from "@/lib/storage/service-nodes";
import type { ExportFile } from "@/lib/system/config-schema";
import { exportSnippets, teamSnippetIdPrefix } from "@/lib/system/export-collectors";
import { assertImportActor } from "@/lib/system/import-actor";
import { assertImportedTurnstileAccepted, plannedTurnstileSettings } from "@/lib/system/import-executors-config";
import { assertImportHasActiveAdmin, importUsers, isUsableAdministrator, projectImportedLogin } from "@/lib/system/import-executors-rbac";
import { importTeamMembers } from "@/lib/system/import-executors-tenancy";
import { previewKeepsUsableAdministrator } from "@/lib/system/import-preview-admins";
import { applyCustomerMembership } from "@/lib/team/service";
import { setAccountType } from "@/lib/user/account-type";
import { deliverSessionSignout, onSessionSignout, SESSION_SIGNOUT_MESSAGE_TYPE, sessionTokenHash } from "@/lib/ws/session-signout";

type Row = Record<string, unknown>;
type UserRow = {
	id: string; username: string; status: string; mustChangePassword: boolean; passwordHash: string; sessionEpoch: number;
	roles: Array<{ role: { key: string } }>;
	teamMembership: { teamId: string; team: { deletedAt: Date | null }; identityTemplate: { permissions: string[] } } | null;
};

const sql = (strings: TemplateStringsArray) => strings.join("?").replace(/\s+/g, " ").trim();

function customerRow(over: Partial<UserRow> = {}): UserRow {
	return {
		id: "u_1", username: "alice", status: "ACTIVE", mustChangePassword: false, passwordHash: "$2b$10$fixture-hash", sessionEpoch: 0,
		roles: [],
		teamMembership: { teamId: "team_a", team: { deletedAt: null }, identityTemplate: { permissions: ["api-token:manage", "health:read"] } },
		...over,
	};
}

function adminRow(over: Partial<UserRow> = {}): UserRow {
	return customerRow({ id: "u_admin", username: "admin", roles: [{ role: { key: "admin" } }], teamMembership: null, ...over });
}

/** A sign-in of `row` and the session `verifySessionToken` derives from it, as a route sees it. */
async function signIn(row: UserRow, payload: Partial<SessionPayload> = {}) {
	h.db.user.findUnique.mockResolvedValue(row);
	const cookie = await createSessionToken({
		userId: row.id, username: row.username, roles: row.roles.map(({ role }) => role.key) as SessionPayload["roles"],
		mustChangePassword: row.mustChangePassword, currentTeamId: row.teamMembership?.teamId ?? null, ...payload,
	});
	h.db.$queryRaw.mockImplementation(async (parts: TemplateStringsArray, inputs: string) => {
		if (!sql(parts).includes('AS "roleKeys"')) return [];
		return (JSON.parse(inputs) as [string, string | null, string][]).map(([, selected, sid]) => ({ ...row, roleKeys: row.roles.map(({ role }) => role.key),
			memberTeamId: row.teamMembership?.teamId ?? null, selectedTeamId: selected, identityPermissions: row.teamMembership?.identityTemplate.permissions ?? null, revoked: h.revoked.has(sid) }));
	});
	return { cookie, session: await verifySessionToken(cookie) };
}

/** What another instance (another ENCRYPTION_KEY) stores: lib/crypto's envelope. */
function sealedElsewhere(plaintext: string) {
	const salt = randomBytes(16);
	const iv = randomBytes(16);
	const cipher = createCipheriv("aes-256-gcm", scryptSync("another instance's key", salt, 32), iv);
	const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	return [salt, iv, cipher.getAuthTag(), data].map((part) => part.toString("base64")).join(":");
}

beforeEach(() => {
	vi.resetAllMocks();
	h.revoked.clear();
	h.session.current = null;
	h.db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(h.db) : Promise.all(arg as unknown[])));
	h.db.$queryRaw.mockResolvedValue([]);
	h.db.revokedSession.findUnique.mockImplementation(async ({ where }: { where: { sid: string } }) => (h.revoked.has(where.sid) ? { sid: where.sid } : null));
	h.db.revokedSession.createMany.mockImplementation(async ({ data }: { data: Array<{ sid: string; userId: string; expiresAt: Date }> }) => {
		let count = 0;
		for (const row of data) {
			if (h.revoked.has(row.sid)) continue;
			h.revoked.set(row.sid, row);
			count += 1;
		}
		return { count };
	});
	h.db.shareLink.updateMany.mockResolvedValue({ count: 0 });
	h.db.auditLog.create.mockResolvedValue({});
	for (const delegate of [h.db.server, h.db.aiMessage, h.db.auditLog, h.db.deploymentRun, h.db.deploymentRollbackRun, h.db.ticket,
		h.db.storageNode, h.db.snippet, h.db.commandRequest, h.db.setting, h.db.team, h.db.userStorageAccess]) {
		delegate.findMany.mockResolvedValue([]);
	}
	h.fetchTargetOutputTails.mockResolvedValue(new Map());
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F1 — a revoked administrator cannot commit a global import", () => {
	const lockedActor = (row: UserRow) => [{ status: row.status, passwordHash: row.passwordHash, sessionEpoch: row.sessionEpoch, mustChangePassword: row.mustChangePassword }];
	function actorQuery(rows: Row[]) {
		h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => (sql(strings).includes('JOIN "UserRole" ur') ? rows : []));
	}

	it("re-proves the actor under its user row and role locks, then the cookie itself", async () => {
		const row = adminRow();
		const { session } = await signIn(row, { currentTeamId: null });
		actorQuery(lockedActor(row));
		await expect(assertImportActor(h.db as never, session)).resolves.toBeUndefined();
		const lock = h.db.$queryRaw.mock.calls.map(([strings]) => sql(strings)).find((query) => query.includes("FOR UPDATE OF u"));
		expect(lock).toMatch(/r\.key = 'admin'/);
		expect(lock).toMatch(/FOR SHARE OF ur, r/);
		expect(h.db.revokedSession.findUnique).toHaveBeenCalled();
	});

	it.each([
		["the admin role was revoked", () => [], ForbiddenError],
		["the account was disabled", (row: UserRow) => lockedActor({ ...row, status: "DISABLED" }), AuthError],
		["the password was reset", (row: UserRow) => lockedActor({ ...row, passwordHash: "replacement" }), AuthError],
		["every session was signed out", (row: UserRow) => lockedActor({ ...row, sessionEpoch: 7 }), AuthError],
		["a password change was forced", (row: UserRow) => lockedActor({ ...row, mustChangePassword: true }), AuthError],
	] as const)("refuses the import once %s", async (_name, rows, error) => {
		const row = adminRow();
		const { session } = await signIn(row, { currentTeamId: null });
		actorQuery(rows(row));
		await expect(assertImportActor(h.db as never, session)).rejects.toBeInstanceOf(error);
	});

	it("refuses a cookie signed out on its device, or expired, while the import waited", async () => {
		const row = adminRow();
		const { cookie, session } = await signIn(row, { currentTeamId: null });
		actorQuery(lockedActor(row));
		await revokeSessionToken(cookie, row.id);
		await expect(assertImportActor(h.db as never, session)).rejects.toBeInstanceOf(AuthError);

		const other = await signIn(row, { currentTeamId: null });
		actorQuery(lockedActor(row));
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60 * 1000);
		await expect(assertImportActor(h.db as never, other.session)).rejects.toBeInstanceOf(AuthError);
	});

	it("refuses an import without a verified actor at all", async () => {
		await expect(assertImportActor(h.db as never, undefined)).rejects.toBeInstanceOf(ForbiddenError);
		expect(h.db.$queryRaw).not.toHaveBeenCalled();
	});

	it("the route hands its verified session to the executor and answers a rejected actor as such", async () => {
		const actor = { userId: "u_admin", username: "admin", roles: ["admin"], mustChangePassword: false, currentTeamId: null };
		h.session.current = actor;
		const request = () => new Request("http://hub.test/api/system/import", {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ dryRun: false, file: { schemaVersion: 1, sourceDomain: "a", tables: {} } }),
		});
		h.executeImport.mockResolvedValueOnce({ created: 1, updated: 0, skipped: 0, errors: [] });
		expect((await importRoute(request())).status).toBe(200);
		expect(h.executeImport.mock.calls[0]![2]).toBe(actor);

		h.executeImport.mockRejectedValueOnce(new ForbiddenError("platform only"));
		expect((await importRoute(request())).status).toBe(403);
		h.executeImport.mockRejectedValueOnce(new AuthError("signed out"));
		expect((await importRoute(request())).status).toBe(401);
		// Nothing was imported: no import audit was written for either.
		expect(h.db.auditLog.create.mock.calls.filter(([args]) => (args as { data: { action: string } }).data.action === "system.import")).toHaveLength(1);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F2 — a customer export carries only that customer's snippets", () => {
	const snippet = (id: string, over: Row = {}) => ({
		id, title: id, description: null, language: "text", osDialect: "ANY", content: "echo " + id, tags: [], isPrivate: true,
		createdBy: "u_mover", createdAt: new Date("2026-11-01T00:00:00Z"), ...over,
	});

	it("records the owning customer in the snippet id and exports by it", async () => {
		h.db.snippet.create.mockImplementation(async ({ data }: { data: Row }) => ({ ...data, createdAt: new Date() }));
		const created = await createSnippet({ title: "Private", content: "secret notes", isPrivate: true }, { userId: "u_mover", currentTeamId: "team_a", platformAdmin: false });
		expect(String(created.id).startsWith(teamSnippetIdPrefix("team_a"))).toBe(true);
	});

	it("leaves another customer's private snippet behind when its author moved here", async () => {
		// u_mover wrote a private snippet in team_a, then was transferred to team_b.
		const rows = [
			snippet(teamSnippetIdPrefix("team_a") + "private-in-a"),
			snippet(teamSnippetIdPrefix("team_b") + "written-in-b"),
			snippet("clegacycuid000000000000"), // legacy: no provable customer
			snippet("sn-platform-shared", { isPrivate: false }),
		];
		const findMany = vi.fn(async ({ where, skip }: { where: { id?: { startsWith: string } }; skip?: number }) =>
			skip ? [] : rows.filter((row) => !where.id || row.id.startsWith(where.id.startsWith)));
		const exported = await exportSnippets("team", "team_b", { snippet: { findMany } } as never);
		expect(exported.map((row) => row.id)).toEqual([teamSnippetIdPrefix("team_b") + "written-in-b"]);
		expect(JSON.stringify(findMany.mock.calls)).not.toContain("createdBy");
		expect(await exportSnippets("team", null, { snippet: { findMany } } as never)).toEqual([]);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
const at = new Date("2026-11-28T01:00:00Z");
function commandRequest(over: Row = {}) {
	return {
		id: "cr-1", title: "Restart app", command: "systemctl restart app", reason: "deploy", status: "COMPLETED", origin: "USER_UI",
		riskLevel: "high", riskReasons: [], decisionSource: "REVIEWER", policyEvidence: null, canaryFirst: false, maxConcurrency: 5,
		stopOnFailure: false, haltReason: null, haltedAt: null, requesterId: "u_requester", teamId: "team-1", idempotencyKey: null,
		initiatedByType: "USER", createdAt: at, updatedAt: at,
		requester: { id: "u_requester", username: "requester", displayName: null },
		approvals: [],
		targets: [{
			id: "tgt-1", serverId: "srv-1", dispatchOrder: 0, status: "COMPLETED", skipReason: null, executionChannel: "SSH",
			fallbackReason: null, outcomeUnknown: false, exitCode: 0, startedAt: at, finishedAt: at,
			server: { id: "srv-1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team-1" },
		}],
		executionLogs: [],
		...over,
	};
}
const viewer = (permissions: string[], over: Partial<SessionPayload> = {}): SessionPayload => ({
	userId: "u_viewer", username: "viewer", roles: [], permissions: permissions as SessionPayload["permissions"], currentTeamId: "team-1", mustChangePassword: false, ...over,
});

describe("F3 — the audit chain discloses tickets only to those who may read them", () => {
	beforeEach(() => {
		h.db.commandRequest.findFirst.mockResolvedValue(commandRequest());
		h.db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
		h.db.ticket.findMany.mockResolvedValue([{ id: "t-1", title: "Incident", status: "OPEN", priority: "HIGH", description: "body", createdAt: at }]);
	});

	it("reads no ticket at all without ticket:read", async () => {
		const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "server:read"]));
		expect(h.db.ticket.findMany).not.toHaveBeenCalled();
		expect(chain.tickets).toEqual([]);
	});

	it("limits a non-manager to tickets they created or are assigned, before any field is read", async () => {
		const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "ticket:read"]));
		const query = h.db.ticket.findMany.mock.calls[0]![0] as { where: { AND: Row[] }; select: Row };
		expect(query.where.AND).toContainEqual({ OR: [{ createdBy: "u_viewer" }, { assigneeId: "u_viewer" }] });
		expect(query.where.AND).toContainEqual({ relatedCommandId: "cr-1" });
		// No column the schema lacks (the old `ticketNo` select failed every chain).
		expect(query.select).not.toHaveProperty("ticketNo");
		expect(chain.tickets).toEqual([{ id: "t-1", ticketNo: "t-1", title: "Incident", status: "OPEN", priority: "HIGH", description: "body", createdAt: at.toISOString() }]);
	});

	it("gives a ticket manager the customer's linked tickets", async () => {
		await getAuditEvidenceChain("cr-1", viewer(["audit:read", "ticket:read", "ticket:manage"]));
		const query = h.db.ticket.findMany.mock.calls[0]![0] as { where: { AND: Row[] } };
		expect(JSON.stringify(query.where)).not.toContain("assigneeId");
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F4 — a blank command title never copies the command into the audit trail", () => {
	const secretLine = "curl -H 'Authorization: Bearer s3cr3t-token' https://internal.example/api";

	it("recognises a title copied from the command (the old blank-title default)", () => {
		expect(isCommandDerivedTitle(secretLine.slice(0, 120), secretLine + "\necho done")).toBe(true);
		expect(isCommandDerivedTitle("curl -H", `  ${secretLine}`)).toBe(true);
		expect(isCommandDerivedTitle("echo done", `${secretLine}\r\necho done`)).toBe(true);
		expect(isCommandDerivedTitle("Restart nginx", "systemctl restart nginx")).toBe(false);
		expect(isCommandDerivedTitle("", secretLine)).toBe(false);
	});

	it("withholds a command-derived title in the evidence chain from whoever may not read the body", async () => {
		h.db.commandRequest.findFirst.mockResolvedValue(commandRequest({ title: secretLine.slice(0, 120), command: secretLine }));
		h.db.auditLog.findMany.mockResolvedValue([{ id: "al-1", action: "command.submit", severity: "INFO", createdAt: at, actor: null,
			detail: { commandRequestId: "cr-1", title: secretLine.slice(0, 120), status: "COMPLETED" } }]);
		const hidden = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "command:read"]));
		expect(hidden.commandRequest).toMatchObject({ title: "", titleHidden: true, command: "", commandHidden: true });
		expect(hidden.auditLogs[0]!.detail).toEqual({ commandRequestId: "cr-1", status: "COMPLETED", titleHidden: true });
		expect(JSON.stringify(hidden)).not.toContain("s3cr3t-token");

		const reviewer = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "command:read", "command:approve"]));
		expect(reviewer.commandRequest).toMatchObject({ title: secretLine.slice(0, 120), titleHidden: false });
	});

	it("keeps a title the operator wrote", async () => {
		h.db.commandRequest.findFirst.mockResolvedValue(commandRequest());
		const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read"]));
		expect(chain.commandRequest).toMatchObject({ title: "Restart app", titleHidden: false, commandHidden: true });
	});

	it("withholds it in the audit list and the bulk export too", async () => {
		const logs = [
			{ id: "1", action: "command.submit", actorId: "u_requester", severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-1", title: secretLine.slice(0, 120) } },
			{ id: "2", action: "command.submit", actorId: "u_requester", severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-2", title: "Restart app" } },
			{ id: "3", action: "command.execute.completed", actorId: null, severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-gone", title: "rm -rf /tmp/x", requesterId: "u_requester" } },
		];
		h.db.auditLog.findMany.mockImplementation(async ({ where }: { where?: { AND?: unknown[] } }) => (where && "AND" in where && JSON.stringify(where).includes("lt") ? [] : logs));
		h.db.auditLog.count.mockResolvedValue(logs.length);
		h.db.commandRequest.findMany.mockResolvedValue([
			{ id: "cr-1", requesterId: "u_requester", command: secretLine },
			{ id: "cr-2", requesterId: "u_requester", command: "systemctl restart app" },
		]);
		const auditor: SessionPayload = { userId: "u_auditor", username: "auditor", roles: [], mustChangePassword: false, currentTeamId: "team-1", permissions: ["audit:read", "command:read"] };

		const listed = await listAuditLogs({ session: auditor });
		expect(listed.logs.map((log) => log.detail)).toEqual([
			{ commandRequestId: "cr-1", titleHidden: true },
			{ commandRequestId: "cr-2", title: "Restart app" },
			// The request is gone: its title cannot be compared and stays hidden.
			{ commandRequestId: "cr-gone", requesterId: "u_requester", titleHidden: true },
		]);

		const { batches } = await prepareAuditExport({ session: auditor });
		const exported = [];
		for await (const page of batches) exported.push(...page);
		expect(JSON.stringify(exported)).not.toContain("s3cr3t-token");
		expect(JSON.stringify(exported)).not.toContain("rm -rf");

		// The requester and reviewers read their commands anyway.
		const requester = await listAuditLogs({ session: { ...auditor, userId: "u_requester" } });
		expect(requester.logs[0]!.detail).toMatchObject({ title: secretLine.slice(0, 120) });
		const reviewer = await listAuditLogs({ session: { ...auditor, permissions: ["audit:read", "command:read", "command:approve"] } });
		expect(reviewer.logs[0]!.detail).toMatchObject({ title: secretLine.slice(0, 120) });
	});

	it("does not copy a command-derived title into a new command.submit audit record", async () => {
		h.session.current = { userId: "u_requester", username: "requester", roles: ["admin"], mustChangePassword: false, currentTeamId: "team-1" };
		const submit = (title: string) => {
			h.createCommandRequest.mockResolvedValueOnce({ id: "cmd-1", title, command: secretLine, status: "PENDING_APPROVAL", targets: [], requiresApproval: true });
			return submitCommand(new Request("http://hub.test/api/commands", {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ title, command: secretLine, serverIds: ["srv-1"], approvalRequired: true }),
			}));
		};
		expect((await submit(secretLine.slice(0, 120))).status).toBe(201);
		expect(JSON.stringify(h.db.auditLog.create.mock.calls)).not.toContain("s3cr3t-token");
		expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { action: "command.submit", detail: { commandRequestId: "cmd-1", titleHidden: true } } });

		await submit("Rotate API credentials");
		expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { detail: { title: "Rotate API credentials" } } });
	});

	it("gives a blank title a neutral default in the composer", async () => {
		const posted: Row[] = [];
		h.apiPost.mockImplementation(async (url: string, body: Row) => {
			if (url === "/api/commands/preview") return { preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: true } };
			posted.push(body);
			return { command: { id: "cmd-1", status: "PENDING_APPROVAL", riskLevel: "low", targets: [{}] } };
		});
		renderWithI18n(createElement(DirectCommandComposer, {
			servers: [{ id: "a", name: "Alpha", host: "a.local" }],
			allowDirectExecution: false,
			initial: { command: secretLine, serverIds: ["a"] },
		}), { locale: "en" });
		// The request is only sent once its risk preview is in.
		await screen.findByText("Will queue for approval");
		fireEvent.click(screen.getByRole("button", { name: "Request approval" }));
		await waitFor(() => expect(posted).toHaveLength(1));
		expect(posted[0]!.title).toBe("Run VPS command");
		expect(String(posted[0]!.title)).not.toContain("s3cr3t");
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F5 — a restore cannot leave no administrator able to sign in", () => {
	const bcryptHash = "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW";
	const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
	it("tells a second factor this instance can verify from one sealed under another key", () => {
		const { hashes } = createTwoFactorRecoveryCodes(2);
		expect(twoFactorSeedUsable(encrypt(seed))).toBe(true);
		expect(twoFactorSeedUsable(seed)).toBe(true); // legacy plaintext
		expect(twoFactorSeedUsable(sealedElsewhere("JBSWY3DPEHPK3PXP"))).toBe(false);
		expect(usableRecoveryCodeCount(hashes)).toBe(2);
		expect(usableRecoveryCodeCount(["v2:" + sealedElsewhere("digest"), "legacy-hmac-fingerprint"])).toBe(0);

		const foreignSeed = sealedElsewhere("JBSWY3DPEHPK3PXP");
		expect(canPassSecondFactor({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorRecoveryCodes: null })).toBe(true);
		expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: null })).toBe(false);
		// A readable recovery code still gets through verify-login.
		expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: hashes })).toBe(true);
		expect(canPassSecondFactor({ twoFactorEnabled: true, twoFactorSecret: foreignSeed, twoFactorRecoveryCodes: ["legacy-hmac"] })).toBe(false);
	});

	it("rolls the whole import back when the remaining administrators cannot pass their second factor here", async () => {
		const locked = { id: "a1", username: "admin", status: "ACTIVE", passwordHash: bcryptHash, twoFactorEnabled: true, twoFactorSecret: sealedElsewhere(seed), twoFactorRecoveryCodes: null };
		const tx = { $queryRaw: vi.fn(async () => [locked]) };
		await expect(assertImportHasActiveAdmin(tx as never)).rejects.toBeInstanceOf(ConflictError);
		tx.$queryRaw.mockResolvedValueOnce([locked, { ...locked, id: "a2", twoFactorSecret: encrypt(seed) }]);
		await expect(assertImportHasActiveAdmin(tx as never)).resolves.toBeUndefined();
		expect(isUsableAdministrator({ ...locked, twoFactorEnabled: false, twoFactorSecret: null })).toBe(true);
		expect(isUsableAdministrator({ ...locked, twoFactorEnabled: false, status: "PENDING_PASSWORD_RESET" })).toBe(false);
	});

	type ImportedUser = ExportFile["tables"]["users"][number];
	const imported = (over: Partial<ImportedUser> = {}): ImportedUser => ({
		id: "u_admin", username: "admin", displayName: null, passwordHash: bcryptHash, status: "ACTIVE", mustChangePassword: false,
		twoFactorEnabled: true, twoFactorSecret: sealedElsewhere("seed"), twoFactorRecoveryCodes: null, preferences: null, createdAt: at.toISOString(),
		...over,
	});
	const current = { username: "admin", status: "ACTIVE", mustChangePassword: false, passwordHash: bcryptHash, twoFactorEnabled: true, twoFactorSecret: encrypt(seed), twoFactorRecoveryCodes: ["v2:kept"] };

	it.each([
		["full restore over the account", imported(), current, "full"],
		["full restore that disables the factor", imported({ twoFactorEnabled: false, twoFactorSecret: null }), current, "full"],
		["standard package with the secret stripped", imported({ passwordHash: null, twoFactorSecret: null }), current, "standard"],
		["standard package supplying only recovery codes", imported({ passwordHash: null, twoFactorSecret: null, twoFactorRecoveryCodes: ["v2:new"] }), current, "standard"],
		["legacy package replacing the seed", imported({ twoFactorSecret: "PLAINTEXTSEED" }), current, undefined],
		["new account with a plaintext seed", imported({ twoFactorSecret: "PLAINTEXTSEED", twoFactorRecoveryCodes: ["v2:x"] }), null, "full"],
		["new account from a standard package", imported({ passwordHash: null, twoFactorSecret: null }), null, "standard"],
	] as const)("projects exactly what importUsers writes (%s)", async (_name, row, existing, mode) => {
		let written: Row = {};
		const tx = {
			user: {
				findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] }; username?: { in: string[] } } }) =>
					existing && (where.id?.in.includes(row.id) || where.username?.in.includes(row.username)) ? [{ id: row.id, ...existing }] : []),
				createMany: vi.fn(async ({ data }: { data: Row[] }) => { written = data[0]!; return { count: data.length }; }),
				findFirst: vi.fn(async () => null),
				update: vi.fn(async ({ data }: { data: Row }) => { written = data; }),
			},
		};
		await importUsers(tx as never, { users: [row] } as never, { dryRun: false, overwriteExisting: true, importUsers: true, importSettings: false }, { created: 0, updated: 0, skipped: 0 }, mode);
		const nullish = (value: unknown) => (value === undefined || (value && typeof value === "object" && !Array.isArray(value)) ? null : value);
		const after = {
			username: written.username ?? existing?.username,
			status: written.status ?? existing?.status,
			passwordHash: written.passwordHash ?? existing?.passwordHash,
			twoFactorEnabled: written.twoFactorEnabled ?? existing?.twoFactorEnabled,
			twoFactorSecret: "twoFactorSecret" in written ? written.twoFactorSecret : existing?.twoFactorSecret ?? null,
			// Prisma.DbNull is an object marker; a missing value keeps the column (null for a new row).
			twoFactorRecoveryCodes: "twoFactorRecoveryCodes" in written ? nullish(written.twoFactorRecoveryCodes) : existing ? existing.twoFactorRecoveryCodes : null,
		};
		const projected = projectImportedLogin(row, existing, mode);
		const open = (value: unknown) => (typeof value === "string" ? (() => { try { return openTwoFactorSecret(value); } catch { return `sealed:${value}`; } })() : value);
		expect({ ...projected, twoFactorSecret: open(projected.twoFactorSecret) }).toEqual({ ...after, twoFactorSecret: open(after.twoFactorSecret) });
	});

	it("previews the lockout as blocking: the only administrator restored with a seed from another instance", async () => {
		h.db.role.findUnique.mockResolvedValue({ id: "role_admin" });
		h.db.user.findMany.mockResolvedValue([{ id: "u_admin", ...current, twoFactorRecoveryCodes: null, teamMembership: null }]);
		const tables = { users: [imported()], userRoles: [], roles: [], teamMembers: [] } as unknown as ExportFile["tables"];
		const options = { dryRun: true, overwriteExisting: true, importUsers: true, importSettings: false };
		expect(await previewKeepsUsableAdministrator(tables, options, "full", new Set(["u_admin"]))).toBe(false);
		// Not applied (users left out, or not overwritten): the working factor stays.
		expect(await previewKeepsUsableAdministrator(tables, { ...options, importUsers: false }, "full", new Set(["u_admin"]))).toBe(true);
		expect(await previewKeepsUsableAdministrator(tables, options, "full", new Set())).toBe(true);
		// The package's own recovery codes, readable here, keep the account usable.
		const withCodes = { ...tables, users: [imported({ twoFactorRecoveryCodes: createTwoFactorRecoveryCodes(1).hashes })] } as ExportFile["tables"];
		expect(await previewKeepsUsableAdministrator(withCodes, options, "full", new Set(["u_admin"]))).toBe(true);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F6 — the chain shows stored AI output only under today's conversation rules", () => {
	const creator = (permissions: string[], over: Partial<SessionPayload> = {}) =>
		viewer(permissions, { userId: "u_creator", ...over });
	const allowed = ["audit:read", "ai:chat", "server:read", "server:ssh", "command:read", "command:create"];
	const messages = [
		{ id: "m-user", role: "user", content: "show me the app token", toolCallId: null, createdAt: at },
		{ id: "m-call", role: "assistant", content: "Reading it now.", toolCallId: null, createdAt: at },
		{ id: "act-1", role: "tool", content: JSON.stringify({ success: true, data: { stdout: "value=42" } }), toolCallId: "call-1", createdAt: at },
		{ id: "m-after", role: "assistant", content: "The value is 42.", toolCallId: null, createdAt: at },
	];
	beforeEach(() => {
		h.db.commandRequest.findFirst.mockResolvedValue(commandRequest({
			title: "AI: execute_command", command: "cat /etc/app/token", requesterId: "u_creator", origin: "AI_CHAT",
			idempotencyKey: "ai-hosted-action:act-1", initiatedByType: "ASSISTANT",
		}));
		h.db.aiHostedAction.findFirst.mockResolvedValue({
			id: "act-1", conversationId: "conv-1", messageId: "m-call", toolCallId: "call-1", serverId: "srv-1", targetServerIds: [],
			actionType: "execute_command", actionName: "Run", params: JSON.stringify({ serverId: "srv-1", command: "cat /etc/app/token" }),
			status: "COMPLETED", riskLevel: "high", effectiveRisk: "high", decisionSource: "REVIEWER", modeAtDecision: "CONFIRM",
			result: JSON.stringify({ success: true }), createdAt: at, approvedAt: null, executedAt: null, completedAt: at,
			conversation: { id: "conv-1", title: "Ops", createdBy: "u_creator", teamId: "team-1" },
		});
		h.db.aiMessage.findMany.mockResolvedValue(messages);
		h.db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
	});
	const redacted = JSON.stringify({ redacted: true, data: null });

	it("returns the tool reply and params to a creator who still holds every grant", async () => {
		const chain = await getAuditEvidenceChain("cr-1", creator(allowed));
		expect(chain.aiOrigin?.paramsSummary).toHaveProperty("command");
		expect(chain.aiOrigin?.messages.map((m) => m.content)).not.toContain(redacted);
	});

	it("withholds them once the creator lost the action's permission", async () => {
		const chain = await getAuditEvidenceChain("cr-1", creator(allowed.filter((p) => p !== "server:ssh")));
		expect(chain.aiOrigin?.paramsSummary).toBeNull();
		expect(chain.aiOrigin?.messages.map((m) => m.content)).toEqual(["show me the app token", "Reading it now.", redacted, ""]);
	});

	it("withholds them once the creator lost the server grant (the command cannot be split by server)", async () => {
		h.db.server.findMany.mockResolvedValue([]);
		const chain = await getAuditEvidenceChain("cr-1", creator(allowed));
		expect(chain.aiOrigin?.paramsSummary).toEqual({});
		expect(chain.aiOrigin?.messages[2]?.content).toBe(redacted);
		expect(chain.aiOrigin?.messages[3]?.content).toBe("");
	});

	it("asks for the connect grant on servers a shell ran on", async () => {
		await getAuditEvidenceChain("cr-1", creator(allowed));
		const actionQuery = h.db.server.findMany.mock.calls.map(([args]) => JSON.stringify(args)).find((query) => query.includes("canConnect"));
		expect(actionQuery).toBeDefined();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F7 — public share links end with every membership exit", () => {
	const revokedFor = (teamId: string, userId = "u_x") => ({ where: { createdBy: userId, teamId, revokedAt: null }, data: { revokedAt: expect.any(Date) } });

	it("revokes the old customer's links when an account moves to another customer", async () => {
		h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
		await applyCustomerMembership(h.db as never, { teamId: "team_new", userId: "u_x", identityTemplateId: "tpl" });
		expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));

		h.db.shareLink.updateMany.mockClear();
		h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_new" });
		await applyCustomerMembership(h.db as never, { teamId: "team_new", userId: "u_x", identityTemplateId: "other-tpl" });
		expect(h.db.shareLink.updateMany).not.toHaveBeenCalled();
	});

	it("revokes them when a configuration import moves the member", async () => {
		h.db.team.findMany.mockResolvedValue([{ id: "team_new" }]);
		h.db.user.findMany.mockResolvedValue([{ id: "u_x", teamMembership: { teamId: "team_old" }, roles: [] }]);
		h.db.identityTemplate.findMany.mockResolvedValue([{ id: "tpl" }]);
		h.db.teamMember.findMany.mockResolvedValue([{ userId: "u_x", teamId: "team_old" }]);
		h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
		const counts = { created: 0, updated: 0, skipped: 0 };
		await importTeamMembers(h.db as never, { teamMembers: [{ teamId: "team_new", userId: "u_x", identityTemplateId: "tpl", joinedAt: at.toISOString() }] } as never,
			{ dryRun: false, overwriteExisting: true, importUsers: true, importSettings: false }, counts);
		expect(counts.updated).toBe(1);
		expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));
	});

	it("revokes them when the account is promoted to platform administrator", async () => {
		const actor = adminRow();
		const { session } = await signIn(actor, { currentTeamId: null });
		h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
			sql(strings).includes('JOIN "UserRole" ur') ? [{ status: "ACTIVE", passwordHash: actor.passwordHash, sessionEpoch: 0, mustChangePassword: false }] : [{ id: "x" }]);
		h.db.role.findUnique.mockResolvedValue({ id: "role_admin" });
		h.db.teamMember.findUnique.mockResolvedValue({ teamId: "team_old" });
		await setAccountType("u_x", { type: "admin" }, session);
		expect(h.db.shareLink.updateMany).toHaveBeenCalledWith(revokedFor("team_old"));
		expect(h.db.userRole.upsert).toHaveBeenCalled();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F8 — an archived customer's files and commands stay closed until it is restored", () => {
	const allCustomers = { userId: "u_admin", username: "admin", roles: ["admin"], mustChangePassword: false, currentTeamId: null } as SessionPayload;
	const liveOwner = { team: { isNot: { deletedAt: { not: null } } } };

	it("excludes archived owners from the command anchor of the evidence chain", async () => {
		h.db.commandRequest.findFirst.mockResolvedValue(null);
		await expect(getAuditEvidenceChain("cr-1", allCustomers)).rejects.toThrow();
		expect(h.db.commandRequest.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: "cr-1", ...liveOwner } });
	});

	it("excludes them from the storage gate, capability lookups and listings", async () => {
		h.db.storageNode.findFirst.mockResolvedValue(null);
		await expect(assertStorageAccess({ session: allCustomers, storageNodeId: "n1", relativePath: "a.txt", operation: "read" }))
			.resolves.toMatchObject({ allowed: false });
		expect(h.db.storageNode.findFirst.mock.calls[0]![0]).toMatchObject({ where: { id: "n1", ...liveOwner } });

		await getStorageAccessCapabilities({ session: allCustomers, targets: [{ storageNodeId: "n1", relativePath: "a.txt" }] });
		expect(h.db.storageNode.findMany.mock.calls.at(-1)![0]).toMatchObject({ where: { id: { in: ["n1"] }, ...liveOwner } });

		await listStorageNodes(allCustomers);
		expect(h.db.storageNode.findMany.mock.calls.at(-1)![0]).toMatchObject({ where: liveOwner });

		const customer = { userId: "u_1", roles: [], permissions: ["storage:read"], currentTeamId: "team_a" } as unknown as SessionPayload;
		await assertStorageAccess({ session: customer, storageNodeId: "n1", relativePath: "a.txt", operation: "read" });
		expect(h.db.storageNode.findFirst.mock.calls.at(-1)![0]).toMatchObject({ where: { id: "n1", teamId: "team_a", team: { deletedAt: null } } });
	});

	it("serves no local file of an archived customer", async () => {
		h.db.fileEntry.findFirst.mockResolvedValue(null);
		const response = await handleLocalStorageGet(new Request("http://hub.test/api/storage/local?path=a.txt&nodeId=n1"), allCustomers, "en");
		expect(response.status).toBe(404);
		expect(h.db.fileEntry.findFirst.mock.calls[0]![0]).toMatchObject({ where: { storageNodeId: "n1", storageNode: { driver: "LOCAL", ...liveOwner } } });
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F9 — sign-out does not claim a revocation it could not write", () => {
	const post = (cookie: string, json = true) => signOutRoute(new Request("https://hub.test/api/auth/signout", {
		method: "POST", headers: { ...(json ? { accept: "application/json" } : {}), cookie },
	}));

	it("reports 503 revocationPending to a JSON caller, still clearing cookies and closing sockets", async () => {
		const { cookie, session } = await signIn(customerRow());
		h.getApiSession.mockResolvedValue(session);
		h.db.$transaction.mockRejectedValueOnce(new Error("database unavailable"));
		const response = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ signedOut: false, revoked: false, revocationPending: true });
		const cleared = response.headers.getSetCookie();
		expect(cleared).toHaveLength(3);
		for (const header of cleared) expect(header).toContain("Max-Age=0");
		expect(h.publish).toHaveBeenCalledWith("u_1", { type: SESSION_SIGNOUT_MESSAGE_TYPE, tokenHash: sessionTokenHash(cookie) });
		expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { action: "auth.signout", detail: { revocationPending: true } } });
		expect(h.revoked.size).toBe(0);
	});

	it("marks the redirect of a form post, and confirms a written revocation as before", async () => {
		const { cookie, session } = await signIn(customerRow());
		h.getApiSession.mockResolvedValue(session);
		h.db.$transaction.mockRejectedValueOnce(new Error("database unavailable"));
		const redirect = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`, false);
		expect(redirect.status).toBe(303);
		expect(redirect.headers.get("x-session-revocation")).toBe("pending");

		const confirmed = await post(`${getSessionCookieName()}=${encodeURIComponent(cookie)}`);
		expect(confirmed.status).toBe(200);
		expect(await confirmed.json()).toEqual({ signedOut: true });
		expect(h.revoked.size).toBe(1);
	});

	it("the menu button says so instead of leaving silently, then lets the user go", async () => {
		const original = window.location;
		const location = { href: "http://localhost/dashboard" };
		Object.defineProperty(window, "location", { configurable: true, value: location });
		try {
			h.csrfFetch.mockRejectedValueOnce(new ApiError(503, { signedOut: false, revoked: false, revocationPending: true, code: "DATABASE_ERROR" }));
			renderWithI18n(createElement(SignOutButton), { locale: "en" });
			fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Sign-out could not be confirmed");
			expect(location.href).toBe("http://localhost/dashboard");
			// This browser is signed out already: the next click only leaves.
			const retry = screen.getByRole("button", { name: "Sign out" });
			await waitFor(() => expect(retry).toBeEnabled());
			fireEvent.click(retry);
			await waitFor(() => expect(location.href).toBe("/login"));
			expect(h.csrfFetch).toHaveBeenCalledTimes(1);
		} finally {
			Object.defineProperty(window, "location", { configurable: true, value: original });
		}
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F10 — an API token cannot be issued from a cookie signed out on its device", () => {
	function issuanceQueries() {
		h.db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
			const query = sql(strings);
			if (query.includes("FROM teams")) return [{ id: values[0] }];
			if (query.includes('FROM "UserRole"')) return [];
			if (query.includes("FROM team_members")) return [{ permissions: ["api-token:manage", "health:read"] }];
			return [{ id: values[0] }];
		});
		h.db.apiToken.create.mockImplementation(async ({ data }: { data: Row }) => ({ id: "tok", ...data }));
	}

	it("re-checks the session id inside the issuing transaction", async () => {
		const row = customerRow();
		const signedOut = await signIn(row);
		const otherDevice = await signIn(row);
		issuanceQueries();
		await revokeSessionToken(signedOut.cookie, row.id);
		await expect(createApiToken({ session: signedOut.session, name: "cli", scopes: ["read"] })).rejects.toBeInstanceOf(AuthError);
		expect(h.db.apiToken.create).not.toHaveBeenCalled();
		await expect(createApiToken({ session: otherDevice.session, name: "cli", scopes: ["read"] })).resolves.toMatchObject({ token: expect.stringMatching(/^whr_/) });
	});

	it("serializes with sign-out on the account's user row", async () => {
		const row = customerRow();
		const { cookie, session } = await signIn(row);
		issuanceQueries();
		await createApiToken({ session, name: "cli", scopes: ["read"] });
		const issuerLock = h.db.$queryRaw.mock.calls.findIndex(([strings]) => /FROM "User" WHERE id = \? FOR UPDATE/.test(sql(strings)));
		const check = h.db.revokedSession.findUnique.mock.invocationCallOrder.at(-1)!;
		expect(h.db.$queryRaw.mock.invocationCallOrder[issuerLock]!).toBeLessThan(check);
		expect(check).toBeLessThan(h.db.apiToken.create.mock.invocationCallOrder[0]!);

		h.db.$queryRaw.mockClear();
		await revokeSessionToken(cookie, row.id);
		expect(sql(h.db.$queryRaw.mock.calls[0]![0])).toMatch(/UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = \? RETURNING id/);
		expect(h.db.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(h.db.revokedSession.createMany.mock.invocationCallOrder.at(-1)!);
	});

	it("refuses a cookie that expired while the request was in flight", async () => {
		const { session } = await signIn(customerRow());
		issuanceQueries();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60 * 1000);
		await expect(createApiToken({ session, name: "cli", scopes: ["read"] })).rejects.toBeInstanceOf(AuthError);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F11 — signing out closes sockets opened before a customer switch", () => {
	it("binds sockets to the sign-in, not to the cookie string a switch re-signs", async () => {
		const row = adminRow();
		const { cookie } = await signIn(row, { currentTeamId: null });
		h.db.team.findUnique.mockResolvedValue({ id: "team_a", deletedAt: null });
		const { token: switched } = await reissueSessionForTeam(cookie, "team_a");
		expect(switched).not.toBe(cookie);
		expect(sessionTokenHash(switched)).toBe(sessionTokenHash(cookie));
		// Another sign-in of the same account keeps its own sockets.
		const { cookie: otherDevice } = await signIn(row, { currentTeamId: null });
		expect(sessionTokenHash(otherDevice)).not.toBe(sessionTokenHash(cookie));
	});

	it("delivers the sign-out of the switched cookie to a socket bound before the switch", async () => {
		const row = adminRow();
		const { cookie } = await signIn(row, { currentTeamId: null });
		h.db.team.findUnique.mockResolvedValue({ id: "team_a", deletedAt: null });
		const { token: switched } = await reissueSessionForTeam(cookie, "team_a");
		const boundBeforeSwitch = sessionTokenHash(cookie);
		const closed: string[] = [];
		const detach = onSessionSignout((_userId, tokenHash) => { if (tokenHash === boundBeforeSwitch) closed.push("terminal"); });
		try {
			h.getApiSession.mockResolvedValue({ userId: row.id, username: row.username, roles: ["admin"], currentTeamId: "team_a" });
			await signOutRoute(new Request("https://hub.test/api/auth/signout", {
				method: "POST", headers: { accept: "application/json", cookie: `${getSessionCookieName()}=${encodeURIComponent(switched)}` },
			}));
			const [userId, message] = h.publish.mock.calls[0]!;
			expect(deliverSessionSignout(userId as string, message)).toBe(true);
			expect(closed).toEqual(["terminal"]);
		} finally {
			detach();
		}
	});

	it("keeps pre-upgrade cookies (no sid) bound across a switch, and unsigned values apart", async () => {
		const row = adminRow();
		const { cookie } = await signIn(row, { currentTeamId: null });
		const [encoded] = cookie.split(".");
		const envelope = JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8")) as Row;
		delete envelope.sid;
		const { createHmac } = await import("node:crypto");
		const legacyPayload = Buffer.from(JSON.stringify(envelope)).toString("base64url");
		const legacy = `${legacyPayload}.${createHmac("sha256", "dev-only-session-secret-change-me").update(legacyPayload).digest("base64url")}`;
		const { token: switched } = await reissueSessionForTeam(legacy, null);
		expect(sessionTokenHash(switched)).toBe(sessionTokenHash(legacy));
		expect(sessionTokenHash("forged.value")).not.toBe(sessionTokenHash(legacy));
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F12 — a pending second-factor challenge is spent once and cancelled on sign-out", () => {
	const payload = { userId: "u_1", username: "alice", roles: [] as SessionPayload["roles"], mustChangePassword: false, currentTeamId: null };
	beforeEach(() => {
		h.db.user.findUnique.mockResolvedValue(customerRow());
	});

	it("consumes the challenge when it is exchanged: a copied cookie cannot sign in again", async () => {
		const pending = await createPending2faToken(payload);
		const verified = await verifyPending2faToken(pending);
		expect(verified?.credentialBinding.pendingChallenge?.nonce).toMatch(/^[a-f0-9]{32}$/);
		await expect(createSessionToken(payload, { credentialBinding: verified!.credentialBinding })).resolves.toBeTypeOf("string");
		// The same verified challenge, replayed (or raced), mints nothing.
		await expect(createSessionToken(payload, { credentialBinding: verified!.credentialBinding })).rejects.toBeInstanceOf(AuthError);
		expect(await verifyPending2faToken(pending)).toBeNull();
	});

	it("cancels the signed challenge itself when the login is abandoned on sign-out", async () => {
		const pending = await createPending2faToken(payload);
		h.getApiSession.mockResolvedValue(null);
		const response = await signOutRoute(new Request("https://hub.test/api/auth/signout", {
			method: "POST", headers: { accept: "application/json", cookie: `${getPending2faCookieName()}=${encodeURIComponent(pending)}` },
		}));
		expect(await response.json()).toEqual({ signedOut: true });
		expect(await verifyPending2faToken(pending)).toBeNull();
		await expect(revokePending2faToken(pending)).resolves.toBe(true);
		expect(h.revoked.size).toBe(1);
	});

	it("reports an unconfirmed cancellation", async () => {
		const pending = await createPending2faToken(payload);
		h.getApiSession.mockResolvedValue(null);
		h.db.revokedSession.createMany.mockRejectedValueOnce(new Error("database unavailable"));
		const response = await signOutRoute(new Request("https://hub.test/api/auth/signout", {
			method: "POST", headers: { accept: "application/json", cookie: `${getPending2faCookieName()}=${encodeURIComponent(pending)}` },
		}));
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ revocationPending: true });
	});

	it("records nothing for a forged, expired or nonce-less challenge", async () => {
		const pending = await createPending2faToken(payload);
		const [encoded] = pending.split(".");
		const envelope = JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8")) as Row;
		delete envelope.nonce;
		const { createHmac } = await import("node:crypto");
		const resigned = Buffer.from(JSON.stringify(envelope)).toString("base64url");
		const noNonce = `${resigned}.${createHmac("sha256", "dev-only-session-secret-change-me").update(resigned).digest("base64url")}`;
		expect(await verifyPending2faToken(noNonce)).toBeNull();
		expect(await revokePending2faToken(noNonce)).toBe(false);
		expect(await revokePending2faToken(`${encoded}.forged`)).toBe(false);
		expect(h.db.revokedSession.createMany).not.toHaveBeenCalled();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F13 — an import cannot switch on a Turnstile secret Cloudflare rejects", () => {
	function cloudflare(answer: string[] | Error) {
		const fetchMock = vi.fn(async () => {
			if (answer instanceof Error) throw answer;
			return new Response(JSON.stringify({ success: false, "error-codes": answer }), { status: 200, headers: { "content-type": "application/json" } });
		});
		vi.stubGlobal("fetch", fetchMock);
		return fetchMock;
	}
	const options = { dryRun: false, overwriteExisting: true, importUsers: false, importSettings: true };

	it("shares the settings page's preflight: only an explicit invalid-secret verdict blocks", async () => {
		cloudflare(["invalid-input-secret"]);
		expect(await isTurnstileSecretRejected(" 0xWRONG ")).toBe(true);
		cloudflare(["invalid-input-response"]);
		expect(await isTurnstileSecretRejected("0xRIGHT")).toBe(false);
		cloudflare(new Error("unreachable"));
		expect(await isTurnstileSecretRejected("0xANY")).toBe(false);
		const unasked = cloudflare(["invalid-input-secret"]);
		expect(await isTurnstileSecretRejected("  ")).toBe(false);
		expect(unasked).not.toHaveBeenCalled();
	});

	it("also checks a staged secret while the site key is absent or the environment override is on", async () => {
		const fetchMock = cloudflare(["invalid-input-secret"]);
		expect(await turnstileConfigRejected({ siteKey: "", secretKey: "0xWRONG" })).toBe(true);
		vi.stubEnv("TURNSTILE_DISABLED", "true");
		expect(await turnstileConfigRejected({ siteKey: "0xSITE", secretKey: "0xWRONG" })).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		vi.unstubAllEnvs();
		expect(await turnstileConfigRejected({ siteKey: "0xSITE", secretKey: "0xWRONG" })).toBe(true);
	});

	it("plans the imported keys over the stored ones", async () => {
		h.db.setting.findMany.mockResolvedValue([{ key: "security.turnstileSiteKey", value: "0xSTORED_SITE" }]);
		const secret = { key: "security.turnstileSecretKey", value: encrypt("0xIMPORTED") };
		expect(await plannedTurnstileSettings(h.db as never, [secret], options, "full")).toEqual({ siteKey: "0xSTORED_SITE", secretKey: "0xIMPORTED" });
		expect(await plannedTurnstileSettings(h.db as never, [{ key: "smtp.host", value: "mail" }], options, "full")).toBeNull();
		expect(await plannedTurnstileSettings(h.db as never, [secret], { ...options, importSettings: false }, "full")).toBeNull();
		// An existing key is left alone without overwrite: nothing to ask about.
		expect(await plannedTurnstileSettings(h.db as never, [{ key: "security.turnstileSiteKey", value: "0xNEW" }], { ...options, overwriteExisting: false }, "full")).toBeNull();
	});

	it("fails the import's settings stage with the settings page's own reason", async () => {
		h.db.setting.findMany.mockResolvedValue([{ key: "security.turnstileSiteKey", value: "0xSITE" }]);
		cloudflare(["invalid-input-secret"]);
		const rejected = assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xWRONG" }], options, "full");
		await expect(rejected).rejects.toBeInstanceOf(ValidationError);
		await expect(assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xWRONG" }], options, "full"))
			.rejects.toMatchObject({ details: { field: "security.turnstileSecretKey", reason: "backend.settings.turnstileSecretRejected" } });
		cloudflare(["invalid-input-response"]);
		await expect(assertImportedTurnstileAccepted(h.db as never, [{ key: "security.turnstileSecretKey", value: "0xRIGHT" }], options, "full")).resolves.toEqual({ siteKey: "0xSITE", secretKey: "0xRIGHT" });
	});
});
