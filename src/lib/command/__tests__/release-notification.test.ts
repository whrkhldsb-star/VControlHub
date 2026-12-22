import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandRequest } from "@/lib/command/service-requests";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";

const { db, loadJobOwnerSession, notifyCommandPending, notifyCommandResult, scoped } = vi.hoisted(() => ({
  db: {
    server: { findMany: vi.fn() },
    commandRequest: { create: vi.fn(), findFirst: vi.fn() },
    commandTarget: { findMany: vi.fn() },
    executionLog: { createMany: vi.fn() },
    commandApproval: { create: vi.fn() },
    $transaction: vi.fn(),
  },
  loadJobOwnerSession: vi.fn(),
  notifyCommandPending: vi.fn(),
  notifyCommandResult: vi.fn(),
  scoped: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/command/service-execution", () => ({ enqueueApprovedCommandExecution: vi.fn(async () => true) }));
vi.mock("@/lib/command/approval-policy-settings", () => ({ getScopedApprovalPolicies: scoped }));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession }));
vi.mock("@/lib/notification/service", () => ({ notifyCommandPending, notifyCommandResult }));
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
  notifyCommandPending.mockResolvedValue(undefined);
  notifyCommandResult.mockResolvedValue(undefined);
  scoped.mockResolvedValue({ platform: DEFAULT_APPROVAL_POLICIES, policies: DEFAULT_APPROVAL_POLICIES, matchedRules: [], perTarget: [] });
  db.$transaction.mockImplementation((work) => work(db));
  db.server.findMany.mockResolvedValue([server]);
  db.commandRequest.create.mockImplementation(({ data }) => ({ ...data, id: "request", targets: [] }));
  db.commandTarget.findMany.mockResolvedValue([{ id: "t", serverId: "s", server: endpoint }]);
});

describe("what the requester is told when a request is released", () => {
  it.each([
    ["AI_MODE_AUTO", request, requester, "AI_CHAT", { decisionSource: "AI_MODE_AUTO", recordEndpointReceipts: true }],
    ["AI_MODE_FULL_AUTO", request, requester, "AI_CHAT", { decisionSource: "AI_MODE_FULL_AUTO", recordEndpointReceipts: true }],
    ["REQUESTER_CONFIRMED", request, requester, "AI_CHAT", { decisionSource: "REQUESTER_CONFIRMED", recordEndpointReceipts: true }],
    ["SELF_REVIEW", request, requester, "AI_CHAT", { recordEndpointReceipts: true, approveOnCreate: { approverId: "owner", decisionSource: "REVIEWER" } }],
    ["POLICY_DIRECT", { ...request, submissionMode: "user" as const }, requester, "USER_UI", {}],
    ["STANDING_APPROVAL", request, null, "SCHEDULED_TASK", {}],
    ["PLAYBOOK_EXEMPT", request, null, "PLAYBOOK", {}],
  ] as const)("[U6-15] says nothing about a %s release, which nobody else decided: the result follows", async (decisionSource, input, session, origin, options) => {
    const created = await createCommandRequest(input, session, undefined, origin === "AI_CHAT" ? guard : undefined, { origin, ...options });

    expect(created).toMatchObject({ requiresApproval: false, decisionSource });
    expect(notifyCommandResult).not.toHaveBeenCalled();
    expect(notifyCommandPending).not.toHaveBeenCalled();
  });

  it("[U6-15] tells of another person's approval", async () => {
    const created = await createCommandRequest(request, { ...requester, userId: "reviewer" }, undefined, guard, {
      origin: "AI_CHAT", recordEndpointReceipts: true, approveOnCreate: { approverId: "reviewer", decisionSource: "REVIEWER" },
    });

    expect(created).toMatchObject({ requiresApproval: false, decisionSource: "REVIEWER" });
    expect(db.commandApproval.create).toHaveBeenCalledOnce();
    expect(notifyCommandResult).toHaveBeenCalledExactlyOnceWith("owner", request.title, "approved", "team", "request");
  });
});

describe("who is told that a request waits for approval", () => {
  // A token's session carries its scopes only: whether its owner may approve is read from the owner's account.
  const token = { ...requester, permissions: ["command:create", "command:execute"] as never[], roles: [] };
  const file = (command: string, options: Record<string, unknown>) =>
    createCommandRequest({ ...request, command, submissionMode: "user" as const }, token, "api", undefined, options);

  it("holds an agent's high-risk command and tells the owner it was filed for", async () => {
    loadJobOwnerSession.mockResolvedValue(requester);
    const created = await file("rm -rf /srv/app", { viaToken: true, filedByAgent: true });

    expect(created).toMatchObject({ requiresApproval: true, riskLevel: "high", origin: "API" });
    await vi.waitFor(() => expect(notifyCommandPending).toHaveBeenCalledExactlyOnceWith("owner", request.title, "team", "request", true));
  });

  it("lets the agent's everyday command run", async () => {
    expect(await file("systemctl restart nginx", { viaToken: true, filedByAgent: true })).toMatchObject({ requiresApproval: false, decisionSource: "POLICY_DIRECT" });
    expect(notifyCommandPending).not.toHaveBeenCalled();
  });

  it("does not ask an owner who may not release it", async () => {
    loadJobOwnerSession.mockResolvedValue({ ...requester, roles: [], permissions: ["command:create"] as never[] });
    await file("rm -rf /srv/app", { viaToken: true, filedByAgent: true });
    await vi.waitFor(() => expect(notifyCommandPending).toHaveBeenCalledExactlyOnceWith("owner", request.title, "team", "request", false));
  });

  it("leaves out somebody who files it on the page", async () => {
    await createCommandRequest({ ...request, submissionMode: "user" as const, approvalRequired: true }, requester, undefined, undefined, { origin: "USER_UI" });
    await vi.waitFor(() => expect(notifyCommandPending).toHaveBeenCalledExactlyOnceWith("owner", request.title, "team", "request", false));
    expect(loadJobOwnerSession).not.toHaveBeenCalled();
  });
});
