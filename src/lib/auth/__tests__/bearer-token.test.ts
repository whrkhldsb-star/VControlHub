import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
}));

vi.mock("@/lib/auth/api-token-verification", async original => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", async (original) => ({
  ...((await original()) as Record<string, unknown>),
  loadApiTokenOwnerSession: mocks.loadApiTokenOwnerSession,
}));

const {
  authenticateBearerForOperations, authenticateBearerForPermissions, bearerSessionForOperation, verifiedBearerTokenId,
} = await import("../bearer-token");

const owner = { userId: "u_owner", username: "owner", roles: ["admin"], mustChangePassword: false, currentTeamId: null };
const request = (method: string, path = "/api/tickets/t1") =>
  new Request(`https://hub.example${path}`, { method, headers: { authorization: "Bearer whr_token" } });

describe("authenticateBearerForPermissions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadApiTokenOwnerSession.mockResolvedValue(owner);
  });

  it("grants a read permission to a read-scoped token on a GET", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["read"], tokenId: "tok_1", teamId: null });
    const result = await authenticateBearerForPermissions(request("GET"), ["ticket:read"]);
    expect(result).not.toBeInstanceOf(Response);
    expect((result as { session: { permissions: string[] } }).session.permissions).toEqual(["ticket:read"]);
  });

  it("never lets a read permission authorise a state-changing request made with a token", async () => {
    // A default read-only token must not post comments or cancel jobs through handlers that accept a read permission.
    for (const scopes of [["read"], ["ticket:read"]]) {
      mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes, tokenId: "tok_1", teamId: null });
      for (const method of ["POST", "PATCH", "DELETE"]) {
        const result = await authenticateBearerForPermissions(request(method), ["ticket:create", "ticket:manage", "ticket:read"]);
        expect(result).toBeInstanceOf(Response);
        expect((result as Response).status).toBe(403);
      }
    }
  });

  it("still grants a write scope on a write request", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["image:write"], tokenId: "tok_1", teamId: null });
    const result = await authenticateBearerForPermissions(request("POST", "/api/images/upload"), ["image:write"]);
    if (!result || result instanceof Response) throw new Error("Expected a token session");
    expect(result.session.permissions).toEqual(["image:write"]);
    expect(verifiedBearerTokenId(result.session)).toBe("tok_1");
  });

  it("refuses a token on a route the bearer policy closes to tokens for that method, before any lookup", async () => {
    // The proxy only checks that a session cookie looks plausible and that the CSRF pair matches; a script can
    // fake both and reach a write route with a write-scoped token, so the route must refuse it as well.
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["storage:write", "image:write"], tokenId: "tok_1", teamId: null });
    for (const [method, path] of [["POST", "/api/api-tokens"], ["DELETE", "/api/images/list"], ["PATCH", "/api/images/upload"]] as const) {
      const result = await authenticateBearerForPermissions(request(method, path), ["storage:write", "image:write"]);
      expect(result).toBeInstanceOf(Response);
      expect((result as Response).status).toBe(403);
    }
    expect(mocks.verifyApiToken).not.toHaveBeenCalled();
    // Reads stay open on every API route.
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["image:read"], tokenId: "tok_1", teamId: null });
    expect(await authenticateBearerForPermissions(request("GET", "/api/images/list"), ["image:read"])).not.toBeInstanceOf(Response);
  });
});

describe("a token on the MCP endpoint, which takes every operation as a POST", () => {
  const mcpRequest = (path = "/api/mcp") => request("POST", path);
  const endpointPermissions = ["server:read", "command:read", "command:create", "command:execute", "task:read", "team:manage"] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadApiTokenOwnerSession.mockResolvedValue(owner);
  });

  it("keeps the read permissions a POST would drop, granting only what the token and its owner both hold", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["server:read", "command:create", "image:write"], tokenId: "tok_1", teamId: "team_1" });
    mocks.loadApiTokenOwnerSession.mockResolvedValue({ ...owner, roles: [], currentTeamId: "team_1", permissions: ["server:read", "command:read", "command:create"] });
    const result = await authenticateBearerForOperations(mcpRequest(), [...endpointPermissions]);
    if (!result || result instanceof Response) throw new Error("Expected a token session");
    // command:read: the owner holds it, the token does not. command:execute: neither. team:manage: platform-only.
    expect(result.session.permissions).toEqual(["server:read", "command:create"]);
    expect(result.session.roles).toEqual([]);
    expect(result.session.currentTeamId).toBe("team_1");
    expect(verifiedBearerTokenId(result.session)).toBe("tok_1");
  });

  it("refuses a token that grants none of the endpoint's permissions", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["image:write"], tokenId: "tok_1", teamId: null });
    const result = await authenticateBearerForOperations(mcpRequest(), [...endpointPermissions]);
    expect((result as Response).status).toBe(403);
  });

  it("refuses the multi-operation authenticator on a path the bearer policy does not open to a token's POST", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["command:create"], tokenId: "tok_1", teamId: null });
    const result = await authenticateBearerForOperations(mcpRequest("/api/commands/review"), ["command:create"]);
    expect((result as Response).status).toBe(403);
    expect(mocks.verifyApiToken).not.toHaveBeenCalled();
    // The REST authenticator keeps refusing a read permission on the endpoint's POST.
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["server:read"], tokenId: "tok_1", teamId: null });
    expect(((await authenticateBearerForPermissions(mcpRequest(), ["server:read"])) as Response).status).toBe(403);
  });

  it("narrows the session to one operation as the REST route for it would, and never lets a read permission write", async () => {
    mocks.verifyApiToken.mockResolvedValue({ userId: "u_owner", scopes: ["read", "command:create"], tokenId: "tok_1", teamId: null });
    const result = await authenticateBearerForOperations(mcpRequest(), [...endpointPermissions]);
    if (!result || result instanceof Response) throw new Error("Expected a token session");
    const read = bearerSessionForOperation(result.session, { required: ["command:read"], optional: ["server:read", "command:approve"], readOnly: true });
    expect(read?.permissions).toEqual(["command:read", "server:read"]);
    expect(verifiedBearerTokenId(read!)).toBe("tok_1");
    const submit = bearerSessionForOperation(result.session, { required: ["command:create"], optional: ["command:execute"], readOnly: false });
    expect(submit?.permissions).toEqual(["command:create"]);
    // A write operation that names a read permission as its requirement is refused, as on a REST POST.
    expect(bearerSessionForOperation(result.session, { required: ["command:read"], readOnly: false })).toBeNull();
    expect(bearerSessionForOperation(result.session, { required: ["task:read", "command:execute"], readOnly: false })).toBeNull();
  });

  it("narrows nothing that is not a token's session", () => {
    const cookieSession = { ...owner, roles: [], permissions: ["command:create"] } as Parameters<typeof bearerSessionForOperation>[0];
    expect(bearerSessionForOperation(cookieSession, { required: ["command:create"], readOnly: false })).toBeNull();
  });
});
