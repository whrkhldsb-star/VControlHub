// @vitest-environment jsdom
import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const db = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), createMany: vi.fn(), update: vi.fn() },
    revokedSession: { findUnique: vi.fn(), createMany: vi.fn() },
    role: { findUnique: vi.fn() },
    team: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    teamMember: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    identityTemplate: { findMany: vi.fn() },
    userServerAccess: { deleteMany: vi.fn() },
    userStorageAccess: { deleteMany: vi.fn(), findMany: vi.fn() },
    userRole: { upsert: vi.fn(), deleteMany: vi.fn() },
    shareLink: { updateMany: vi.fn() },
    snippet: { create: vi.fn(), findMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), findMany: vi.fn() },
    server: { findMany: vi.fn() },
    aiHostedAction: { findFirst: vi.fn() },
    aiMessage: { findMany: vi.fn() },
    auditLog: { findMany: vi.fn(), count: vi.fn(), create: vi.fn() },
    deploymentRun: { findMany: vi.fn() },
    deploymentRollbackRun: { findMany: vi.fn() },
    ticket: { findMany: vi.fn() },
    storageNode: { findFirst: vi.fn(), findMany: vi.fn() },
    fileEntry: { findFirst: vi.fn() },
    setting: { findMany: vi.fn(), findUnique: vi.fn() },
    apiToken: { create: vi.fn(), updateMany: vi.fn() },
  };
  return {
    db,
    revoked: new Map<string, { sid: string; userId: string; expiresAt: Date }>(),
    publish: vi.fn(),
    getApiSession: vi.fn(),
    session: { current: null as unknown },
    previewImport: vi.fn(),
    executeImport: vi.fn(),
    createCommandRequest: vi.fn(),
    fetchTargetOutputTails: vi.fn(),
    apiPost: vi.fn(),
  };
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/db", () => ({ prisma: h.db, isUniqueViolation: () => false }));
vi.mock("@/lib/notification/bus", () => ({ getNotificationBus: () => ({ publish: h.publish }) }));
vi.mock("@/lib/auth/api-session", () => ({ getApiSession: h.getApiSession }));
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: async (request: Request, _options: unknown, handler: (ctx: { session: unknown; body: unknown }) => Promise<Response>) => {
    try {
      const body = await request.clone().json().catch(() => undefined);
      return await handler({ session: h.session.current, body });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return new Response(JSON.stringify({ error: (error as Error).message, kind: (error as Error).name }), { status });
    }
  },
}));
vi.mock("@/lib/command/service", () => ({
  createCommandRequest: h.createCommandRequest,
  cancelCommandRequest: vi.fn(),
  listCommandRequestPage: vi.fn(),
}));
vi.mock("@/lib/command/target-output", () => ({ COMMAND_DETAIL_OUTPUT_TAIL_CHARS: 8000, fetchTargetOutputTails: h.fetchTargetOutputTails }));
vi.mock("@/lib/command/visibility", async (original) => ({
  ...(await original<typeof import("@/lib/command/visibility")>()),
  withVisibleCommandLogs: async (rows: unknown[]) => rows,
}));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/http/api-client")>()),
  api: { post: h.apiPost },
}));
import { POST as submitCommand } from "@/app/api/commands/route";
import { DirectCommandComposer } from "@/components/command/direct-command-composer";
import { getAuditEvidenceChain } from "@/lib/composition/audit-chain";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import { listAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import { type SessionPayload } from "@/lib/auth/session";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

type Row = Record<string, unknown>;

beforeEach(() => {
  vi.resetAllMocks();
  h.revoked.clear();
  h.session.current = null;
  h.db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: unknown) => unknown)(h.db) : Promise.all(arg as unknown[])));
  h.db.$queryRaw.mockResolvedValue([]);
  h.db.revokedSession.findUnique.mockImplementation(async ({ where }: { where: { sid: string } }) => (h.revoked.has(where.sid) ? { sid: where.sid } : null));
  h.db.revokedSession.createMany.mockImplementation(async ({ data }: { data: Array<{ sid: string; userId: string; expiresAt: Date }> }) => {
    let count = 0;
    for (const row of data) {
      if (h.revoked.has(row.sid)) continue;
      h.revoked.set(row.sid, row);
      count += 1;
    }
    return { count };
  });
  h.db.shareLink.updateMany.mockResolvedValue({ count: 0 });
  h.db.auditLog.create.mockResolvedValue({});
  for (const delegate of [h.db.server, h.db.aiMessage, h.db.auditLog, h.db.deploymentRun, h.db.deploymentRollbackRun, h.db.ticket,
    h.db.storageNode, h.db.snippet, h.db.commandRequest, h.db.setting, h.db.team, h.db.userStorageAccess]) {
    delegate.findMany.mockResolvedValue([]);
  }
  h.fetchTargetOutputTails.mockResolvedValue(new Map());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// ─────────────────────────────────────────────────────────────────────────────
const at = new Date("2026-11-28T01:00:00Z");
function commandRequest(over: Row = {}) {
  return {
    id: "cr-1", title: "Restart app", command: "systemctl restart app", reason: "deploy", status: "COMPLETED", origin: "USER_UI",
    riskLevel: "high", riskReasons: [], decisionSource: "REVIEWER", policyEvidence: null, canaryFirst: false, maxConcurrency: 5,
    stopOnFailure: false, haltReason: null, haltedAt: null, requesterId: "u_requester", teamId: "team-1", idempotencyKey: null,
    initiatedByType: "USER", createdAt: at, updatedAt: at,
    requester: { id: "u_requester", username: "requester", displayName: null },
    approvals: [],
    targets: [{
      id: "tgt-1", serverId: "srv-1", dispatchOrder: 0, status: "COMPLETED", skipReason: null, executionChannel: "SSH",
      fallbackReason: null, outcomeUnknown: false, exitCode: 0, startedAt: at, finishedAt: at,
      server: { id: "srv-1", name: "web-1", host: "10.0.0.1", port: 22, teamId: "team-1" },
    }],
    executionLogs: [],
    ...over,
  };
}
const viewer = (permissions: string[], over: Partial<SessionPayload> = {}): SessionPayload => ({
  userId: "u_viewer", username: "viewer", roles: [], permissions: permissions as SessionPayload["permissions"], currentTeamId: "team-1", mustChangePassword: false, ...over,
});

describe("F3 — the audit chain discloses tickets only to those who may read them", () => {
  beforeEach(() => {
    h.db.commandRequest.findFirst.mockResolvedValue(commandRequest());
    h.db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    h.db.ticket.findMany.mockResolvedValue([{ id: "t-1", title: "Incident", status: "OPEN", priority: "HIGH", description: "body", createdAt: at }]);
  });

  it("reads no ticket at all without ticket:read", async () => {
    const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "server:read"]));
    expect(h.db.ticket.findMany).not.toHaveBeenCalled();
    expect(chain.tickets).toEqual([]);
  });

  it("limits a non-manager to tickets they created or are assigned, before any field is read", async () => {
    const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "ticket:read"]));
    const query = h.db.ticket.findMany.mock.calls[0]![0] as { where: { AND: Row[] }; select: Row };
    expect(query.where.AND).toContainEqual({ OR: [{ createdBy: "u_viewer" }, { assigneeId: "u_viewer" }] });
    expect(query.where.AND).toContainEqual({ relatedCommandId: "cr-1" });
    // No column the schema lacks (the old `ticketNo` select failed every chain).
    expect(query.select).not.toHaveProperty("ticketNo");
    expect(chain.tickets).toEqual([{ id: "t-1", ticketNo: "t-1", title: "Incident", status: "OPEN", priority: "HIGH", description: "body", createdAt: at.toISOString() }]);
  });

  it("gives a ticket manager the customer's linked tickets", async () => {
    await getAuditEvidenceChain("cr-1", viewer(["audit:read", "ticket:read", "ticket:manage"]));
    const query = h.db.ticket.findMany.mock.calls[0]![0] as { where: { AND: Row[] } };
    expect(JSON.stringify(query.where)).not.toContain("assigneeId");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F4 — a blank command title never copies the command into the audit trail", () => {
  const secretLine = "curl -H 'Authorization: Bearer s3cr3t-token' https://internal.example/api";

  it("recognises a title copied from the command (the old blank-title default)", () => {
    expect(isCommandDerivedTitle(secretLine.slice(0, 120), secretLine + "\necho done")).toBe(true);
    expect(isCommandDerivedTitle("curl -H", `  ${secretLine}`)).toBe(true);
    expect(isCommandDerivedTitle("echo done", `${secretLine}\r\necho done`)).toBe(true);
    expect(isCommandDerivedTitle("Restart nginx", "systemctl restart nginx")).toBe(false);
    expect(isCommandDerivedTitle("", secretLine)).toBe(false);
  });

  it("withholds a command-derived title in the evidence chain from whoever may not read the body", async () => {
    h.db.commandRequest.findFirst.mockResolvedValue(commandRequest({ title: secretLine.slice(0, 120), command: secretLine }));
    h.db.auditLog.findMany.mockResolvedValue([{ id: "al-1", action: "command.submit", severity: "INFO", createdAt: at, actor: null,
      detail: { commandRequestId: "cr-1", title: secretLine.slice(0, 120), status: "COMPLETED" } }]);
    const hidden = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "command:read"]));
    expect(hidden.commandRequest).toMatchObject({ title: "", titleHidden: true, command: "", commandHidden: true });
    expect(hidden.auditLogs[0]!.detail).toEqual({ commandRequestId: "cr-1", status: "COMPLETED", titleHidden: true });
    expect(JSON.stringify(hidden)).not.toContain("s3cr3t-token");

    const reviewer = await getAuditEvidenceChain("cr-1", viewer(["audit:read", "command:read", "command:approve"]));
    expect(reviewer.commandRequest).toMatchObject({ title: secretLine.slice(0, 120), titleHidden: false });
  });

  it("keeps a title the operator wrote", async () => {
    h.db.commandRequest.findFirst.mockResolvedValue(commandRequest());
    const chain = await getAuditEvidenceChain("cr-1", viewer(["audit:read"]));
    expect(chain.commandRequest).toMatchObject({ title: "Restart app", titleHidden: false, commandHidden: true });
  });

  it("withholds it in the audit list and the bulk export too", async () => {
    const logs = [
      { id: "1", action: "command.submit", actorId: "u_requester", severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-1", title: secretLine.slice(0, 120) } },
      { id: "2", action: "command.submit", actorId: "u_requester", severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-2", title: "Restart app" } },
      { id: "3", action: "command.execute.completed", actorId: null, severity: "INFO", createdAt: at, actor: null, detail: { commandRequestId: "cr-gone", title: "rm -rf /tmp/x", requesterId: "u_requester" } },
    ];
    h.db.$queryRaw.mockImplementation(async query => query.text.includes("AS total") ? [{ total: logs.length }] : logs);
    h.db.commandRequest.findMany.mockResolvedValue([
      { id: "cr-1", requesterId: "u_requester", command: secretLine },
      { id: "cr-2", requesterId: "u_requester", command: "systemctl restart app" },
    ]);
    const auditor: SessionPayload = { userId: "u_auditor", username: "auditor", roles: [], mustChangePassword: false, currentTeamId: "team-1", permissions: ["audit:read", "command:read"] };

    const listed = await listAuditLogs({ session: auditor });
    expect(listed.logs.map((log) => log.detail)).toEqual([
      { commandRequestId: "cr-1", titleHidden: true },
      { commandRequestId: "cr-2", title: "Restart app" },
      // The request is gone: its title cannot be compared and stays hidden.
      { commandRequestId: "cr-gone", requesterId: "u_requester", titleHidden: true },
    ]);

    const { batches } = await prepareAuditExport({ session: auditor });
    const exported = [];
    for await (const page of batches) exported.push(...page);
    expect(JSON.stringify(exported)).not.toContain("s3cr3t-token");
    expect(JSON.stringify(exported)).not.toContain("rm -rf");

    // The requester and reviewers read their commands anyway.
    const requester = await listAuditLogs({ session: { ...auditor, userId: "u_requester" } });
    expect(requester.logs[0]!.detail).toMatchObject({ title: secretLine.slice(0, 120) });
    const reviewer = await listAuditLogs({ session: { ...auditor, permissions: ["audit:read", "command:read", "command:approve"] } });
    expect(reviewer.logs[0]!.detail).toMatchObject({ title: secretLine.slice(0, 120) });
  });

  it("does not copy a command-derived title into a new command.submit audit record", async () => {
    h.session.current = { userId: "u_requester", username: "requester", roles: ["admin"], mustChangePassword: false, currentTeamId: "team-1" };
    const submit = (title: string) => {
      h.createCommandRequest.mockResolvedValueOnce({ id: "cmd-1", title, command: secretLine, status: "PENDING_APPROVAL", targets: [], requiresApproval: true });
      return submitCommand(new Request("http://hub.test/api/commands", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, command: secretLine, serverIds: ["srv-1"], approvalRequired: true }),
      }));
    };
    expect((await submit(secretLine.slice(0, 120))).status).toBe(201);
    expect(JSON.stringify(h.db.auditLog.create.mock.calls)).not.toContain("s3cr3t-token");
    expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { action: "command.submit", detail: { commandRequestId: "cmd-1", titleHidden: true } } });

    await submit("Rotate API credentials");
    expect(h.db.auditLog.create.mock.calls.at(-1)![0]).toMatchObject({ data: { detail: { title: "Rotate API credentials" } } });
  });

  it("gives a blank title a neutral default in the composer", async () => {
    const posted: Row[] = [];
    h.apiPost.mockImplementation(async (url: string, body: Row) => {
      if (url === "/api/commands/preview") return { preview: { riskLevel: "low", riskReasons: [], denylisted: false, requiresApproval: true } };
      posted.push(body);
      return { command: { id: "cmd-1", status: "PENDING_APPROVAL", riskLevel: "low", targets: [{}] } };
    });
    renderWithI18n(createElement(DirectCommandComposer, {
      servers: [{ id: "a", name: "Alpha", host: "a.local" }],
      allowDirectExecution: false,
      initial: { command: secretLine, serverIds: ["a"] },
    }), { locale: "en" });
    // The request is only sent once its risk preview is in.
    await screen.findByText("Will queue for approval");
    fireEvent.click(screen.getByRole("button", { name: "Request approval" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.title).toBe("Run server command");
    expect(String(posted[0]!.title)).not.toContain("s3cr3t");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("F6 — the chain shows stored AI output only under today's conversation rules", () => {
  const creator = (permissions: string[], over: Partial<SessionPayload> = {}) =>
    viewer(permissions, { userId: "u_creator", ...over });
  const allowed = ["audit:read", "ai:chat", "server:read", "server:ssh", "command:read", "command:create"];
  const messages = [
    { id: "m-user", role: "user", content: "show me the app token", toolCallId: null, createdAt: at },
    { id: "m-call", role: "assistant", content: "Reading it now.", toolCallId: null, createdAt: at },
    { id: "act-1", role: "tool", content: JSON.stringify({ success: true, data: { stdout: "value=42" } }), toolCallId: "call-1", createdAt: at },
    { id: "m-after", role: "assistant", content: "The value is 42.", toolCallId: null, createdAt: at },
  ];
  beforeEach(() => {
    h.db.commandRequest.findFirst.mockResolvedValue(commandRequest({
      title: "AI: execute_command", command: "cat /etc/app/token", requesterId: "u_creator", origin: "AI_CHAT",
      idempotencyKey: "ai-hosted-action:act-1", initiatedByType: "ASSISTANT",
    }));
    h.db.aiHostedAction.findFirst.mockResolvedValue({
      id: "act-1", conversationId: "conv-1", messageId: "m-call", toolCallId: "call-1", serverId: "srv-1", targetServerIds: [],
      actionType: "execute_command", actionName: "Run", params: JSON.stringify({ serverId: "srv-1", command: "cat /etc/app/token" }),
      status: "COMPLETED", riskLevel: "high", effectiveRisk: "high", decisionSource: "REVIEWER", modeAtDecision: "CONFIRM",
      result: JSON.stringify({ success: true }), createdAt: at, approvedAt: null, executedAt: null, completedAt: at,
      conversation: { id: "conv-1", title: "Ops", createdBy: "u_creator", teamId: "team-1" },
    });
    h.db.aiMessage.findMany.mockResolvedValue(messages);
    h.db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
  });
  const redacted = JSON.stringify({ redacted: true, data: null });

  it("returns the tool reply and params to a creator who still holds every grant", async () => {
    const chain = await getAuditEvidenceChain("cr-1", creator(allowed));
    expect(chain.aiOrigin?.paramsSummary).toHaveProperty("command");
    expect(chain.aiOrigin?.messages.map((m) => m.content)).not.toContain(redacted);
  });

  it("withholds them once the creator lost the action's permission", async () => {
    const chain = await getAuditEvidenceChain("cr-1", creator(allowed.filter((p) => p !== "server:ssh")));
    expect(chain.aiOrigin?.paramsSummary).toBeNull();
    expect(chain.aiOrigin?.messages.map((m) => m.content)).toEqual(["show me the app token", "Reading it now.", redacted]);
  });

  it("withholds them once the creator lost the server grant (the command cannot be split by server)", async () => {
    h.db.server.findMany.mockResolvedValue([]);
    const chain = await getAuditEvidenceChain("cr-1", creator(allowed));
    expect(chain.aiOrigin?.paramsSummary).toEqual({});
    expect(chain.aiOrigin?.messages[2]?.content).toBe(redacted);
    expect(chain.aiOrigin?.messages).toHaveLength(3);
  });

  it("asks for the connect grant on servers a shell ran on", async () => {
    await getAuditEvidenceChain("cr-1", creator(allowed));
    const actionQuery = h.db.server.findMany.mock.calls.map(([args]) => JSON.stringify(args)).find((query) => query.includes("canConnect"));
    expect(actionQuery).toBeDefined();
  });
});
