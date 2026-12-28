import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";

const db = vi.hoisted(() => ({
  apiToken: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
  team: { findUnique: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
import { authenticateBearerForOperations, bearerSessionForOperation, verifiedBearerToken } from "../bearer-token";

const scopes = ["command:create", "command:execute"];
const owner = {
  id: "owner", username: "owner", status: "ACTIVE", roles: [{ role: { key: "admin" } }],
  teamMembership: { teamId: "customer", team: { deletedAt: null }, identityTemplate: { permissions: scopes } },
};

async function commandSession(approvalMode?: ApprovalPolicyMode, tokenScopes = scopes) {
  db.apiToken.findUnique.mockResolvedValue({
    id: "tok", createdBy: owner.id, creator: owner, teamId: "customer",
    name: "agent", tokenPrefix: "whr_demo", tokenSuffix: "suffix",
    scopes: tokenScopes, approvalMode, lastUsedAt: new Date(),
  });
  const request = new Request("https://hub.example/api/mcp", {
    method: "POST", headers: { authorization: "Bearer whr_demo" },
  });
  const auth = await authenticateBearerForOperations(request, ["command:create", "command:execute"]);
  if (!auth || auth instanceof Response) throw new Error("Expected token authentication to succeed");
  const session = bearerSessionForOperation(auth.session, {
    required: ["command:create"], optional: ["command:execute"], readOnly: false,
  });
  if (!session) throw new Error("Expected command submission to be granted");
  return session;
}

describe("the command policy of a verified API token", () => {
  beforeEach(() => {
    db.user.findUnique.mockResolvedValue(owner);
    db.team.findUnique.mockResolvedValue({ deletedAt: null });
  });

  it.each(["always", "high_risk", "never"] as const)("carries %s through MCP narrowing without delegating roles", async mode => {
    const session = await commandSession(mode);
    expect(verifiedBearerToken(session)).toMatchObject({ id: "tok", approvalMode: mode });
    expect(session.roles).toEqual([]);
    expect(session.permissions).toEqual(scopes);
    expect(session).not.toHaveProperty("approvalMode");
    expect(verifiedBearerToken({ ...session })).toBeNull();
  });

  it("defaults old credentials and restores high-risk review after their owner loses full automation", async () => {
    expect(verifiedBearerToken(await commandSession())?.approvalMode).toBe("high_risk");
    db.user.findUnique.mockResolvedValue({ ...owner, roles: [] });
    expect(verifiedBearerToken(await commandSession("never"))?.approvalMode).toBe("high_risk");
  });

  it("requires review whenever either grant lacks execution", async () => {
    expect(verifiedBearerToken(await commandSession("never", ["command:create"]))?.approvalMode).toBe("always");
    db.user.findUnique.mockResolvedValue({
      ...owner, roles: [],
      teamMembership: { ...owner.teamMembership, identityTemplate: { permissions: ["command:create"] } },
    });
    const session = await commandSession("never");
    expect(session.permissions).toEqual(["command:create"]);
    expect(verifiedBearerToken(session)?.approvalMode).toBe("always");
  });
});
