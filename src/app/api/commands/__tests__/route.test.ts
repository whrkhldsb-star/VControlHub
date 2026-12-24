import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    requireApiSession: vi.fn(),
    sessionHasPermission: vi.fn(),
    createCommandRequest: vi.fn(),
    listCommandRequests: vi.fn(),
    recoverStaleRunningCommandRequests: vi.fn(),
    cancelCommandRequest: vi.fn(),
    auditUserAction: vi.fn(),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
// Cancelling takes either of two permissions: the guard reads the session itself for an any-of rule.
vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: mocks.requireApiSession,
  getApiSession: vi.fn(),
  isSessionPayload: (value: unknown) => !(value instanceof Response),
}));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: mocks.sessionHasPermission }));
vi.mock("@/lib/command/service", () => ({
  createCommandRequest: mocks.createCommandRequest,
  listCommandRequestPage: async () => ({ requests: await mocks.listCommandRequests(), nextCursor: null, pendingCount: 0 }),
  recoverStaleRunningCommandRequests: mocks.recoverStaleRunningCommandRequests,
  cancelCommandRequest: mocks.cancelCommandRequest,
}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.auditUserAction }));
// The servers' names come from the database; the record keeps them in the command's order.
vi.mock("@/lib/audit/command-record", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/command-record")>()),
  auditTargetNames: vi.fn(async (ids: string[]) => ids.map((id) => `name-${id}`)),
}));
// Avoid cross-test 429 from the limit of commands a minute when suite grows.
vi.mock("@/lib/http/rate-limit-presets", async () => {
  const actual = await vi.importActual<typeof import("@/lib/http/rate-limit-presets")>(
    "@/lib/http/rate-limit-presets",
  );
  return {
    ...actual,
    withRateLimit: async () => ({ allowed: true, retryAfterMs: 0, remaining: 999 }),
  };
});

const route = await import("../route");

describe("/api/commands audit coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session: { userId: "u1", username: "alice", user: { id: "u1" }, currentTeamId: null } });
    mocks.requireApiSession.mockResolvedValue({ userId: "u1", username: "alice", user: { id: "u1" }, currentTeamId: null });
    mocks.sessionHasPermission.mockReturnValue(true);
    mocks.listCommandRequests.mockResolvedValue([]);
    mocks.recoverStaleRunningCommandRequests.mockResolvedValue({ recovered: 0 });
    mocks.createCommandRequest.mockResolvedValue({
      id: "cmd1",
      title: "Restart nginx",
      workerId: "private-worker", idempotencyKey: "private-key",
      command: "systemctl restart nginx",
      reason: "routine maintenance",
      status: "PENDING_APPROVAL",
      targets: [{ id: "target1" }, { id: "target2" }],
      requiresApproval: true,
    });
    mocks.cancelCommandRequest.mockResolvedValue({ id: "cmd1", status: "CANCELLED" });
  });

  it("returns listed command requests for users with read permission", async () => {
    mocks.listCommandRequests.mockResolvedValueOnce([{ id: "cmd1", title: "Restart nginx" }]);

    const response = await route.GET(new Request("http://local/api/commands"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requests: [{ id: "cmd1", title: "Restart nginx" }], nextCursor: null, pendingCount: 0 });
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("command:read");
    // The stale sweep belongs to the command worker: a list request no longer runs it.
    expect(mocks.recoverStaleRunningCommandRequests).not.toHaveBeenCalled();
  });

  it("does not recover stale command tasks without read permission", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce(NextResponse.json({ error: "缺少权限" }, { status: 403 }));

    const response = await route.GET(new Request("http://local/api/commands"));

    expect(response.status).toBe(403);
    expect(mocks.recoverStaleRunningCommandRequests).not.toHaveBeenCalled();
    expect(mocks.listCommandRequests).not.toHaveBeenCalled();
  });

  it("rejects command lists without read permission", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce(NextResponse.json({ error: "缺少权限" }, { status: 403 }));

    const response = await route.GET(new Request("http://local/api/commands"));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "缺少权限" });
    expect(mocks.listCommandRequests).not.toHaveBeenCalled();
  });

  it("[F-14] records who ran what where: the risk, the servers by name and the command's start, masked like its output", async () => {
    const command = `DB_PASSWORD=hunter2secret systemctl restart nginx && ${"echo padding ".repeat(12)}`;
    mocks.createCommandRequest.mockResolvedValueOnce({
      id: "cmd1", title: "Restart nginx", command, reason: "routine maintenance", status: "APPROVED",
      targets: [{ id: "target1" }, { id: "target2" }], requiresApproval: false, riskLevel: "critical",
    });
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Restart nginx", command, reason: "routine maintenance", serverIds: ["srv1", "srv2"] }),
    }));

    expect(response.status).toBe(201);
    const receipt = (await response.json()).command;
    expect(receipt).not.toHaveProperty("workerId");
    expect(receipt).not.toHaveProperty("idempotencyKey");
    const [, action, detail, severity, teamId] = mocks.auditUserAction.mock.calls[0]!;
    expect(action).toBe("command.submit");
    // A critical command is a critical record; a high one a warning.
    expect([severity, teamId]).toEqual(["CRITICAL", null]);
    expect(detail).toMatchObject({
      commandRequestId: "cmd1", title: "Restart nginx", status: "APPROVED", riskLevel: "critical",
      serverNames: ["name-srv1", "name-srv2"], targetCount: 2, requiresApproval: false, submissionMode: "user",
    });
    expect(detail.command).toMatch(/^DB_PASSWORD=\[REDACTED\] systemctl restart nginx && echo padding/);
    expect(Array.from(detail.command as string)).toHaveLength(121);
    expect(detail.command).toMatch(/…$/);
    expect(JSON.stringify(mocks.auditUserAction.mock.calls)).not.toContain("hunter2secret");
  });

  it("normalizes duplicate command targets before execution/audit", async () => {
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Restart nginx",
        command: "systemctl restart nginx",
        serverIds: [" srv1 ", "srv1", "", "srv2", " srv2 "],
      }),
    }));

    expect(response.status).toBe(201);
    expect(mocks.createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        serverIds: ["srv1", "srv2"],
      }),
      expect.objectContaining({ userId: "u1" }),
      "api",
    );
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "command.submit", expect.objectContaining({
      targetCount: 2,
    }), "INFO", null);
  });

  it("rejects command submissions without execute permission for user submission mode", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission) => permission !== "command:execute");
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Restart nginx",
        command: "systemctl restart nginx",
        reason: "routine maintenance",
        serverIds: ["srv1"],
        submissionMode: "user",
      }),
    }));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("allows user-authored approval requests without direct execute permission", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission) => permission !== "command:execute");
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Restart nginx",
        command: "systemctl restart nginx",
        serverIds: ["srv1"],
        submissionMode: "user",
        approvalRequired: true,
      }),
    }));

    expect(response.status).toBe(201);
    expect(mocks.createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ submissionMode: "user", approvalRequired: true }),
      expect.objectContaining({ userId: "u1" }),
      "api",
    );
  });

  it("allows assistant submission mode without command:execute", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission) => permission !== "command:execute");
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Restart nginx",
        command: "systemctl restart nginx",
        reason: "routine maintenance",
        serverIds: ["srv1"],
        submissionMode: "assistant",
      }),
    }));

    expect(response.status).toBe(201);
    expect(mocks.createCommandRequest).toHaveBeenCalledWith(
      expect.objectContaining({ submissionMode: "assistant" }),
      expect.objectContaining({ userId: "u1" }),
      "api",
    );
  });

  it("rejects an assistant submission that explicitly attempts to bypass approval", async () => {
    mocks.sessionHasPermission.mockImplementation((_session, permission) => permission !== "command:execute");
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Unsafe assistant bypass",
        command: "systemctl restart nginx",
        serverIds: ["srv1"],
        submissionMode: "assistant",
        approvalRequired: false,
      }),
    }));

    expect(response.status).toBe(403);
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
  });

  it("rejects schema-invalid command submissions before reaching service code", async () => {
    const response = await route.POST(new Request("http://local/api/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "", command: "", serverIds: [] }),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(mocks.createCommandRequest).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  it("cancels a running command request for command executors", async () => {
    const response = await route.PATCH(new Request("http://local/api/commands", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel", commandRequestId: "cmd1", reason: "wrong window" }),
    }));

    expect(response.status).toBe(200);
    expect(mocks.cancelCommandRequest).toHaveBeenCalledWith({
      commandRequestId: "cmd1",
      actorId: "u1",
      reason: "wrong window",
      session: expect.objectContaining({ userId: "u1" }),
    });
    expect(mocks.auditUserAction).toHaveBeenCalledWith("u1", "command.cancel", {
      commandRequestId: "cmd1",
      status: "CANCELLED",
    }, undefined, null);
  });

  it("rejects command cancellation with neither the execute nor the submit permission", async () => {
    mocks.requireApiPermission.mockImplementationOnce(async (...anyOf: string[]) => {
      expect(anyOf).toEqual(["command:execute", "command:create"]);
      return NextResponse.json({ error: "缺少权限" }, { status: 403 });
    });

    const response = await route.PATCH(new Request("http://local/api/commands", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.44" },
      body: JSON.stringify({ action: "cancel", commandRequestId: "cmd1" }),
    }));

    expect(response.status).toBe(403);
    expect(mocks.cancelCommandRequest).not.toHaveBeenCalled();
    expect(mocks.auditUserAction).not.toHaveBeenCalled();
  });

  // A member who may submit but not execute takes back their own pending request; the service decides which.
  it("lets a member who may only submit ask to withdraw a request", async () => {
    mocks.sessionHasPermission.mockImplementation((_session: unknown, permission: string) => permission === "command:create");
    const response = await route.PATCH(new Request("http://local/api/commands", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "cancel", commandRequestId: "cmd1" }),
    }));
    expect(response.status).toBe(200);
    expect(mocks.cancelCommandRequest).toHaveBeenCalledWith(expect.objectContaining({ commandRequestId: "cmd1", actorId: "u1" }));
  });

  // The approvals page showed command text to reviewers and the submitter only; the list gave it to every reader.
  it("preserves the service's body-owner projection, including rollback text owned by a non-requester", async () => {
    mocks.sessionHasPermission.mockImplementation((_session: unknown, permission: string) => permission === "command:read");
    mocks.listCommandRequests.mockResolvedValue([
      { id: "mine", requesterId: "u1", command: "systemctl restart nginx" },
      { id: "theirs", requesterId: "u2", command: "", commandHidden: true },
      { id: "rollback", requesterId: "u2", command: "restore", commandHidden: false },
    ]);
    const response = await route.GET(new Request("http://local/api/commands"));
    const { requests } = await response.json();
    expect(requests).toEqual([
      { id: "mine", requesterId: "u1", command: "systemctl restart nginx" },
      { id: "theirs", requesterId: "u2", command: "", commandHidden: true },
      { id: "rollback", requesterId: "u2", command: "restore", commandHidden: false },
    ]);
  });
});
