import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ create: vi.fn(), error: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { auditLog: { create: mocks.create } } }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error: mocks.error }) }));

import { auditAssistantAction, auditSystemAction, auditUserAction } from "../audit-log";

describe("audit record sources", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({});
  });

  it("keeps the account on a record whose source is the assistant", async () => {
    await auditAssistantAction("user_1", "ai.hosted-action.auto_execute", { actionId: "act_1" }, undefined, "team_1");
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        actorType: "ASSISTANT", actorId: "user_1", action: "ai.hosted-action.auto_execute", severity: "INFO",
        detail: { actionId: "act_1" }, teamId: "team_1",
      },
    });
  });

  it("separates what a person did from what the platform did", async () => {
    await auditUserAction("user_1", "server.update", {});
    await auditSystemAction("command.execute.completed", {}, "WARNING", null);
    expect(mocks.create.mock.calls.map(([call]) => call.data)).toEqual([
      { actorType: "USER", actorId: "user_1", action: "server.update", severity: "INFO", detail: {} },
      { actorType: "SYSTEM", actorId: undefined, action: "command.execute.completed", severity: "WARNING", detail: {}, teamId: null },
    ]);
  });

  it("logs a failed write without failing the operation it describes", async () => {
    const failure = new Error("database unavailable");
    mocks.create.mockRejectedValue(failure);
    await expect(auditAssistantAction("user_1", "ai.hosted-action.submit", {})).resolves.toBeUndefined();
    await expect(auditSystemAction("job.sweep", {})).resolves.toBeUndefined();
    expect(mocks.error.mock.calls).toEqual([
      ["audit write failed", failure, { action: "ai.hosted-action.submit", actorId: "user_1" }],
      ["audit write failed", failure, { action: "job.sweep" }],
    ]);
  });
});
