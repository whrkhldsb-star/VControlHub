// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/servers/operation-targets/route";
import type { Permission } from "@/lib/auth/rbac";
import { ForbiddenError } from "@/lib/errors";
import { getServerFormOptions } from "@/app/servers/actions-form-options";
import { loadServerOperationTargets } from "@/components/command/inventory-actions";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), targets: vi.fn(), sshKeys: vi.fn(), verifyToken: vi.fn(), loadOwner: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/require-session", () => ({ requireSession: mocks.session }));
vi.mock("@/lib/auth/api-session", () => ({ requireApiSession: mocks.session }));
vi.mock("@/lib/auth/api-token-verification", async (original) => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verifyToken,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession: mocks.loadOwner }));
vi.mock("@/lib/server/inventory", () => ({ getServerOperationTargets: mocks.targets }));
vi.mock("@/lib/server/service", () => ({ listSshKeys: mocks.sshKeys }));
vi.mock("@/lib/http/rate-limit-presets", async (original) => ({
  ...await original<typeof import("@/lib/http/rate-limit-presets")>(),
  withRateLimit: async () => ({ allowed: true }),
}));

function signIn(...permissions: Permission[]) {
  const session = { userId: "user1", roles: [], currentTeamId: "team1", permissions };
  mocks.session.mockResolvedValue(session);
  return session;
}

beforeEach(() => vi.resetAllMocks());

describe("server form options", () => {
  it("loads SSH keys only in the writer's session", async () => {
    signIn("server:read");
    await expect(getServerFormOptions()).rejects.toBeInstanceOf(ForbiddenError);
    expect(mocks.sshKeys).not.toHaveBeenCalled();

    const session = signIn("server:write");
    mocks.sshKeys.mockResolvedValue([{ id: "key" }]);
    await expect(getServerFormOptions()).resolves.toEqual({ sshKeys: [{ id: "key" }] });
    expect(mocks.sshKeys).toHaveBeenCalledWith(session);
  });
});

const endpoint = "https://hub.test/api/servers/operation-targets";
const targets = { rows: [], total: 0, page: 1, pageSize: 24, enabledCount: 0 };

describe("operation target picker", () => {
  it.each([
    ["command", "command:create", "command"],
    ["batch", "server:write", "batch"],
    ["deployment", "deploy:run", "command"],
  ] as const)("requires server:read and the specific %s grant", async (kind, permission, scope) => {
    const request = () => new Request(`${endpoint}?kind=${kind}&query=office&page=2`);
    signIn("server:read");
    expect((await GET(request())).status).toBe(403);
    signIn(permission);
    expect((await GET(request())).status).toBe(403);
    expect(mocks.targets).not.toHaveBeenCalled();

    const session = signIn("server:read", permission);
    mocks.targets.mockResolvedValue(targets);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual(targets);
    expect(mocks.targets).toHaveBeenCalledWith(session, scope, { query: "office", page: 2 });
  });

  it("uses the token’s own customer and operation grants even alongside an authorized browser cookie", async () => {
    signIn("server:read", "command:create");
    const request = () => GET(new Request(`${endpoint}?kind=command`, {
      headers: { authorization: "Bearer whr_test", cookie: "session=browser" },
    }));
    const owner = { userId: "user2", roles: [], currentTeamId: "team2", permissions: ["server:read", "command:create"] };
    const token = { tokenId: "token2", userId: owner.userId, teamId: owner.currentTeamId };
    mocks.loadOwner.mockResolvedValue(owner);
    mocks.verifyToken.mockResolvedValueOnce({ ...token, scopes: ["server:read"] });
    expect((await request()).status).toBe(403);
    expect(mocks.targets).not.toHaveBeenCalled();

    mocks.verifyToken.mockResolvedValueOnce({ ...token, scopes: owner.permissions });
    mocks.targets.mockResolvedValue(targets);
    expect((await request()).status).toBe(200);
    expect(mocks.loadOwner).toHaveBeenCalledWith("user2", "team2");
    expect(mocks.targets).toHaveBeenCalledWith(owner, "command", {});
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it.each([401, 403])("honors a %i from the session guard before loading targets", async (status) => {
    mocks.session.mockResolvedValue(new Response(null, { status }));
    expect((await GET(new Request(`${endpoint}?kind=batch`))).status).toBe(status);
    expect(mocks.targets).not.toHaveBeenCalled();
  });

  it.each(["", "kind=other", "kind=batch&kind=command", "kind=batch&page=0", "kind=batch&page=1.5",
    `kind=batch&query=${"a".repeat(201)}`])("rejects invalid picker input %s", async (query) => {
    signIn("server:read", "server:write");
    expect((await GET(new Request(`${endpoint}?${query}`))).status).toBe(400);
    expect(mocks.targets).not.toHaveBeenCalled();
  });

  it("forwards a paginated search as a GET through the browser API client", async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.method).toBe("GET");
      expect(init.cache).toBe("no-store");
      return GET(new Request(new URL(url, endpoint), init));
    });
    vi.stubGlobal("fetch", fetch);
    const session = signIn("server:read", "deploy:run");
    mocks.targets.mockResolvedValue(targets);
    const input = { query: "west + east & 中文", page: 3 };
    await expect(loadServerOperationTargets("deployment", input)).resolves.toEqual(targets);
    expect(fetch).toHaveBeenCalledOnce();
    expect(new URL(fetch.mock.calls[0]![0], endpoint).pathname).toBe("/api/servers/operation-targets");
    expect(mocks.targets).toHaveBeenCalledWith(session, "command", input);
  });
});
