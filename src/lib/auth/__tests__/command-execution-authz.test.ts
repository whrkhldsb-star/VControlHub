import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "../session";

const loadApiTokenOwnerSession = vi.hoisted(() => vi.fn());
const findToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { apiToken: { findFirst: findToken } } }));
const { jobOwner } = vi.hoisted(() => ({ jobOwner: (load: (userId: string, teamId?: string) => Promise<{ roles: string[] } | null>) =>
  async (userId: string, teamId: string | null | undefined) => {
    if (teamId) return load(userId, teamId);
    const account = await load(userId);
    return account && account.roles.includes("admin") ? { ...account, currentTeamId: null } : account;
  } }));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession, loadJobOwnerSession: jobOwner(loadApiTokenOwnerSession) }));

import { assertRequesterMayExecuteCommand } from "../command-execution-authz";

const session = (permissions: SessionPayload["permissions"], roles: SessionPayload["roles"] = ["operator"]): SessionPayload => ({
  userId: "user-1",
  username: "operator",
  roles,
  permissions,
  currentTeamId: "team-a",
  mustChangePassword: false,
});

describe("background command authorization", () => {
  beforeEach(() => {
    loadApiTokenOwnerSession.mockReset();
    findToken.mockReset();
  });

  it("checks the target customer even when another customer permits commands", async () => {
    loadApiTokenOwnerSession
      .mockResolvedValueOnce(session(["command:execute"]))
      .mockResolvedValueOnce(session(["command:read"]));

    expect(await assertRequesterMayExecuteCommand("user-1", "team-b")).toEqual({
      ok: false,
      reason: encodeStructuredMessage({ code: "backend.stored.requester.noExecuteInTeam" }),
    });
    expect(loadApiTokenOwnerSession).toHaveBeenNthCalledWith(2, "user-1", "team-b");
  });

  it("lets a member who may only create requests run a command a reviewer approved, but not an unreviewed one", async () => {
    loadApiTokenOwnerSession.mockResolvedValue(session(["command:create", "command:read"]));

    // Unattended: nobody approved it, so the requester's own authority is what runs it.
    expect(await assertRequesterMayExecuteCommand("user-1", "team-a")).toEqual({
      ok: false,
      reason: encodeStructuredMessage({ code: "backend.stored.requester.noExecuteInTeam" }),
    });
    // Approved: the reviewer's decision authorizes it. Account validity and membership still apply.
    expect(await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, { requireExecutePermission: false })).toEqual({ ok: true });
    loadApiTokenOwnerSession.mockResolvedValueOnce(session(["command:create"])).mockResolvedValueOnce(null);
    expect((await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, { requireExecutePermission: false })).ok).toBe(false);
  });

  it("rejects removed membership and unassigned jobs", async () => {
    loadApiTokenOwnerSession.mockResolvedValueOnce(session(["command:execute"])).mockResolvedValueOnce(null);
    expect((await assertRequesterMayExecuteCommand("user-1", "team-b")).ok).toBe(false);
    loadApiTokenOwnerSession.mockResolvedValueOnce(session(["command:execute"]));
    expect((await assertRequesterMayExecuteCommand("user-1", null)).ok).toBe(false);
  });

  it("lets a platform administrator execute without a target membership, scoped to the command's customer", async () => {
    loadApiTokenOwnerSession.mockResolvedValue(session(["command:execute"], ["admin"]));
    expect(await assertRequesterMayExecuteCommand("user-1", "team-b")).toEqual({ ok: true });
    // Not the customer the administrator has selected in the console.
    expect(loadApiTokenOwnerSession).toHaveBeenLastCalledWith("user-1", "team-b");
  });

  describe("token-backed dispatch", () => {
    const grants = ["command:create", "command:execute"] as const;
    const dispatch = (apiToken: unknown, riskLevel = "low") => assertRequesterMayExecuteCommand("user-1", "team-a", undefined, {
      policyEvidence: { apiToken }, riskLevel, origin: "API",
    });
    beforeEach(() => {
      loadApiTokenOwnerSession.mockResolvedValue(session([...grants]));
      findToken.mockResolvedValue({ scopes: grants, approvalMode: "high_risk" });
    });

    it("binds older token evidence to the requester, customer and active token at dispatch", async () => {
      expect(await dispatch({ id: "token" }, "medium")).toEqual({ ok: true });
      expect(findToken).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          id: "token", createdBy: "user-1", teamId: "team-a", revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }], scopes: { has: "command:execute" },
        },
      }));
      findToken.mockResolvedValue(null);
      expect(await dispatch({ id: "token" })).toEqual({
        ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.tokenUnavailable" }),
      });
    });

    it("refuses missing token identity, missing grants and a changed approval requirement", async () => {
      for (const token of [null, {}, { id: "" }, { id: "token", approvalMode: "always" }]) {
        expect((await dispatch(token)).ok).toBe(false);
      }
      expect(findToken).not.toHaveBeenCalled();
      for (const scopes of [["command:create"], ["command:execute"]]) {
        findToken.mockResolvedValueOnce({ scopes, approvalMode: "high_risk" });
        expect((await dispatch({ id: "token" })).ok).toBe(false);
      }
      findToken.mockResolvedValueOnce({ scopes: grants, approvalMode: "always" });
      expect((await dispatch({ id: "token" })).ok).toBe(false);
      loadApiTokenOwnerSession.mockResolvedValue(session(["command:execute"]));
      expect((await dispatch({ id: "token" })).ok).toBe(false);
    });

    it.each([["high", undefined], ["critical", undefined], ["low", "never"]])(
      "requires the live unattended grant for %s risk submitted under %s", async (risk, approvalMode) => {
        const token = { id: "token", approvalMode };
        findToken.mockResolvedValue({ scopes: grants, approvalMode: "never" });
        expect((await dispatch(token, risk)).ok).toBe(false);
        loadApiTokenOwnerSession.mockResolvedValue(session([...grants, "ai:action:full-auto"], ["admin"]));
        expect((await dispatch(token, risk)).ok).toBe(true);
        findToken.mockResolvedValue({ scopes: grants, approvalMode: "high_risk" });
        expect((await dispatch(token, risk)).ok).toBe(false);
      },
    );

    it("checks the launch grant for a deployment and its rollback", async () => {
      loadApiTokenOwnerSession.mockResolvedValue(session(["deploy:run", "command:execute"]));
      for (const origin of ["DEPLOYMENT", "DEPLOYMENT_ROLLBACK"] as const) {
        const options = { origin, policyEvidence: { apiToken: { id: "token" } }, riskLevel: "medium" };
        expect((await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, options)).ok).toBe(false);
        findToken.mockResolvedValueOnce({ scopes: ["deploy:run", "command:execute"], approvalMode: "high_risk" });
        expect((await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, options)).ok).toBe(true);
      }
    });

    it("keeps human approvals and pre-token records on their existing authority", async () => {
      expect((await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, { policyEvidence: { v: 1 } })).ok).toBe(true);
      loadApiTokenOwnerSession.mockResolvedValue(session(["command:create"]));
      expect((await assertRequesterMayExecuteCommand("user-1", "team-a", undefined, {
        policyEvidence: { apiToken: { id: "revoked" } }, riskLevel: "critical", requireExecutePermission: false,
      })).ok).toBe(true);
      expect(findToken).not.toHaveBeenCalled();
    });
  });
});
