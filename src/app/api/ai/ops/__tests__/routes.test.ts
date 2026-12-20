/**
 * /api/ai/ops/* route tests.
 *
 * Covers:
 *   - GET  /api/ai/ops/logs              (ai:ops:read, with filter+limit)
 *   - GET  /api/ai/ops/logs/[id]         (ai:ops:read, 404 on missing)
 *   - POST /api/ai/ops/scan              (ai:ops:manage, audit+latest log)
 *   - POST /api/ai/ops/logs/[id]/execute (ai:ops:manage + ai:ops:autonomous gate)
 *   - POST /api/ai/ops/logs/[id]/approve (ai:ops:manage, ok=false stays a 200)
 *   - GET  /api/ai/ops/summary           (ai:ops:read)
 *   - GET  /api/ai/ops/settings          (ai:ops:read, default mode)
 *
 * All handlers are tested against mocked service + scan-worker +
 * requireApiPermission, following the M04 playbook + E01 cost route
 * test pattern. NB: `requireApiPermission` is the auth gate, and the
 * `requireSession` shortcut inside the gate is bypassed because the
 * mock resolves straight to a session object.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const { mocks } = vi.hoisted(() => ({
	mocks: {
		requireApiPermission: vi.fn(),
		listAiOpsLogs: vi.fn(),
		countAiOpsLogs: vi.fn(),
		getAiOpsLog: vi.fn(),
		summariseAiOps: vi.fn(),
		executeRecommendation: vi.fn(),
		approveRecommendation: vi.fn(),
		runAiOpsScanWorkerOnce: vi.fn(),
		requestAiOpsScan: vi.fn(),
		auditUserAction: vi.fn(),
		sessionHasPermission: vi.fn(),
		getSetting: vi.fn(),
		setManySettings: vi.fn(),
		aiProviderFindFirst: vi.fn(),
	},
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
	requireApiPermission: mocks.requireApiPermission,
}));

vi.mock("@/lib/auth/authorization", () => ({
	sessionHasPermission: mocks.sessionHasPermission,
}));

vi.mock("@/lib/ai/ops/service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/ai/ops/service")>();
	return {
		...actual,
		listAiOpsLogs: mocks.listAiOpsLogs,
		countAiOpsLogs: mocks.countAiOpsLogs,
		getAiOpsLog: mocks.getAiOpsLog,
		summariseAiOps: mocks.summariseAiOps,
		executeRecommendation: mocks.executeRecommendation,
		approveRecommendation: mocks.approveRecommendation,
	};
});

vi.mock("@/lib/ai/ops/scan-worker", () => ({
	runAiOpsScanWorkerOnce: mocks.runAiOpsScanWorkerOnce,
	requestAiOpsScan: mocks.requestAiOpsScan,
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));

vi.mock("@/lib/settings/service", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/settings/service")>();
	return {
		...actual,
		getSetting: mocks.getSetting,
		setManySettings: mocks.setManySettings,
	};
});

vi.mock("@/lib/db", () => ({
	prisma: { setting: { findMany: vi.fn(async ({ where }) => Promise.all(where.key.in.map(async (key: string) => ({ key, value: await mocks.getSetting(key) })))) }, aiProvider: { findFirst: mocks.aiProviderFindFirst } },
}));

// Load all routes under test once; vi.hoisted ordering keeps the mocks
// bound before the dynamic import resolves.
const logsRoute = await import("../logs/route");
const logIdRoute = await import("../logs/[id]/route");
const scanRoute = await import("../scan/route");
const executeRoute = await import("../logs/[id]/execute/route");
const approveRoute = await import("../logs/[id]/approve/route");
const summaryRoute = await import("../summary/route");
const settingsRoute = await import("../settings/route");

const adminSession = { userId: "u-admin", username: "admin", user: { id: "u-admin" }, roles: ["admin"] as const, currentTeamId: null };

const SAMPLE_LOG = {
	id: "log-1",
	triggerType: "manual",
	mode: "recommendation",
	status: "ok",
	findings: [],
	actions: [],
	notes: null,
	errorMessage: null,
	providerId: null,
	startedAt: "2026-06-17T10:00:00.000Z",
	completedAt: "2026-06-17T10:00:05.000Z",
	durationMs: 5000,
	triggeredById: "u-admin",
	createdAt: "2026-06-17T10:00:00.000Z",
	updatedAt: "2026-06-17T10:00:05.000Z",
};

const SAMPLE_SUMMARY = {
	total: 7,
	byStatus: { ok: 5, warning: 1, error: 0, skipped: 0, running: 1 },
	byMode: { recommendation: 6, autonomous: 1 },
	lastScanAt: "2026-06-17T10:00:00.000Z",
	lastErrorAt: null,
};

describe("/api/ai/ops/* routes", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.requireApiPermission.mockResolvedValue({ session: adminSession });
		mocks.listAiOpsLogs.mockResolvedValue([SAMPLE_LOG]);
		mocks.countAiOpsLogs.mockResolvedValue(21);
		mocks.getAiOpsLog.mockResolvedValue(SAMPLE_LOG);
		mocks.summariseAiOps.mockResolvedValue(SAMPLE_SUMMARY);
		mocks.executeRecommendation.mockResolvedValue({ ok: true, executed: false, errorMessage: "需要管理员审批" });
		mocks.approveRecommendation.mockResolvedValue({ ok: true });
		mocks.runAiOpsScanWorkerOnce.mockResolvedValue(true);
		mocks.sessionHasPermission.mockReturnValue(true);
		mocks.getSetting.mockImplementation(async (key: string) => {
			if (key === "ai.ops.mode") return "recommendation";
			if (key === "ai.ops.provider") return "";
			return "";
		});
		mocks.setManySettings.mockResolvedValue(undefined);
		mocks.aiProviderFindFirst.mockResolvedValue({ id: "anthropic", type: "ANTHROPIC", baseUrl: "https://api.anthropic.com/v1", createdBy: "u-admin", defaultModel: "claude" });
	});

	// ── GET /api/ai/ops/logs ────────────────────────────────────────────
	describe("GET /api/ai/ops/logs", () => {
		it("requires ai:ops:read and forwards the filters to the service", async () => {
			const res = await logsRoute.GET(
				new Request("http://local/api/ai/ops/logs?mode=autonomous&status=warning&triggerType=manual&limit=10&offset=20"),
			);
			expect(res.status).toBe(200);
			expect(mocks.requireApiPermission).toHaveBeenCalledWith("ai:ops:read");
			expect(mocks.listAiOpsLogs).toHaveBeenCalledWith({
				mode: "autonomous",
				status: "warning",
				triggerType: "manual",
				limit: 10,
				offset: 20,
			}, adminSession);
			expect(mocks.countAiOpsLogs).toHaveBeenCalledWith({
				mode: "autonomous",
				status: "warning",
				triggerType: "manual",
			});
			const body = await res.json();
			expect(body.logs).toEqual([SAMPLE_LOG]);
			expect(body.hasMore).toBe(false);
			expect(body.total).toBe(21);
		});

		it("returns 400 when mode is invalid", async () => {
			const res = await logsRoute.GET(new Request("http://local/api/ai/ops/logs?mode=bogus"));
			expect(res.status).toBe(400);
			expect(mocks.listAiOpsLogs).not.toHaveBeenCalled();
		});

		it("returns 403 when the caller lacks ai:ops:read", async () => {
			mocks.requireApiPermission.mockResolvedValueOnce(
				NextResponse.json({ error: "缺少权限" }, { status: 403 }),
			);
			const res = await logsRoute.GET(new Request("http://local/api/ai/ops/logs"));
			expect(res.status).toBe(403);
			expect(mocks.listAiOpsLogs).not.toHaveBeenCalled();
		});

		it("returns 403 for a non-global-manager even if ai:ops:read passed (platform-admin gate)", async () => {
			// Defense-in-depth: an account holding ai:ops:read through an older grant
			// still cannot read cross-customer aggregates without the platform role.
			mocks.requireApiPermission.mockResolvedValueOnce({ session: { ...adminSession, roles: ["operator"], currentTeamId: "team-1" } });
			const res = await logsRoute.GET(new Request("http://local/api/ai/ops/logs"));
			expect(res.status).toBe(403);
			expect(mocks.listAiOpsLogs).not.toHaveBeenCalled();
		});
	});

	// ── GET /api/ai/ops/logs/[id] ───────────────────────────────────────
	describe("GET /api/ai/ops/logs/[id]", () => {
		it("returns the requested log when present", async () => {
			const res = await logIdRoute.GET(
				new Request("http://local/api/ai/ops/logs/log-1"),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(200);
			expect(mocks.getAiOpsLog).toHaveBeenCalledWith("log-1", adminSession);
			const body = await res.json();
			expect(body.log).toEqual(SAMPLE_LOG);
		});

		it("returns 404 when the log is missing", async () => {
			mocks.getAiOpsLog.mockResolvedValueOnce(null);
			const res = await logIdRoute.GET(
				new Request("http://local/api/ai/ops/logs/missing"),
				{ params: Promise.resolve({ id: "missing" }) },
			);
			expect(res.status).toBe(404);
		});
	});

	// ── POST /api/ai/ops/scan ───────────────────────────────────────────
	describe("POST /api/ai/ops/scan", () => {
		it("queues a manual scan, audits the action, and returns the latest log", async () => {
			// The scan runs in the worker; the request only queues it.
			mocks.requestAiOpsScan.mockResolvedValueOnce({ id: "job-1" });
			const res = await scanRoute.POST(
				new Request("http://local/api/ai/ops/scan", {
					method: "POST",
					body: JSON.stringify({ notes: "investigate" }),
				}),
			);
			expect(res.status).toBe(202);
			expect(mocks.requestAiOpsScan).toHaveBeenCalledWith("manual", "investigate", "u-admin", undefined);
			expect(mocks.runAiOpsScanWorkerOnce).not.toHaveBeenCalled();
			expect(mocks.auditUserAction).toHaveBeenCalledWith(
				"u-admin",
				"ai.ops.scan.manual",
				expect.objectContaining({ triggered: true, jobId: "job-1", notes: "investigate" }),
			undefined, null);
			const body = await res.json();
			expect(body.triggered).toBe(true);
			expect(body.queued).toBe(true);
			expect(body.latestLog).toEqual(SAMPLE_LOG);
		});

		it("returns triggered=false when a scan is already queued", async () => {
			mocks.requestAiOpsScan.mockResolvedValueOnce(null);
			const res = await scanRoute.POST(
				new Request("http://local/api/ai/ops/scan", { method: "POST", body: "{}" }),
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.triggered).toBe(false);
		});

		it("rejects body with invalid mode field", async () => {
			const res = await scanRoute.POST(
				new Request("http://local/api/ai/ops/scan", {
					method: "POST",
					body: JSON.stringify({ mode: "garbage" }),
				}),
			);
			expect(res.status).toBe(400);
			expect(mocks.requestAiOpsScan).not.toHaveBeenCalled();
		});
	});

	// ── POST /api/ai/ops/logs/[id]/execute ──────────────────────────────
	describe("POST /api/ai/ops/logs/[id]/execute", () => {
		it("executes the action under ai:ops:manage and records an audit entry", async () => {
			mocks.executeRecommendation.mockResolvedValueOnce({
				ok: true,
				executed: true,
				action: { id: "a-1", action: "alert.evaluate", risk: "low", executed: true, executedAt: "2026-06-17T10:00:00.000Z" },
			});
			const res = await executeRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/execute", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(200);
			expect(mocks.executeRecommendation).toHaveBeenCalledWith({
				logId: "log-1",
				actionId: "a-1",
				forceAutonomous: undefined,
			});
			expect(mocks.auditUserAction).toHaveBeenCalledWith(
				"u-admin",
				"ai.ops.recommendation.execute",
				expect.objectContaining({ logId: "log-1", actionId: "a-1", executed: true }),
			undefined, null);
		});

		it("blocks forceAutonomous=true when the caller lacks ai:ops:autonomous", async () => {
			mocks.sessionHasPermission.mockImplementation((_session, permission) => permission !== "ai:ops:autonomous");
			const res = await executeRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/execute", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1", forceAutonomous: true }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(403);
			expect(mocks.executeRecommendation).not.toHaveBeenCalled();
		});

		it("passes through service-side refusal messages with ok=true, executed=false", async () => {
			mocks.executeRecommendation.mockResolvedValueOnce({
				ok: true,
				executed: false,
				errorMessage: "需要管理员审批, 不会自动执行",
			});
			const res = await executeRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/execute", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.result.executed).toBe(false);
			expect(body.result.errorMessage).toContain("需要管理员审批");
		});
	});

	// ── POST /api/ai/ops/logs/[id]/approve ──────────────────────────────
	describe("POST /api/ai/ops/logs/[id]/approve", () => {
		/**
		 * Approval is the gate the autonomous executor reads: once an action is
		 * marked `approved: true`, `execute` will run it without anyone passing
		 * `forceAutonomous`. So the properties worth pinning are (a) that only an
		 * `ai:ops:manage` holder can flip that bit, (b) that the logId comes from
		 * the route segment rather than the body, and (c) that every refusal the
		 * service reports — already-approved, unknown action, lost CAS race — stays
		 * a 200 carrying `ok: false`, because the client renders that message and a
		 * thrown status would replace it with a generic error.
		 */
		it("approves the action under ai:ops:manage and records an audit entry", async () => {
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(200);
			await expect(res.json()).resolves.toEqual({ result: { ok: true } });
			expect(mocks.approveRecommendation).toHaveBeenCalledWith({
				approvedBy: "u-admin",
				logId: "log-1",
				actionId: "a-1",
			});
			expect(mocks.auditUserAction).toHaveBeenCalledWith(
				"u-admin",
				"ai.ops.recommendation.approve",
				{ logId: "log-1", actionId: "a-1", ok: true },
				undefined,
				null,
			);
		});

		it("takes the logId from the route segment, ignoring one smuggled in the body", async () => {
			// `logId` is not in the schema, so a body copy is stripped — otherwise a
			// caller could approve an action on a different log than the URL names,
			// and the audit entry would record the wrong one.
			await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1", logId: "log-other" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(mocks.approveRecommendation).toHaveBeenCalledWith({
				approvedBy: "u-admin",
				logId: "log-1",
				actionId: "a-1",
			});
		});

		it("returns 403 when the caller lacks ai:ops:manage", async () => {
			mocks.requireApiPermission.mockResolvedValueOnce(
				NextResponse.json({ error: "缺少权限" }, { status: 403 }),
			);
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(403);
			expect(mocks.approveRecommendation).not.toHaveBeenCalled();
			expect(mocks.auditUserAction).not.toHaveBeenCalled();
		});

		it("rejects a body with no actionId", async () => {
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({}),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(400);
			expect(mocks.approveRecommendation).not.toHaveBeenCalled();
		});

		it("rejects an empty actionId", async () => {
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(400);
			expect(mocks.approveRecommendation).not.toHaveBeenCalled();
		});

		it("surfaces a lost approval race as a 200 with ok=false and the service message", async () => {
			// The service resolves rather than throwing for the optimistic-lock miss;
			// mapping that to a 5xx would hide the "refresh and try again" hint.
			mocks.approveRecommendation.mockResolvedValueOnce({
				ok: false,
				errorMessage: "This recommendation was just approved by another approver; please refresh and try again",
			});
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.result.ok).toBe(false);
			expect(body.result.errorMessage).toContain("another approver");
		});

		it("still audits ok=false so a refused approval leaves a trail", async () => {
			mocks.approveRecommendation.mockResolvedValueOnce({
				ok: false,
				errorMessage: "This recommendation has already been approved",
			});
			await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(mocks.auditUserAction).toHaveBeenCalledWith(
				"u-admin",
				"ai.ops.recommendation.approve",
				{ logId: "log-1", actionId: "a-1", ok: false },
				undefined,
				null,
			);
		});

		it("masks an unexpected service failure as a 500", async () => {
			mocks.approveRecommendation.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.9:5432"));
			const res = await approveRoute.POST(
				new Request("http://local/api/ai/ops/logs/log-1/approve", {
					method: "POST",
					body: JSON.stringify({ actionId: "a-1" }),
				}),
				{ params: Promise.resolve({ id: "log-1" }) },
			);
			expect(res.status).toBe(500);
			const payload = (await res.json()) as { message?: string };
			expect(payload.message ?? "").not.toContain("ECONNREFUSED");
			expect(mocks.auditUserAction).not.toHaveBeenCalled();
		});
	});

	// ── GET /api/ai/ops/summary ─────────────────────────────────────────
	describe("GET /api/ai/ops/summary", () => {
		it("returns the summary with the right permission gate", async () => {
			const res = await summaryRoute.GET(new Request("http://local/api/ai/ops/summary"));
			expect(res.status).toBe(200);
			expect(mocks.requireApiPermission).toHaveBeenCalledWith("ai:ops:read");
			const body = await res.json();
			expect(body.summary).toEqual(SAMPLE_SUMMARY);
		});
	});

	// ── GET /api/ai/ops/settings ────────────────────────────────────────
	describe("GET /api/ai/ops/settings", () => {
		it("returns the default mode + null provider + schedule hour", async () => {
			const res = await settingsRoute.GET(new Request("http://local/api/ai/ops/settings"));
			expect(res.status).toBe(200);
			expect(mocks.requireApiPermission).toHaveBeenCalledWith("ai:ops:read");
			const body = await res.json();
			expect(body.mode).toBe("recommendation");
			expect(body.providerId).toBeNull();
			expect(body.scanScheduleHour).toBe(2);
		});

		it("returns the stored provider when one is configured", async () => {
			mocks.getSetting.mockImplementation(async (key: string) => {
				if (key === "ai.ops.mode") return "autonomous";
				if (key === "ai.ops.provider") return "anthropic";
				return "";
			});
			const res = await settingsRoute.GET(new Request("http://local/api/ai/ops/settings"));
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.mode).toBe("autonomous");
			expect(body.providerId).toBe("anthropic");
		});
	});

	// ── PATCH /api/ai/ops/settings ──────────────────────────────────────
	describe("PATCH /api/ai/ops/settings", () => {
		it("persists a new mode + provider and writes an audit entry", async () => {
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "autonomous", providerId: "anthropic" }),
				}),
			);
			expect(res.status).toBe(200);
			expect(mocks.requireApiPermission).toHaveBeenCalledWith("ai:ops:manage");
			expect(mocks.setManySettings).toHaveBeenCalledWith([
				{ key: "ai.ops.mode", value: "autonomous" }, { key: "ai.ops.provider", value: "anthropic" },
				{ key: "ai.ops.providerBinding", value: expect.stringContaining('"ownerId":"u-admin"') },
			], "u-admin");
			expect(JSON.parse(mocks.setManySettings.mock.calls[0]![0][2].value).fingerprint).toMatch(/^[a-f0-9]{64}$/);
			expect(mocks.auditUserAction).toHaveBeenCalledWith(
				"u-admin",
				"ai.ops.settings.update",
				expect.objectContaining({
					keys: ["ai.ops.mode", "ai.ops.provider"],
					mode: { from: "recommendation", to: "autonomous" },
					providerId: { from: "", to: "anthropic" },
				}),
			undefined, null);
			const body = await res.json();
			expect(body.mode).toBe("autonomous");
			expect(body.providerId).toBe("anthropic");
		});

		it("requires a fresh owner check to reauthorize the same provider configuration", async () => {
			mocks.getSetting.mockImplementation(async (key: string) => key === "ai.ops.provider" ? "anthropic" : "");
			const request = () => new Request("http://local/api/ai/ops/settings", { method: "PATCH",
				body: JSON.stringify({ mode: "recommendation", providerId: "anthropic", reauthorizeProvider: true }) });
			expect((await settingsRoute.PATCH(request())).status).toBe(200);
			expect(mocks.setManySettings).toHaveBeenCalledWith(expect.arrayContaining([
				{ key: "ai.ops.providerBinding", value: expect.stringContaining('"fingerprint"') },
			]), "u-admin");
			mocks.setManySettings.mockClear();
			mocks.aiProviderFindFirst.mockResolvedValueOnce(null);
			expect((await settingsRoute.PATCH(request())).status).toBe(400);
			expect(mocks.setManySettings).not.toHaveBeenCalled();
		});

		it("leaves the stored provider untouched when providerId is omitted", async () => {
			mocks.getSetting.mockImplementation(async (key: string) => {
				if (key === "ai.ops.mode") return "recommendation";
				if (key === "ai.ops.provider") return "anthropic";
				return "";
			});
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "autonomous" }),
				}),
			);
			expect(res.status).toBe(200);
			expect(mocks.setManySettings).toHaveBeenCalledWith([{ key: "ai.ops.mode", value: "autonomous" }], "u-admin");
			const body = await res.json();
			expect(body.mode).toBe("autonomous");
			expect(body.providerId).toBe("anthropic");
		});

		it("rejects a provider that is disabled, missing, or owned by another user", async () => {
			mocks.aiProviderFindFirst.mockResolvedValueOnce(null);
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "recommendation", providerId: "foreign-provider" }),
				}),
			);

			expect(res.status).toBe(400);
			expect(mocks.aiProviderFindFirst).toHaveBeenCalledWith({
				where: expect.objectContaining({ id: "foreign-provider", createdBy: "u-admin", enabled: true }),
				select: expect.objectContaining({ createdBy: true, baseUrl: true, type: true }),
			});
			expect(mocks.setManySettings).not.toHaveBeenCalled();
		});

		it("lets another administrator change the mode while the provider stays the one already saved", async () => {
			// The page sends the provider it shows. Saved by a colleague, it is not this administrator's own: the
			// ownership check refused the whole save, so only the administrator who chose the provider could change the mode.
			mocks.getSetting.mockImplementation(async (key: string) => {
				if (key === "ai.ops.mode") return "recommendation";
				if (key === "ai.ops.provider") return "provider-of-a-colleague";
				return "";
			});
			mocks.aiProviderFindFirst.mockResolvedValue(null);
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "autonomous", providerId: "provider-of-a-colleague" }),
				}),
			);

			expect(res.status).toBe(200);
			expect(mocks.setManySettings).toHaveBeenCalledWith([{ key: "ai.ops.mode", value: "autonomous" }], "u-admin");
			expect(await res.json()).toMatchObject({ mode: "autonomous", providerId: "provider-of-a-colleague" });
			expect(mocks.auditUserAction).toHaveBeenCalledWith("u-admin", "ai.ops.settings.update", expect.objectContaining({ providerId: null }), undefined, null);
		});

		it("rejects an invalid providerId pattern with 400", async () => {
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "recommendation", providerId: "bad space!" }),
				}),
			);
			expect(res.status).toBe(400);
			expect(mocks.setManySettings).not.toHaveBeenCalled();
		});

		it("rejects an invalid mode value with 400", async () => {
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "garbage" }),
				}),
			);
			expect(res.status).toBe(400);
			expect(mocks.setManySettings).not.toHaveBeenCalled();
		});

		it("accepts an empty providerId to clear the stored value", async () => {
			mocks.getSetting.mockImplementation(async (key: string) => {
				if (key === "ai.ops.mode") return "autonomous";
				if (key === "ai.ops.provider") return "anthropic";
				return "";
			});
			const res = await settingsRoute.PATCH(
				new Request("http://local/api/ai/ops/settings", {
					method: "PATCH",
					body: JSON.stringify({ mode: "recommendation", providerId: "" }),
				}),
			);
			expect(res.status).toBe(200);
			expect(mocks.setManySettings).toHaveBeenCalledWith([{ key: "ai.ops.mode", value: "recommendation" }, { key: "ai.ops.provider", value: "" }, { key: "ai.ops.providerBinding", value: "" }], "u-admin");
			const body = await res.json();
			expect(body.providerId).toBeNull();
		});
	});
});
