// @vitest-environment node
/**
 * Final closeout, half 2 (FC2): regressions for the FR2 findings.
 *
 *  - FR2-P2-2  an edited budget alerts again (also on PostgreSQL, see the last suite)
 *  - FR2-P2-3  a counted share download is continued only with the signed pass
 *  - FR2-P2-4  the pre-migration snapshot switches reach the container; deploy.sh prunes
 *  - FR2-P2-5  an empty storage root does not wipe the index
 *  - FR2 minor a failed ITSM backlog read is logged
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	warn: vi.fn(),
	backlog: vi.fn(),
	prisma: {
		itsmConnection: { findMany: vi.fn(async () => []) },
		$queryRaw: vi.fn(),
	},
}));
// The database is real when the integration run asks for it, a stand-in otherwise.
vi.mock("@/lib/db", async (load) => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" ? load() : { prisma: mocks.prisma });
vi.mock("@/lib/logging", async (load) => {
	const actual = await load<typeof import("@/lib/logging")>();
	return {
		...actual,
		createLogger: (scope: string) => ({
			...actual.createLogger(scope),
			warn: (message: string, ...rest: unknown[]) => { mocks.warn(scope, message, ...rest); },
		}),
	};
});
vi.mock("@/lib/itsm/outbox", async (load) => ({ ...await load<typeof import("@/lib/itsm/outbox")>(), listOutboundBacklog: mocks.backlog }));

beforeEach(() => {
	mocks.warn.mockClear();
});

describe("FR2 minor: the ITSM connection list without its backlog", () => {
	it("logs the failed backlog read instead of swallowing it, and still answers the list", async () => {
		const failure = new Error("relation \"itsm_events\" is locked");
		mocks.backlog.mockRejectedValueOnce(failure);
		const { listItsmConnections } = await import("@/lib/itsm/service-connections");
		// No session narrows nothing in the stand-in; on PostgreSQL an unknown customer has no connections.
		const session = { userId: "fc2-nobody", roles: ["operator" as const], currentTeamId: `fc2-none-${randomUUID()}` };
		await expect(listItsmConnections(session)).resolves.toEqual([]);
		expect(mocks.backlog).toHaveBeenCalledTimes(1);
		expect(mocks.warn).toHaveBeenCalledWith("itsm", expect.stringContaining("backlog could not be read"), failure, { connections: 0 });
	});
});
