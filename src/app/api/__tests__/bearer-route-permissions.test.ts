import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditUserAction } from "@/lib/auth/audit-log";
import { GET as announcements } from "../announcements/route";
import { POST as reconcile } from "../itsm/events/route";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(), owner: vi.fn(), active: vi.fn(), all: vi.fn(), reconcile: vi.fn(),
}));
vi.mock("@/lib/auth/api-token-verification", async original => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken: mocks.verify,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession: mocks.owner }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/announcement/service", () => ({ listActiveAnnouncements: mocks.active, listAnnouncements: mocks.all }));
vi.mock("@/lib/itsm/service-outbound", () => ({ reconcileDelivery: mocks.reconcile }));

const owner = { userId: "u1", roles: ["admin"], currentTeamId: "team-1" };
const credential = { tokenId: "tok1", name: "Operations", tokenPrefix: "whr_a", tokenSuffix: "1234" };

function request(path: string, scopes: string[], body?: object) {
  mocks.verify.mockResolvedValueOnce({ ...credential, scopes, userId: owner.userId, teamId: owner.currentTeamId });
  return new Request("https://hub.test/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer whr_example", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

describe("scoped API tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.owner.mockResolvedValue(owner);
  });

  it("shows only active announcements even for an administrator's token", async () => {
    mocks.active.mockResolvedValue([{ id: "current" }]);
    expect((await announcements(request("announcements", ["ticket:read"]))).status).toBe(403);
    expect(mocks.active).not.toHaveBeenCalled();
    for (const scope of ["user:read", "read"]) {
      const response = await announcements(request("announcements?offset=1", [scope]));
      expect(await response.json()).toEqual({ announcements: [{ id: "current" }], hasMore: false });
    }
    expect(mocks.all).not.toHaveBeenCalled();
  });

  it("requires ticket management on both the token and its live owner to settle an event", async () => {
    const body = { eventId: "e", received: true };
    expect((await reconcile(request("itsm/events", ["ticket:read", "ticket:create"], body))).status).toBe(403);
    mocks.owner.mockResolvedValueOnce({ ...owner, roles: [], permissions: ["ticket:read"] });
    expect((await reconcile(request("itsm/events", ["ticket:manage"], body))).status).toBe(403);
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(auditUserAction).not.toHaveBeenCalled();
  });

  it.each([true, false])("uses the token's customer and public audit identity for received=%s", async received => {
    const status = received ? "ok" : "pending";
    mocks.reconcile.mockResolvedValueOnce({ id: "e", status });
    const response = await reconcile(request("itsm/events", ["ticket:manage"], { eventId: "e", received }));
    expect(response.status).toBe(200);
    expect(mocks.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ currentTeamId: "team-1", roles: [], permissions: ["ticket:manage"] }), "e", received,
    );
    expect(auditUserAction).toHaveBeenCalledWith("u1", "itsm.connection.update", {
      eventId: "e", status, reconciled: received ? "received" : "resend",
      tokenId: "tok1", tokenName: "Operations", tokenPrefix: "whr_a", tokenSuffix: "1234",
    }, undefined, "team-1");
  });
});
