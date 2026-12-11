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

const { db } = vi.hoisted(() => {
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
import {
	annotateControlPlane,
	assertControlPlaneActionAllowed,
	classifyControlPlane,
	ControlPlaneTargetError,
	findAddressedContainer,
	hubSelfIdentity,
} from "@/lib/docker/self-protection";

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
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
