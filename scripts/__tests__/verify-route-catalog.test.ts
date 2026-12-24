// @vitest-environment node
import { describe, expect, it } from "vitest";

import { DECIDES_INSIDE, OPEN_METHODS, routeProblems, type ApiRoute } from "../verify-route-catalog";

/** The reviewed routes as they are, so that only the route under test can be at fault. */
const reviewed = [
  ...Object.entries(OPEN_METHODS).map(([path, methods]) => route({ path, methods: [...methods], guardMode: path === "/api/docs/openapi" ? "withApiRoute" : "bearer" })),
  ...Object.entries(DECIDES_INSIDE).map(([path, methods]) => route({ path, methods: [...methods] })),
];

function route(overrides: Partial<ApiRoute>): ApiRoute {
  const methods = overrides.methods ?? ["GET"];
  return {
    path: "/api/sample", file: "src/app/api/sample/route.ts", methods, guardMode: "withApiRoute", declaredPermissions: [],
    methodPermissions: Object.fromEntries(methods.map((method) => [method, []])),
    // What a method asks for before its handler runs: here everything it names.
    methodPermissionGroups: Object.fromEntries(Object.entries(overrides.methodPermissions ?? {}).map(([method, asked]) => [method, asked.length ? [asked] : []])),
    ...overrides,
  };
}

const problems = (overrides: Partial<ApiRoute>, source = "") => routeProblems([...reviewed, route(overrides)], () => source);
const withReviewed = (path: string, overrides: Partial<ApiRoute>) =>
  routeProblems(reviewed.map((one) => (one.path === path ? { ...one, ...overrides } : one)), () => "");

describe("routes and their permissions", () => {
  it("accepts reviewed routes and one whose methods all ask for a permission", () => {
    expect(problems({ methods: ["DELETE", "GET"], declaredPermissions: ["server:read"], methodPermissions: { GET: ["server:read"], DELETE: ["server:read"] } })).toEqual([]);
  });

  it("names the method that is open while its sibling is guarded", () => {
    expect(problems({ methods: ["DELETE", "GET"], declaredPermissions: ["server:read"], methodPermissions: { GET: ["server:read"], DELETE: [] } }))
      .toEqual([expect.stringMatching(/^DELETE \/api\/sample asks for no permission/)]);
  });

  it("names a method that looks at a permission but admits everybody who is signed in", () => {
    const looks = { methods: ["DELETE"], declaredPermissions: ["audit:read"], methodPermissions: { DELETE: ["audit:read" as const] }, methodPermissionGroups: { DELETE: [] } };
    expect(problems(looks)).toEqual([expect.stringMatching(/^DELETE \/api\/sample looks at a permission but lets everybody in/)]);
    expect(withReviewed("/api/search", { methodPermissions: { GET: ["server:read"] }, methodPermissionGroups: { GET: [["server:read"]] } }))
      .toEqual([expect.stringMatching(/^GET \/api\/search asks for a permission first: take it off/)]);
  });

  it("refuses a route that names a permission without asking for it", () => {
    const named = { declaredPermissions: ["server:read", "server:write"], methodPermissions: { GET: ["server:read" as const] } };
    expect(problems(named)).toEqual(["/api/sample names server:write, and none of its methods asks for it"]);
    expect(problems(named, 'withApiRoute(request, { permission: "server:read", optionalTokenPermissions: ["server:write"] })')).toEqual([]);
  });

  it("refuses a route without a recognised guard, and one without a method", () => {
    expect(problems({ guardMode: "unspecified", methodPermissions: { GET: ["server:read"] } })).toEqual([expect.stringContaining('has the guard "unspecified"')]);
    expect(problems({ methods: [] })).toEqual(["/api/sample exports no method"]);
    expect(withReviewed("/api/agent/v1/poll", { guardMode: "public" })).toEqual([expect.stringContaining("expected bearer")]);
  });

  it("keeps the reviewed list in step with the routes", () => {
    expect(withReviewed("/api/preferences", { path: "/api/moved" })).toEqual(expect.arrayContaining([
      expect.stringMatching(/^GET \/api\/preferences is gone/), expect.stringMatching(/^PUT \/api\/preferences is gone/), expect.stringMatching(/^GET \/api\/moved asks for no permission/),
    ]));
    expect(withReviewed("/api/preferences", { methods: ["DELETE", "GET", "PUT"] })).toEqual([expect.stringMatching(/^DELETE \/api\/preferences asks for no permission/)]);
    expect(withReviewed("/api/preferences", { methodPermissions: { GET: [], PUT: ["server:write"] } })).toEqual([expect.stringMatching(/^PUT \/api\/preferences asks for a permission/)]);
  });
});
