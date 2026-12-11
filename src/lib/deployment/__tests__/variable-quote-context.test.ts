import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderDeploymentCommand } from "@/lib/deployment/variables";

const { db, enqueue } = vi.hoisted(() => ({
  db: { server: { findMany: vi.fn() }, setting: { findUnique: vi.fn() }, scheduledTask: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() }, deploymentRollbackRun: { findMany: vi.fn() }, commandTarget: { groupBy: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serverAgentJob: { findMany: vi.fn() }, job: { findMany: vi.fn() }, executionLog: { create: vi.fn() }, $transaction: vi.fn() },
  enqueue: vi.fn(), scoped: vi.fn(),
}));
beforeEach(() => {
  vi.resetAllMocks();
  enqueue.mockResolvedValue(true);
  db.$transaction.mockImplementation(work => work(db));
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.server.findMany.mockResolvedValue([{ id: "s", enabled: true, managementMode: "DIRECT", hostKeySha256: "pin", connectionType: "SSH_KEY", sshKeyId: "key", operatingSystem: "LINUX", teamId: "team", policyTags: [] }]);
});

describe("visibility and execution evidence", () => {
  it("does not carry a comment's apostrophe into the next placeholder's quote context", () => {
    const command = renderDeploymentCommand("# operator's note\nprintf '%s' {{value}}", { value: "two words" });
    expect(command).toContain('"${VCH_DEPLOY_VALUE_1}"');
    expect(command.endsWith("'two words'")).toBe(true);
  });
});
