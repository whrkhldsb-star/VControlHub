import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRequest } from "@/lib/command/service-requests";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";

const { db, notifyCommandResult, scoped } = vi.hoisted(() => ({
  db: {
    server: { findMany: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn() },
    commandTarget: { findMany: vi.fn() },
    executionLog: { createMany: vi.fn() },
    commandApproval: { create: vi.fn() },
    $transaction: vi.fn(),
  },
  notifyCommandResult: vi.fn(),
  scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: vi.fn(async () => true) }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending: vi.fn(async () => {}), notifyCommandResult }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

const server = {
  id: "s", enabled: true, teamId: "team", policyTags: [], operatingSystem: "LINUX", onboardingStatus: "READY",
  managementMode: "DIRECT", agentLastSeenAt: null, connectionType: "SSH_KEY", sshKeyId: "key", password: null,
  hostKeySha256: "pin", metricSnapshots: [],
};
const endpoint = {
  host: "10.0.0.1", port: 22, username: "root", hostKeySha256: "pin", managementMode: "DIRECT", agentTokenHash: null,
  teamId: "team", operatingSystem: "LINUX", connectionType: "SSH_KEY", sshKeyId: "key",
};
const requester = {
  userId: "owner", currentTeamId: "team", roles: ["admin" as const],
  permissions: ["ai:chat", "ai:action:auto", "ai:action:full-auto", "command:create", "command:execute", "command:approve"] as never[],
};
const request = { title: "自动执行 · AI 助手：执行命令", command: "uptime", submissionMode: "assistant" as const, serverIds: ["s"], requesterId: "owner", teamId: "team", approvalRequired: false };
const guard = vi.fn(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  notifyCommandResult.mockResolvedValue(undefined);
  scoped.mockResolvedValue({ platform: DEFAULT_APPROVAL_POLICIES, policies: DEFAULT_APPROVAL_POLICIES, matchedRules: [], perTarget: [] });
  db.$transaction.mockImplementation((work) => work(db));
  db.server.findMany.mockResolvedValue([server]);
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.commandTarget.findMany.mockResolvedValue([{ id: "t", serverId: "s", server: endpoint }]);
});

describe("the requester's notice for a request released at creation", () => {
  it.each([
    ["AI_MODE_AUTO", "autoSubmitted"],
    ["AI_MODE_FULL_AUTO", "autoSubmitted"],
    ["REQUESTER_CONFIRMED", "confirmed"],
  ] as const)("[U6-15] says a %s release was not a person's approval", async (decisionSource, notice) => {
    const created = await createCommandRequest(request, requester, undefined, guard, { origin: "AI_CHAT", decisionSource, recordEndpointReceipts: true });

    expect(created).toMatchObject({ requiresApproval: false, decisionSource });
    expect(notifyCommandResult).toHaveBeenCalledExactlyOnceWith("owner", request.title, notice, "team", "request");
  });

  it.each([
    ["reviewer", "REVIEWER"],
    ["owner", "SELF_REVIEW"],
  ] as const)("[U6-15] calls a release approved by %s an approval", async (approverId, decisionSource) => {
    const created = await createCommandRequest(request, { ...requester, userId: approverId }, undefined, guard, {
      origin: "AI_CHAT", recordEndpointReceipts: true, approveOnCreate: { approverId, decisionSource: "REVIEWER" },
    });

    expect(created).toMatchObject({ requiresApproval: false, decisionSource });
    expect(db.commandApproval.create).toHaveBeenCalledOnce();
    expect(notifyCommandResult).toHaveBeenCalledExactlyOnceWith("owner", request.title, "approved", "team", "request");
  });
});

describe("the requester's notice for a request nobody had to decide on", () => {
  it.each([
    ["the policy lets a user's run through", "POLICY_DIRECT", { ...request, submissionMode: "user" as const }, requester, "USER_UI"],
    ["a scheduled task runs on its standing approval", "STANDING_APPROVAL", request, null, "SCHEDULED_TASK"],
    ["a playbook step runs on the playbook's exemption", "PLAYBOOK_EXEMPT", request, null, "PLAYBOOK"],
  ] as const)("says it was submitted, not approved, when %s", async (_case, decisionSource, input, session, origin) => {
    const created = await createCommandRequest(input, session, undefined, undefined, { origin });

    expect(created).toMatchObject({ requiresApproval: false, decisionSource });
    expect(db.commandApproval.create).not.toHaveBeenCalled();
    expect(notifyCommandResult).toHaveBeenCalledExactlyOnceWith("owner", input.title, "submitted", "team", "request");
  });
});
