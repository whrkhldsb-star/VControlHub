import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostedActionSession } from "@/lib/ai/hosted-helpers";
import { UBUNTU_2204, WINDOWS_CHINESE } from "@/lib/server-services/__tests__/listing-fixtures";

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), watchFindMany: vi.fn(), run: vi.fn(), createCommandRequest: vi.fn() }));

vi.mock("@/lib/db", () => ({
	prisma: {
		server: { findFirst: mocks.findFirst },
		serverServiceWatch: { findMany: mocks.watchFindMany, updateMany: vi.fn(async () => ({ count: 0 })) },
		$transaction: async () => undefined,
	},
	isUniqueViolation: () => false,
}));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.run }));
vi.mock("@/lib/command/service", () => ({ createCommandRequest: mocks.createCommandRequest, cancelCommandRequest: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn(), auditSystemAction: vi.fn() }));
vi.mock("@/lib/playbook/service", () => ({ assertPlaybookCommandStepsInScope: vi.fn(), runPlaybook: vi.fn(), reconcileTerminalPlaybookJobs: vi.fn() }));
vi.mock("@/lib/scheduled-task/service", () => ({ listScheduledTasks: vi.fn(), createScheduledTask: vi.fn(), computeNextRun: vi.fn() }));

const { executeSafeAction } = await import("@/lib/ai/hosted-safe-actions");
const { getOpenAIToolsFormat, getToolByName } = await import("@/lib/ai/hosted-tools");
const { missingHostedPermission, windowsSupportsAction } = await import("@/lib/ai/hosted-helpers");
const { encodePowerShellProgram } = await import("@/lib/command/template-command");
const { SYSTEMD_LIST_PROGRAM } = await import("@/lib/server-services/systemd");
const { WINDOWS_LIST_SCRIPT } = await import("@/lib/server-services/windows");

const session = { userId: "u-1", roles: [], permissions: ["server:read", "command:read", "ai:chat"], currentTeamId: "team-a" } as HostedActionSession;
const linux = {
	id: "srv-1", name: "web-1", teamId: "team-a", enabled: true, operatingSystem: "LINUX", managementMode: "AGENT",
	connectionType: "PASSWORD", password: "x", sshKey: null, osDialect: null, username: "deploy",
};
const windows = { ...linux, id: "srv-2", name: "win-1", operatingSystem: "WINDOWS" };
const read = (stdout: string) => ({ ok: true, transport: "agent", result: { stdout, stderr: "", exitCode: 0 } });

const run = (actionType: string, server: typeof linux, params: Record<string, unknown> = {}, actor = session) => {
	mocks.findFirst.mockResolvedValue(server);
	return executeSafeAction({ actionType, serverId: server.id, teamId: server.teamId, params }, { session: actor, locale: "en" });
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.watchFindMany.mockResolvedValue([{
		id: "w-1", name: "nginx.service", state: "running", exitCode: null, seenAt: new Date(), downSince: null, downCount: 0, resting: false,
		restCommandId: null, checkedAt: null, checkError: null, updatedAt: new Date(),
	}]);
	mocks.run.mockResolvedValue(read(UBUNTU_2204));
});

describe("the assistant's service reads", () => {
	it("[AI-SVC] lists what needs attention and the watched services of a Linux server through the services page's read", async () => {
		const result = await run("list_services", linux);
		expect(result.success).toBe(true);
		const data = result.data as { services: Array<{ name: string }>; counts: Record<string, number>; show: string; serviceManager: string };
		expect(data).toMatchObject({ serviceManager: "systemd", show: "attention_and_watched", counts: { attention: 2, watched: 1 } });
		expect(data.services.map((service) => service.name)).toEqual(["app-worker.service", "php8.1-fpm.service", "nginx.service"]);
		// The page's own program over the direct channel, and nothing filed.
		expect(mocks.run).toHaveBeenCalledOnce();
		expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ command: SYSTEMD_LIST_PROGRAM }));
		expect(mocks.createCommandRequest).not.toHaveBeenCalled();
	});

	it("[AI-SVC] lists a Windows server's services through the Agent, the failed automatic one first", async () => {
		mocks.run.mockResolvedValue(read(WINDOWS_CHINESE));
		mocks.watchFindMany.mockResolvedValue([]);
		const result = await run("list_services", windows, { show: "all" });
		const data = result.data as { services: Array<Record<string, unknown>>; serviceManager: string };
		expect(data.serviceManager).toBe("windows");
		expect(data.services[0]).toMatchObject({ name: "MSSQL$SQLEXPRESS", state: "failed", attention: "exit_code", exitCode: 1067 });
		expect(data.services.find((service) => service.name === "VControlHubAgent")).toMatchObject({ platformOwn: true, actions: [] });
		expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ command: encodePowerShellProgram(WINDOWS_LIST_SCRIPT) }));
		expect(windowsSupportsAction("list_services") && windowsSupportsAction("read_service_log")).toBe(true);
	});

	it("[AI-SVC] keeps three hundred services out of the context and says how to find the rest", async () => {
		mocks.watchFindMany.mockResolvedValue([]);
		mocks.run.mockResolvedValue(read(JSON.stringify(Array.from({ length: 300 }, (_, index) => ({
			Name: `Svc${String(index).padStart(3, "0")}`, DisplayName: `Service ${index}`, State: "Running", StartMode: "Auto", Delayed: false,
			ExitCode: 0, SpecificExitCode: 0, Since: "2026-12-04T13:39:57.7335280Z",
		})))));
		const data = (await run("list_services", windows, { show: "all" })).data as { services: unknown[]; matching: number; truncated: boolean; more: string };
		expect(data).toMatchObject({ matching: 300, truncated: true });
		expect(data.services).toHaveLength(30);
		expect(data.more).toBe("Only the first 30 of 300 are listed: find one by name or description with query, or choose another list with show (limit at most 60).");
		expect(((await run("list_services", windows, { show: "all", limit: 500 })).data as { services: unknown[] }).services).toHaveLength(60);
		expect(JSON.stringify((await run("list_services", windows, { show: "all" })).data).length).toBeLessThan(12_000);
	});

	it("[AI-SVC] reads a service's newest log lines on both systems, masked", async () => {
		mocks.run.mockResolvedValue(read(Array.from({ length: 120 }, (_, line) => `Dec 23 01:00:00 web-1 nginx[1]: line ${line} password=hunter2`).join("\n")));
		const linuxLog = (await run("read_service_log", linux, { serviceName: "nginx.service", lines: 2 })).data as { text: string; order: string; truncated: boolean };
		expect(linuxLog).toMatchObject({ order: "newest_last", truncated: true });
		expect(linuxLog.text).toContain("line 119");
		expect(linuxLog.text).not.toContain("line 117");
		expect(linuxLog.text).not.toContain("hunter2");
		mocks.run.mockResolvedValue(read("== System / Service Control Manager ==\nnewest\nolder\n== Application / W3SVC ==\ncrash"));
		const windowsLog = (await run("read_service_log", windows, { serviceName: "W3SVC", lines: 1 })).data as { text: string; order: string };
		expect(windowsLog).toMatchObject({ order: "newest_first", text: "== System / Service Control Manager ==\nnewest\n== Application / W3SVC ==\ncrash" });
		// Fifty long lines of the first part do not push out the crash in the second.
		const manager = Array.from({ length: 50 }, (_, line) => `event ${line} ${"x".repeat(180)}`).join("\n");
		mocks.run.mockResolvedValue(read(`== System / Service Control Manager ==\n${manager}\n== Application / W3SVC ==\nSystem.OutOfMemoryException\n${"y".repeat(300)}`));
		const long = (await run("read_service_log", windows, { serviceName: "W3SVC" })).data as { text: string; truncated: boolean };
		expect(long.truncated).toBe(true);
		expect(long.text).toContain("event 0 ");
		expect(long.text).toContain("System.OutOfMemoryException");
		expect(long.text.length).toBeLessThanOrEqual(6_001);
		expect(mocks.createCommandRequest).not.toHaveBeenCalled();
	});

	it("[AI-SVC] says a service manager it cannot read is not supported, and a log needs command:read", async () => {
		mocks.run.mockResolvedValue(read("@@vch-no-systemd@@"));
		const unsupported = await run("list_services", linux);
		expect(unsupported).toMatchObject({ success: false, data: null });
		expect(unsupported.error).toContain("service manager is not supported");
		const reader: HostedActionSession = { ...session, permissions: ["server:read"] };
		mocks.run.mockClear();
		expect((await run("read_service_log", linux, { serviceName: "nginx.service" }, reader)).success).toBe(false);
		expect(mocks.run).not.toHaveBeenCalled();
	});

	it("[AI-SVC] offers both reads auto-approved, each to whom the services page shows it", async () => {
		const offered = (actor: HostedActionSession) => getOpenAIToolsFormat("ASSISTED", (tool) => !missingHostedPermission(actor, tool.actionType)).map((tool) => tool.function.name);
		expect(offered(session)).toEqual(expect.arrayContaining(["list_services", "read_service_log"]));
		const reader: HostedActionSession = { ...session, permissions: ["server:read"] };
		expect(offered(reader)).toContain("list_services");
		expect(offered(reader)).not.toContain("read_service_log");
		for (const name of ["list_services", "read_service_log"]) expect(getToolByName(name)).toMatchObject({ autoApproved: true, riskLevel: "low" });
		expect(getOpenAIToolsFormat("PLAN_ONLY").map((tool) => tool.function.name)).toContain("list_services");
	});
});
