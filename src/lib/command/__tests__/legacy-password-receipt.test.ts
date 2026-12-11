import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { approvalReceiptId, matchingApprovalReceiptIds } from "@/lib/command/approval-identity";

const { db } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));

const server = { id: "server", host: "node.example", port: 22, username: "user", hostKeySha256: "pin", managementMode: "DIRECT",
  agentTokenHash: null, teamId: "team", operatingSystem: "LINUX", connectionType: "PASSWORD", sshKeyId: null, enabled: true };
beforeEach(() => { vi.resetAllMocks(); db.setting.findMany.mockResolvedValue([]); });

it("matches a legacy receipt only when the original password endpoint still has no SSH key", () => {
  const legacy = (connectionType: string) => "approval-" + createHash("sha256").update(JSON.stringify([
    "target", server.host, 22, "user", "pin", "DIRECT", null, "team", "LINUX", connectionType,
  ])).digest("hex");
  expect(approvalReceiptId("target", server)).toMatch(/^approval-v2-/);
  expect(matchingApprovalReceiptIds("target", server)).toContain(legacy("PASSWORD"));
  for (const change of [{ sshKeyId: "key" }, { host: "changed.example" }, { connectionType: "SSH_KEY" }, { connectionType: "SSH_KEY", sshKeyId: "key" }]) {
    const changed = { ...server, ...change };
    expect(matchingApprovalReceiptIds("target", changed)).not.toContain(legacy(changed.connectionType));
  }
});
