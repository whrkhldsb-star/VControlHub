import { describe, expect, it } from "vitest";

import { canRouteValidateBearerToken } from "@/lib/auth/bearer-route-policy";

describe("bearer route pass through", () => {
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

  it("takes tokens for submitting, previewing and cancelling commands while reserving review for people", () => {
    expect(canRouteValidateBearerToken("/api/mcp", "POST")).toBe(true);

    expect(canRouteValidateBearerToken("/api/commands", "POST")).toBe(true);
    expect(canRouteValidateBearerToken("/api/commands", "PATCH")).toBe(true);
    expect(canRouteValidateBearerToken("/api/commands/preview", "POST")).toBe(true);
    expect(canRouteValidateBearerToken("/api/servers/srv_1/services", "POST")).toBe(true);
    expect(canRouteValidateBearerToken("/api/commands/review", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/alert-rules", "PATCH")).toBe(true);
    expect(canRouteValidateBearerToken("/api/alert-rules", "PUT")).toBe(false);
    // Neither a look-alike path nor another method of the endpoint itself.
    expect(canRouteValidateBearerToken("/api/mcp/tools", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcpx", "POST")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcp", "DELETE")).toBe(false);
    expect(canRouteValidateBearerToken("/api/mcp", "PUT")).toBe(false);
  });

  it("matches one resource per parameter and gives literal routes precedence over resource IDs", () => {
    expect(canRouteValidateBearerToken("/api/files/file-1/versions/v1/restore", "post")).toBe(true);
    expect(canRouteValidateBearerToken("/api/files/file-1", "PATCH")).toBe(true);
    expect(canRouteValidateBearerToken("/api/files/operations", "POST")).toBe(true);
    expect(canRouteValidateBearerToken("/api/files/operations", "PATCH")).toBe(false);
    expect(canRouteValidateBearerToken("/api/files/preferences", "PATCH")).toBe(false);
    expect(canRouteValidateBearerToken("/api/images/upload", "DELETE")).toBe(false);
    expect(canRouteValidateBearerToken("/api/images/upload/init", "DELETE")).toBe(false);
    for (const id of ["", "abc/def", "abc%2Fdef", "..", "%2e%2e", "a\\b"]) {
      expect(canRouteValidateBearerToken("/api/servers/" + id + "/services", "POST")).toBe(false);
    }
  });
});
