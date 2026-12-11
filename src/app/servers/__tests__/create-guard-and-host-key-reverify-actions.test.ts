/**
 * Fable UX audit · Wave 1B, server actions:
 *   S2-P1-1 — "Re-verify host fingerprint" is a two-step action that trusts nothing without the ticked confirmation.
 *   S2-P1-3 — a create form names the customer its tab was rendered for; a stale tab creates nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  createServerProfile: vi.fn(),
  createSshKey: vi.fn(),
  updateServerProfile: vi.fn(),
  toggleServerEnabled: vi.fn(),
  reverifyServerHostKey: vi.fn(),
  auditUserAction: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission: mocks.requirePermission, sessionHasPermission: () => true }));
vi.mock("@/lib/auth/team-scope", () => ({ isGlobalTeamManager: () => true, serverProfileTeamWhere: () => ({}) }));
vi.mock("@/lib/audit/service", () => ({ auditUserAction: mocks.auditUserAction }));
vi.mock("@/lib/server/service", () => ({
  createServerProfile: mocks.createServerProfile,
  createSshKey: mocks.createSshKey,
  deleteServerProfile: vi.fn(),
  setServerDirectGatewayEnabled: vi.fn(),
  toggleServerEnabled: mocks.toggleServerEnabled,
  updateServerProfile: mocks.updateServerProfile,
}));
vi.mock("@/lib/server/host-key-reverify", () => ({ reverifyServerHostKey: mocks.reverifyServerHostKey }));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import { SshHostKeyApprovalRequiredError } from "@/lib/ssh/host-key";
import { createServerAction, createSshKeyAction, reverifyServerHostKeyAction, toggleServerAction, updateServerAction } from "../actions";

const OLD = "SHA256:" + "A".repeat(43);
const NEW = "SHA256:" + "B".repeat(43);
const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};
const session = (currentTeamId: string | null) => ({ userId: "user_1", roles: ["admin"], currentTeamId, username: "admin", mustChangePassword: false });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requirePermission.mockResolvedValue(session("team_b"));
});

describe("S2-P1-3 · create actions refuse a tab rendered for another customer", () => {
  const server = { name: "node", host: "203.0.113.10", port: "22", username: "root", connectionType: "SSH_KEY", sshKeyId: "key_1" };

  it("creates nothing when the tab still shows the customer that was active before a switch", async () => {
    // The tab was rendered under team_a; another tab has switched the session to team_b since.
    const result = await createServerAction(null, form({ ...server, expectedTeamId: "team_a" }));
    expect(result).toMatchObject({ scopeConflict: true });
    expect(result.error).toContain("其他标签页");
    expect(mocks.createServerProfile).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();

    const key = await createSshKeyAction(null, form({ name: "deploy", privateKey: "PRIVATE", expectedTeamId: "team_a" }));
    expect(key).toMatchObject({ scopeConflict: true });
    expect(mocks.createSshKey).not.toHaveBeenCalled();
  });

  it("also catches a switch to or from “all customers”", async () => {
    // Rendered in "all customers" (empty id), session now in team_b.
    expect(await createServerAction(null, form({ ...server, expectedTeamId: "" }))).toMatchObject({ scopeConflict: true });
    // Rendered in team_b, session now in "all customers".
    mocks.requirePermission.mockResolvedValue(session(null));
    expect(await createSshKeyAction(null, form({ name: "deploy", privateKey: "PRIVATE", expectedTeamId: "team_b" }))).toMatchObject({ scopeConflict: true });
    expect(mocks.createServerProfile).not.toHaveBeenCalled();
    expect(mocks.createSshKey).not.toHaveBeenCalled();
  });

  it("creates under the customer the tab names when it is still the active one", async () => {
    mocks.createServerProfile.mockResolvedValue({ id: "srv_1", teamId: "team_b", onboardingWarnings: [] });
    const created = await createServerAction(null, form({ ...server, expectedTeamId: "team_b" }));
    expect(created.error).toBeUndefined();
    expect(mocks.createServerProfile).toHaveBeenCalledOnce();

    const key = await createSshKeyAction(null, form({ name: "deploy", privateKey: "PRIVATE", expectedTeamId: "team_b" }));
    expect(key.error).toBeUndefined();
    expect(mocks.createSshKey).toHaveBeenCalledOnce();
  });

  it("does not check a form that carries no customer (older clients)", async () => {
    mocks.createServerProfile.mockResolvedValue({ id: "srv_1", teamId: "team_b", onboardingWarnings: [] });
    expect((await createServerAction(null, form(server))).error).toBeUndefined();
    expect(mocks.createServerProfile).toHaveBeenCalledOnce();
  });
});

describe("S2-P1-1 · re-verifying a host fingerprint", () => {
  it("first answers with the saved and the presented fingerprint, without an error to dismiss", async () => {
    mocks.reverifyServerHostKey.mockRejectedValue(new SshHostKeyApprovalRequiredError(NEW, OLD));
    const result = await reverifyServerHostKeyAction(null, form({ serverId: "srv_1" }));
    expect(result).toEqual({ hostKeySha256: NEW, previousHostKeySha256: OLD });
    expect(mocks.reverifyServerHostKey).toHaveBeenCalledWith("srv_1", expect.objectContaining({ userId: "user_1" }), undefined);
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("ignores a submitted fingerprint whose confirmation was not ticked", async () => {
    mocks.reverifyServerHostKey.mockRejectedValue(new SshHostKeyApprovalRequiredError(NEW, OLD));
    await reverifyServerHostKeyAction(null, form({ serverId: "srv_1", approvedHostKeySha256: NEW }));
    expect(mocks.reverifyServerHostKey).toHaveBeenCalledWith("srv_1", expect.anything(), undefined);
  });

  it("re-pins once the presented fingerprint is confirmed and refreshes the pages that use it", async () => {
    mocks.reverifyServerHostKey.mockResolvedValue({ previousHostKeySha256: OLD, hostKeySha256: NEW, changed: true, storageNodesUpdated: 2 });
    const result = await reverifyServerHostKeyAction(null, form({ serverId: "srv_1", approvedHostKeySha256: NEW, confirmHostKey: "on" }));
    expect(mocks.reverifyServerHostKey).toHaveBeenCalledWith("srv_1", expect.anything(), NEW);
    expect(result.error).toBeUndefined();
    expect(result.success).toContain("2");
    for (const path of ["/servers", "/storage", "/files"]) expect(mocks.revalidatePath).toHaveBeenCalledWith(path);
  });

  it("says so when nothing changed, and reports a real failure as one", async () => {
    mocks.reverifyServerHostKey.mockResolvedValueOnce({ previousHostKeySha256: OLD, hostKeySha256: OLD, changed: false, storageNodesUpdated: 0 });
    const same = await reverifyServerHostKeyAction(null, form({ serverId: "srv_1" }));
    expect(same.success).toContain(OLD);
    expect(mocks.revalidatePath).not.toHaveBeenCalled();

    mocks.reverifyServerHostKey.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    const failed = await reverifyServerHostKeyAction(null, form({ serverId: "srv_1" }));
    expect(failed.error).toContain("connect ETIMEDOUT");
    expect(failed.hostKeySha256).toBeUndefined();
  });

  it("edit and enable hand the old fingerprint to the form too, for the side-by-side comparison", async () => {
    mocks.updateServerProfile.mockRejectedValue(new SshHostKeyApprovalRequiredError(NEW, OLD));
    expect(await updateServerAction(null, form({ serverId: "srv_1", name: "node", host: "203.0.113.10", port: "22" })))
      .toMatchObject({ hostKeySha256: NEW, previousHostKeySha256: OLD });
    mocks.toggleServerEnabled.mockRejectedValue(new SshHostKeyApprovalRequiredError(NEW, OLD));
    expect(await toggleServerAction(null, form({ serverId: "srv_1" }))).toMatchObject({ hostKeySha256: NEW, previousHostKeySha256: OLD });
    // First contact has no previous pin to compare with.
    mocks.toggleServerEnabled.mockRejectedValue(new SshHostKeyApprovalRequiredError(NEW));
    expect(await toggleServerAction(null, form({ serverId: "srv_1" }))).not.toHaveProperty("previousHostKeySha256");
  });
});
