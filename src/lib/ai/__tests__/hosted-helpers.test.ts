import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for the AI hosted-action helpers.
 *
 * Two of these decide what the assistant is allowed to touch:
 *
 *   - `requiredPermissionForAction` maps a tool name to the permission checked
 *     before it runs. Its **default is `server:ssh`** — the most privileged
 *     answer — so an unrecognised or newly added tool fails closed rather than
 *     inheriting a read permission. That default is the important assertion, and
 *     it must never be relaxed to something like `ai:chat`.
 *   - `resolveServerId` / `resolvePlaybookId` turn free-text model output
 *     ("restart the web box") into an id. They must filter by team *inside* the
 *     query, because the fuzzy `contains` match is driven by attacker-influenced
 *     chat text: an unfiltered lookup would let a prompt name another tenant's
 *     host and receive a usable id back.
 *
 * `team-scope` stays real so the filters are production shapes. Note the two
 * resolvers deliberately differ on the sessionless fallback — servers fall back
 * to `{ teamId: null }` (quarantined legacy rows) while playbooks fall back to
 * `{}` — and both branches are pinned so the asymmetry is a recorded decision.
 */
const mocks = vi.hoisted(() => ({
	serverFindFirst: vi.fn(),
	serverFindMany: vi.fn(),
	playbookFindFirst: vi.fn(),
	playbookFindMany: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
	prisma: {
		server: { findFirst: mocks.serverFindFirst, findMany: mocks.serverFindMany },
		playbook: { findFirst: mocks.playbookFindFirst, findMany: mocks.playbookFindMany },
	},
}));

import {
	SERVERLESS_ACTION_TYPES,
	isHostedActionType,
	permissionDeniedMessage,
	requiredPermissionForAction,
	resolvePlaybookId,
	resolveServerId,
	sessionForTeamScope,
} from "../hosted-helpers";

const operator = { userId: "u_1", roles: ["operator"] as never, currentTeamId: "team_1" };
const admin = { userId: "admin", roles: ["admin"] as never, currentTeamId: null };

describe("requiredPermissionForAction", () => {
	it.each([
		["list_servers", "server:read"],
		["list_backups", "backup:read"],
		["run_playbook", "playbook:run"],
		["query_traffic", "health:read"],
		["list_scheduled_tasks", "command:read"],
		["list_command_templates", "command:read"],
		["create_automation_task", "command:create"],
		["manage_cron", "command:create"],
		["search_knowledge", "ai:chat"],
	])("maps %s to %s", (action, permission) => {
		expect(requiredPermissionForAction(action)).toBe(permission);
	});

	// list_files / search_files / read_file read arbitrary absolute paths on the
	// VPS as its SSH user; storage:read only ever covered storage-node roots.
	it.each(["execute_command", "restart_service", "modify_config", "deploy_docker", "read_logs", "get_status", "list_files", "search_files", "read_file"])(
		"requires server:ssh for the executing action %s",
		(action) => {
			expect(requiredPermissionForAction(action)).toBe("server:ssh");
		},
	);

	it("fails closed on an unknown action rather than granting a read permission", () => {
		// A tool added to the catalogue but forgotten here inherits the most
		// privileged answer, so the omission shows up as a denial in testing
		// instead of as an unguarded capability in production.
		expect(requiredPermissionForAction("some_new_tool")).toBe("server:ssh");
		expect(requiredPermissionForAction("")).toBe("server:ssh");
	});

	it("names the required permission in the fallback denial message", () => {
		expect(permissionDeniedMessage("some_new_tool")).toContain("server:ssh");
	});

	it("produces a denial message for every mapped action", () => {
		for (const action of [
			"list_servers", "list_backups", "run_playbook", "query_traffic",
			"list_scheduled_tasks", "manage_cron", "search_knowledge",
			"list_files", "search_files", "read_file", "execute_command",
		]) {
			expect(permissionDeniedMessage(action)).toBeTruthy();
		}
	});
});

describe("isHostedActionType and SERVERLESS_ACTION_TYPES", () => {
	it("accepts a known action and rejects an unknown one", () => {
		expect(isHostedActionType("execute_command")).toBe(true);
		expect(isHostedActionType("rm_rf_slash")).toBe(false);
	});

	it("keeps every serverless action inside the hosted-action catalogue", () => {
		// A member of the serverless set that is not a hosted action type would be
		// unreachable — the entry point rejects it before the serverless
		// dispatcher ever sees it.
		for (const action of SERVERLESS_ACTION_TYPES) {
			expect(isHostedActionType(action)).toBe(true);
		}
	});

	it("does not list any command-executing action as serverless", () => {
		// Serverless actions skip the SSH path entirely; an executing action in
		// this set would bypass the approval and host-key machinery.
		for (const action of ["execute_command", "restart_service", "modify_config", "deploy_docker"]) {
			expect(SERVERLESS_ACTION_TYPES.has(action)).toBe(false);
		}
	});
});

describe("sessionForTeamScope", () => {
	it("normalises a missing currentTeamId to null", () => {
		expect(sessionForTeamScope({ userId: "u", roles: ["viewer"] as never })).toEqual({
			userId: "u",
			roles: ["viewer"],
			currentTeamId: null,
		});
	});

	it("returns null for an absent session instead of a partly-built object", () => {
		expect(sessionForTeamScope(null)).toBeNull();
		expect(sessionForTeamScope(undefined)).toBeNull();
	});
});

describe("resolveServerId", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.serverFindFirst.mockReset();
		mocks.serverFindFirst.mockResolvedValue(null);
		mocks.serverFindMany.mockReset();
		mocks.serverFindMany.mockResolvedValue([]);
	});

	it("checks an explicit id against the caller's team", async () => {
		mocks.serverFindFirst.mockResolvedValue({ id: "srv_1" });
		await expect(resolveServerId({ serverId: " srv_1 " }, operator)).resolves.toBe("srv_1");
		expect(mocks.serverFindFirst).toHaveBeenCalledWith({
			where: { id: "srv_1", AND: [{ teamId: "team_1" }, { team: { deletedAt: null }, OR: [
				{ userAccess: { none: { userId: operator.userId } } },
				{ userAccess: { some: { userId: operator.userId, canRead: true } } },
			] }] },
			select: { id: true },
		});
	});

	it("returns null for another team's id rather than the id itself", async () => {
		// The model can name any id; the answer has to come from the scoped query,
		// never be echoed back from the arguments.
		mocks.serverFindFirst.mockResolvedValue(null);
		await expect(resolveServerId({ serverId: "srv_other_team" }, operator)).resolves.toBeNull();
	});

	it("applies the team filter to the name/host search too", async () => {
		mocks.serverFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "srv_1", name: "web-1", host: "h" }]);
		await expect(resolveServerId({ serverQuery: "web" }, operator)).resolves.toBe("srv_1");
		const [exact, partial] = mocks.serverFindMany.mock.calls.map((call) => call[0].where as { AND: unknown[] });
		expect(exact!.AND[0]).toMatchObject({ AND: [{ teamId: "team_1" }, expect.anything()] });
		expect(exact!.AND[1]).toEqual({ OR: [{ id: "web" }, { name: "web" }, { host: "web" }] });
		expect(partial!.AND[0]).toMatchObject({ AND: [{ teamId: "team_1" }, expect.anything()] });
		expect(partial!.AND[1]).toEqual({
			OR: [{ name: { contains: "web", mode: "insensitive" } }, { host: { contains: "web", mode: "insensitive" } }],
		});
	});

	it("takes a name or address for one server or none, never the first of several", async () => {
		// findFirst over "contains" returned whichever of web-1 and web-2 the database listed first: a status was
		// read from, or a restart proposed for, a server nobody had named. "%" fitted every server.
		const web1 = { id: "srv_1", name: "web-1", host: "10.0.0.1" };
		const web2 = { id: "srv_2", name: "web-2", host: "10.0.0.2" };
		mocks.serverFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([web1, web2]);
		await expect(resolveServerId({ serverQuery: "web" }, operator)).rejects.toThrow(/web-1 \(10\.0\.0\.1, id srv_1\); web-2 \(10\.0\.0\.2, id srv_2\)/);

		// The exact name wins over servers that merely contain it.
		mocks.serverFindMany.mockReset();
		mocks.serverFindMany.mockResolvedValueOnce([{ id: "srv_web", name: "web", host: "10.0.0.9" }]);
		await expect(resolveServerId({ serverQuery: "web" }, operator)).resolves.toBe("srv_web");
		expect(mocks.serverFindMany).toHaveBeenCalledTimes(1);

		// Wildcards are text, not patterns.
		mocks.serverFindMany.mockReset();
		mocks.serverFindMany.mockResolvedValue([]);
		await expect(resolveServerId({ serverQuery: "%" }, operator)).resolves.toBeNull();
		expect((mocks.serverFindMany.mock.calls[1]![0].where as { AND: [unknown, { OR: Array<{ name?: { contains: string } }> }] }).AND[1].OR[0]!.name!.contains).toBe("\\%");
	});

	it("quarantines legacy rows for a sessionless caller", async () => {
		await resolveServerId({ serverId: "srv_1" }, null);
		expect(mocks.serverFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "srv_1", teamId: null } }),
		);
	});

	it("lets a platform manager resolve servers across live customers", async () => {
		mocks.serverFindFirst.mockResolvedValue({ id: "srv_1" });
		await resolveServerId({ serverId: "srv_1" }, admin);
		expect(mocks.serverFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "srv_1", team: { isNot: { deletedAt: { not: null } } } } }),
		);
	});

	it("returns null without querying when neither id nor query is usable", async () => {
		await expect(resolveServerId({}, operator)).resolves.toBeNull();
		await expect(resolveServerId({ serverQuery: "   " }, operator)).resolves.toBeNull();
		await expect(resolveServerId({ serverId: 42 as unknown as string }, operator)).resolves.toBeNull();
		expect(mocks.serverFindFirst).not.toHaveBeenCalled();
		expect(mocks.serverFindMany).not.toHaveBeenCalled();
	});

	it("prefers an explicit id over a query and does not fall back on a miss", async () => {
		// Falling through to the fuzzy search after a failed id lookup would let a
		// foreign id smuggle in a same-named server from the caller's own team,
		// silently retargeting the action.
		mocks.serverFindFirst.mockResolvedValue(null);
		await expect(resolveServerId({ serverId: "srv_other", serverQuery: "web" }, operator)).resolves.toBeNull();
		expect(mocks.serverFindFirst).toHaveBeenCalledTimes(1);
		expect(mocks.serverFindMany).not.toHaveBeenCalled();
	});
});

describe("resolvePlaybookId", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.playbookFindFirst.mockReset();
		mocks.playbookFindFirst.mockResolvedValue(null);
	});

	it("checks an explicit id under the strict playbook filter", async () => {
		mocks.playbookFindFirst.mockResolvedValue({ id: "pb_1", name: "deploy" });
		await expect(resolvePlaybookId({ playbookId: "pb_1" }, operator)).resolves.toEqual({ id: "pb_1", name: "deploy" });
		expect(mocks.playbookFindFirst).toHaveBeenCalledWith({
			where: { id: "pb_1", teamId: "team_1", team: { deletedAt: null } },
			select: { id: true, name: true, steps: true, enabled: true, teamId: true, chainRetry: true },
		});
	});

	it("resolves a name to one playbook or none, never to the newest of several", async () => {
		// A name used to take the most recently updated of everything containing the text, so the confirmed card could
		// name one playbook and run another (and "%" matched them all).
		mocks.playbookFindMany.mockReset();
		mocks.playbookFindMany.mockResolvedValueOnce([{ id: "pb_1", name: "deploy web" }]);
		await expect(resolvePlaybookId({ playbookName: "deploy web" }, operator)).resolves.toEqual({ id: "pb_1", name: "deploy web" });
		expect(mocks.playbookFindMany.mock.calls[0]![0].where.AND[0]).toEqual({ teamId: "team_1", team: { deletedAt: null } });

		// Two playbooks with that exact name: ask, do not pick.
		mocks.playbookFindMany.mockResolvedValueOnce([{ id: "a", name: "deploy" }, { id: "b", name: "deploy" }]);
		await expect(resolvePlaybookId({ playbookName: "deploy" }, operator)).resolves.toBeNull();

		// No exact name: one partial match is used, several are refused, and wildcards are literal.
		mocks.playbookFindMany.mockReset();
		mocks.playbookFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "x", name: "deploy web" }]);
		await expect(resolvePlaybookId({ playbookName: "web" }, operator)).resolves.toEqual({ id: "x", name: "deploy web" });
		mocks.playbookFindMany.mockReset();
		mocks.playbookFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "x", name: "a" }, { id: "y", name: "b" }]);
		await expect(resolvePlaybookId({ playbookName: "%" }, operator)).resolves.toBeNull();
		expect(mocks.playbookFindMany.mock.calls[1]![0].where.AND[1]).toEqual({ name: { contains: "\\%" } });
	});

	it("returns null without querying when no identifier is given", async () => {
		await expect(resolvePlaybookId({}, operator)).resolves.toBeNull();
		await expect(resolvePlaybookId({ playbookName: "  " }, operator)).resolves.toBeNull();
		expect(mocks.playbookFindFirst).not.toHaveBeenCalled();
	});

	it("applies no filter for a sessionless caller, unlike resolveServerId", async () => {
		// Recorded asymmetry: playbooks fall back to `{}` where servers fall back
		// to `{ teamId: null }`. Every request path supplies a session, so this
		// branch is reachable only from internal callers.
		await resolvePlaybookId({ playbookId: "pb_1" }, null);
		expect(mocks.playbookFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "pb_1" } }),
		);
	});
});


describe("hosted session permissions", () => {
	it("keeps explicit grants and explicit empty grants when normalizing a session", () => {
		expect(sessionForTeamScope({ userId: "u1", roles: [], permissions: ["command:create"] }))
			.toEqual({ userId: "u1", roles: [], permissions: ["command:create"], currentTeamId: null });
		expect(sessionForTeamScope({ ...operator, permissions: [] })?.permissions).toEqual([]);
	});
});
