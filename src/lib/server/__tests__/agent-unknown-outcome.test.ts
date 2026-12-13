/** @vitest-environment node */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lock: vi.fn(async () => [{ id: "srv1" }]),
  findServer: vi.fn(),
  findJobs: vi.fn(),
  updateJobs: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const tx = {
    $queryRaw: mocks.lock,
    server: { findUnique: mocks.findServer },
    serverAgentJob: { findMany: mocks.findJobs, updateMany: mocks.updateJobs },
  };
  return { prisma: { $transaction: (work: (client: typeof tx) => unknown) => work(tx) } };
});
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: mocks.audit }));

import type { SessionPayload } from "@/lib/auth/session";
import { ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { RELEASED_AGENT_JOB_STDERR, resolveUnknownOutcomeAgentJobs } from "../agent/unknown-outcome";

const admin: SessionPayload = {
  userId: "u1", username: "admin", roles: ["admin"], permissions: ["server:write"], currentTeamId: null, mustChangePassword: false,
};
const digest = (ids: string[]) => createHash("sha256").update(JSON.stringify(ids)).digest("hex");
const awaiting = {
  serverId: "srv1", completedAt: null, outcomeResolvedAt: null, status: { in: ["CLAIMED", "CANCELLED"] },
  OR: [{ claimTokenHash: "current" }, { claimTokenHash: null, outcomeResolvedAt: null }],
};

describe("releasing Agent jobs the current Agent will never report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findServer.mockResolvedValue({ teamId: "team1", managementMode: "AGENT", agentTokenHash: "current" });
    mocks.findJobs.mockResolvedValue([{ id: "job-b" }, { id: "job-a" }]);
    mocks.updateJobs.mockResolvedValue({ count: 2 });
  });

  it("requires server:write and a server in the caller's scope", async () => {
    await expect(resolveUnknownOutcomeAgentJobs("srv1", { ...admin, roles: [], permissions: ["server:read"] }, {})).rejects.toBeInstanceOf(ForbiddenError);
    mocks.findServer.mockResolvedValue(null);
    await expect(resolveUnknownOutcomeAgentJobs("srv1", admin, {})).rejects.toBeInstanceOf(NotFoundError);
    expect(mocks.updateJobs).not.toHaveBeenCalled();
  });

  it("reviews only silent work of the current credential, under the server row lock", async () => {
    await resolveUnknownOutcomeAgentJobs("srv1", admin, {}).catch(() => undefined);
    const [strings] = mocks.lock.mock.calls[0]! as unknown as [TemplateStringsArray];
    expect(strings.join("?")).toContain("FOR UPDATE");
    const { where } = mocks.findJobs.mock.calls[0]![0];
    expect(where).toMatchObject({ ...awaiting, AND: { OR: [
      { status: "CANCELLED", completedAt: null },
      { status: "CLAIMED", leaseExpiresAt: { lt: expect.any(Date) } },
      { status: "CLAIMED", leaseExpiresAt: null, claimedAt: { lt: expect.any(Date) } },
    ] } });
  });

  it("answers with the count and digest first, and releases nothing on a missing or different confirmation", async () => {
    for (const options of [{}, { confirmDigest: digest(["job-a", "job-b"]) }, { remoteWorkStopped: true, confirmDigest: digest(["job-b", "job-a"]) }]) {
      const refusal = await resolveUnknownOutcomeAgentJobs("srv1", admin, options).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ConflictError);
      expect((refusal as ConflictError).details).toEqual({ count: 2, confirmDigest: digest(["job-a", "job-b"]) });
    }
    expect(mocks.updateJobs).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("releases exactly the confirmed jobs without inventing a receipt, and audits it in the same transaction", async () => {
    const result = await resolveUnknownOutcomeAgentJobs("srv1", admin, { remoteWorkStopped: true, confirmDigest: digest(["job-a", "job-b"]) });
    expect(result).toEqual({ serverId: "srv1", releasedJobs: 2 });
    expect(mocks.updateJobs).toHaveBeenCalledWith({
      where: { ...awaiting, id: { in: ["job-a", "job-b"] } },
      data: { status: "CANCELLED", completedAt: null, leaseExpiresAt: null, outcomeResolvedAt: expect.any(Date), stderr: RELEASED_AGENT_JOB_STDERR },
    });
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: "u1", action: "server.update", severity: "CRITICAL", teamId: "team1",
      detail: { serverId: "srv1", operation: "resolve-unknown-outcome-agent-jobs", jobIds: ["job-a", "job-b"], releasedJobs: 2 },
    }), expect.objectContaining({ serverAgentJob: expect.any(Object) }));
  });

  it("has nothing to release without an Agent credential or stuck work", async () => {
    mocks.findServer.mockResolvedValueOnce({ teamId: null, managementMode: "DIRECT", agentTokenHash: null });
    await expect(resolveUnknownOutcomeAgentJobs("srv1", admin, {})).resolves.toEqual({ serverId: "srv1", releasedJobs: 0 });
    expect(mocks.findJobs).not.toHaveBeenCalled();
    mocks.findJobs.mockResolvedValueOnce([]);
    await expect(resolveUnknownOutcomeAgentJobs("srv1", admin, {})).resolves.toEqual({ serverId: "srv1", releasedJobs: 0 });
    expect(mocks.updateJobs).not.toHaveBeenCalled();
  });
});
