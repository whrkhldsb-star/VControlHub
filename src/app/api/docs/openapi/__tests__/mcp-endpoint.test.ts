import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: vi.fn(async () => ({ userId: "u1", username: "admin", permissions: ["*"] })),
  isSessionPayload: (value: unknown) => Boolean(value),
}));
// The route as the catalog lists it once regenerated: it authenticates its own token, so it declares no permission.
vi.mock("@/generated/route-catalog.json", () => ({
  default: {
    apiRoutes: [{
      path: "/api/mcp", file: "src/app/api/mcp/route.ts", methods: ["DELETE", "GET", "POST"], guardMode: "bearer", declaredPermissions: [],
      methodPermissions: { DELETE: [], GET: [], POST: [] }, methodPermissionGroups: { DELETE: [], GET: [], POST: [] },
    }],
  },
}));

const { GET } = await import("../route");

describe("the MCP endpoint in the API documentation", () => {
  it("is documented as taking a personal API token only, with its tools checking their own scopes", async () => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi"))).json();
    const post = paths["/mcp"].post;
    expect(post.security).toEqual([{ apiTokenAuth: [] }]);
    expect(post.description).toMatch(/^(The MCP endpoint for outside AI agents|供外部 AI 代理使用的 MCP 接口)/);
    expect(post.description).toContain("command:create");
    // GET and DELETE only answer 405: no credential documents them.
    expect(paths["/mcp"].get.security).toEqual([]);
    expect(paths["/mcp"].delete.security).toEqual([]);
  });
});
