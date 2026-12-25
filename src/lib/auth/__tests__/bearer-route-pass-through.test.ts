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

  it("takes a token on a POST to the MCP endpoint and still refuses it on every other command write", () => {
    expect(canRouteValidateBearerToken("/api/mcp", "POST")).toBe(true);

    // The command routes the endpoint reuses stay closed to tokens for writing: only the MCP tools may submit.
    expect(canRouteValidateBearerToken("/api/commands", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/commands", "PATCH")).toBe(false);
    expect(canRouteValidateBearerToken("/api/commands/preview", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/commands/review", "POST")).toBe(false);
    // Neither a look-alike path nor another method of the endpoint itself.
    expect(canRouteValidateBearerToken("/api/mcp/tools", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcpx", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcp", "DELETE")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcp", "PUT")).toBe(false);
  });
});
