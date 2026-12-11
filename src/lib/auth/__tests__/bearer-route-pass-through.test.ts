import { describe, expect, it } from "vitest";

import { canRouteValidateBearerToken } from "@/lib/auth/bearer-route-policy";

describe("Round 14 full-system audit regressions", () => {
	it("restricts edge Bearer pass-through strictly to routes and methods that validate API tokens", () => {
		expect(canRouteValidateBearerToken("/api/servers", "GET")).toBe(true);
		expect(canRouteValidateBearerToken("/api/webdav/node_1/docs/file.txt", "PUT")).toBe(true);
		expect(canRouteValidateBearerToken("/api/images/upload", "POST")).toBe(true);
		expect(canRouteValidateBearerToken("/api/status", "GET")).toBe(true);

		expect(canRouteValidateBearerToken("/api/users", "POST")).toBe(false);
		expect(canRouteValidateBearerToken("/api/teams", "PATCH")).toBe(false);
		expect(canRouteValidateBearerToken("/api/backups", "POST")).toBe(false);
		expect(canRouteValidateBearerToken("/api/system/export", "POST")).toBe(false);
	});
});
