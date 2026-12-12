import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError, ForbiddenError } from "@/lib/errors";
import { getQuickServiceJobStatesAction } from "../actions";

const { authorize, read } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/auth/authorization", async original => ({ ...await original<typeof import("@/lib/auth/authorization")>(), requirePermission: authorize }));
vi.mock("@/lib/quick-service/job-status-query", () => ({ readQuickServiceJobStates: read }));

describe("Quick Services job-state action", () => {
	beforeEach(() => vi.clearAllMocks());
	it.each([[new ForbiddenError(), 403], [new AuthError(), 401]] as const)("returns an expected refusal before reading jobs", async (error, status) => {
		authorize.mockRejectedValueOnce(error);
		await expect(getQuickServiceJobStatesAction(["job"])).resolves.toEqual({ accessDenied: true, status });
		expect(read).not.toHaveBeenCalled();
	});
	it("propagates redirects and unexpected errors and preserves the successful jobs envelope", async () => {
		for (const error of [Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" }), new Error("session unavailable")]) {
			authorize.mockRejectedValueOnce(error);
			await expect(getQuickServiceJobStatesAction(["job"])).rejects.toBe(error);
		}
		authorize.mockResolvedValueOnce({ userId: "u", roles: [], permissions: ["docker:manage"], currentTeamId: "team" });
		read.mockResolvedValueOnce([{ id: "job", status: "running" }]);
		await expect(getQuickServiceJobStatesAction(["job"])).resolves.toEqual({ jobs: [{ id: "job", status: "running" }] });
		expect(read).toHaveBeenCalledWith(["job"], expect.objectContaining({ userId: "u", seesEveryError: false }));
	});
});
