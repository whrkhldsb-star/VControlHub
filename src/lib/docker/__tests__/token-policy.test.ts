import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { authorizeDockerServer } from "../target";

const mocks = vi.hoisted(() => ({ token: vi.fn(), policy: vi.fn(), access: vi.fn() }));
vi.mock("@/lib/auth/bearer-token", () => ({ verifiedBearerToken: mocks.token }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: mocks.policy }));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: mocks.access }));

const session: SessionPayload = {
  userId: "owner", username: "owner", roles: [], currentTeamId: "team", mustChangePassword: false,
  permissions: ["docker:manage"],
};

describe("direct Docker and quick-service changes", () => {
  beforeEach(() => {
    mocks.access.mockResolvedValue({ ok: true, server: { id: "server", teamId: "team" } });
  });

  it.each([
    ["always", "never", false],
    ["high_risk", "never", false],
    ["never", "high_risk", false],
    ["never", "always", false],
    ["never", "never", true],
  ])("refuses a %s token with target policy %s (degraded=%s)", async (approvalMode, target, degraded) => {
    mocks.token.mockReturnValue({ approvalMode });
    mocks.policy.mockResolvedValue({ policies: { commandApprovalPolicy: target }, degraded });
    await expect(authorizeDockerServer(session, "server", "manage")).rejects.toMatchObject({ status: 403 });
  });

  it("checks the selected server's current policy for unattended changes and skips it for reads and browser sessions", async () => {
    mocks.token.mockReturnValue({ approvalMode: "never" });
    mocks.policy.mockResolvedValue({ policies: { commandApprovalPolicy: "never" }, degraded: false });
    expect(await authorizeDockerServer(session, "server", "manage")).toMatchObject({ id: "server" });
    expect(mocks.policy).toHaveBeenCalledWith({ serverIds: ["server"], fresh: true });
    mocks.token.mockReturnValue({ approvalMode: "always" });
    await authorizeDockerServer(session, "server", "connect");
    mocks.token.mockReturnValue(null);
    await authorizeDockerServer(session, "server", "manage");
    expect(mocks.policy).toHaveBeenCalledOnce();
  });
});
