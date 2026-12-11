import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { selectPinnedKnownHostsLine } from "@/lib/ssh/known-hosts";
import { requireApprovedSshHostKey } from "@/lib/ssh/host-key";

const { db, enqueue, scoped } = vi.hoisted(() => ({
  db: { server: { findMany: vi.fn() }, setting: { findUnique: vi.fn() }, scheduledTask: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() }, deploymentRollbackRun: { findMany: vi.fn() }, commandTarget: { groupBy: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    serverAgentJob: { findMany: vi.fn() }, job: { findMany: vi.fn() }, executionLog: { create: vi.fn() }, $transaction: vi.fn() },
  enqueue: vi.fn(), scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/auth/command-execution-authz", () => ({ assertRequesterMayExecuteCommand: async () => ({ ok: true }) }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: async () => ({ userId: "editor", roles: [], permissions: ["command:execute"] }) }));
beforeEach(() => {
  vi.resetAllMocks();
  enqueue.mockResolvedValue(true);
  db.$transaction.mockImplementation(work => work(db));
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.server.findMany.mockResolvedValue([{ id: "s", enabled: true, managementMode: "DIRECT", hostKeySha256: "pin", connectionType: "SSH_KEY", sshKeyId: "key", operatingSystem: "LINUX", teamId: "team", policyTags: [] }]);
});

describe("visibility and execution evidence", () => {
  it("onboards a legacy hex pin and accepts exactly that digest in CLI dispatch", async () => {
    const algo = Buffer.from("ssh-ed25519");
    const blob = Buffer.concat([Buffer.from([0, 0, 0, algo.length]), algo, Buffer.alloc(36, 1)]);
    const hash = createHash("sha256").update(blob).digest();
    const hex = hash.toString("hex").toUpperCase();
    const line = `host ssh-ed25519 ${blob.toString("base64")}`;
    const pin = await requireApprovedSshHostKey({ ssh: { host: "host", port: 22, username: "user" }, approvedHostKeySha256: hex });
    expect(pin).toBe(`SHA256:${hash.toString("base64url").replaceAll("-", "+").replaceAll("_", "/")}`);
    expect(selectPinnedKnownHostsLine(line, hex)).toBe(line);
    expect(() => selectPinnedKnownHostsLine(line, "ff".repeat(32))).toThrow();
  });
});
