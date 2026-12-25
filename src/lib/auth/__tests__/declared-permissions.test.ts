import { afterEach, describe, expect, it } from "vitest";

import {
  loadSidebarDeclaredPermissions,
  resetDeclaredPermissionsCache,
} from "../declared-permissions";

describe("loadSidebarDeclaredPermissions", () => {
  afterEach(() => {
    resetDeclaredPermissionsCache();
  });

  it("returns an empty permission list for hrefs that are not present in the catalog", () => {
    const result = loadSidebarDeclaredPermissions(["/totally-unknown"]);
    expect(result["/totally-unknown"]).toEqual([]);
  });

  it("returns the route-admission permissions for a sidebar href backed by a page.tsx", () => {
    // `/files` has optional storage/share controls, but entering the page
    // itself only requires storage:read.
    const result = loadSidebarDeclaredPermissions(["/files"]);
    expect(result["/files"]).toEqual(["storage:read"]);
  });

  it("[U5-04] offers the cost page only to cost readers, whatever server reads its links use", () => {
    const result = loadSidebarDeclaredPermissions(["/cost-summary"]);
    expect(result["/cost-summary"]).toEqual(["cost:read"]);
  });

  it("returns an empty list for hrefs whose page declares no permissions (e.g. /dashboard)", () => {
    const result = loadSidebarDeclaredPermissions(["/dashboard"]);
    expect(result["/dashboard"]).toEqual([]);
  });

  it("admits platform-only pages through a platform-only permission", () => {
    const result = loadSidebarDeclaredPermissions(["/monitoring", "/health", "/vps-status"]);
    expect(result["/monitoring"]).toEqual(["team:manage"]);
    expect(result["/health"]).toEqual(["team:manage"]);
    expect(result["/vps-status"]).toEqual(["health:read"]);
  });

  it("preserves the full sidebar list when given multiple hrefs", () => {
    const result = loadSidebarDeclaredPermissions(["/dashboard", "/audit", "/users"]);
    expect(Object.keys(result).sort()).toEqual(["/audit", "/dashboard", "/users"]);
    // Entering the directory needs only user:read; managing is an in-page control.
    expect(result["/users"]).toEqual(["user:read"]);
  });
});
