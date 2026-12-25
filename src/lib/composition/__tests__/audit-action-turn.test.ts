import { beforeEach, describe, expect, it, vi } from "vitest";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "@/lib/ai/hosted-disclosure";
import type { SessionPayload } from "@/lib/auth/session";
import { projectAuditAction } from "../audit-action";

const db = vi.hoisted(() => ({
  aiMessage: { findMany: vi.fn() },
  aiHostedAction: { findMany: vi.fn() },
  server: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma: db }));

const session = {
  userId: "owner", roles: ["admin"], currentTeamId: "team",
  permissions: ["ai:chat", "command:create", "server:read", "server:ssh"],
} as SessionPayload;
const now = new Date();
const later = (ms: number) => new Date(+now + ms);
/** The sources a reply recorded when it was written: here, the listing this turn returned. */
const sources = (actions: string[]) => encodeAssistantDisclosure({ ...emptyDisclosureDependencies(), actions });
const action = {
  id: "action", messageId: "proposal", toolCallId: "call", actionType: "execute_command", teamId: "team",
  params: JSON.stringify({ command: "whoami" }), result: null, serverId: null, targetServerIds: [],
  conversationId: "chat", conversation: { id: "chat", title: "Check", createdBy: "owner", teamId: "team" },
  message: { disclosure: sources([]), content: "", reasoningContent: null, toolCalls: "[]" },
  actionName: "Execute command", riskLevel: "low", effectiveRisk: "low", status: "COMPLETED",
  decisionSource: "AI_MODE_AUTO", modeAtDecision: "AUTO",
  createdAt: now, approvedAt: null, executedAt: now, completedAt: now,
} satisfies NonNullable<Parameters<typeof projectAuditAction>[0]>;
const redacted = JSON.stringify({ redacted: true, data: null });

beforeEach(() => vi.resetAllMocks());

describe("audit evidence for a conversation command", () => {
  it("anchors the instruction at the proposal and checks both receipt identifiers", async () => {
    const instruction = { id: "user", role: "user", content: "Check my identity", createdAt: now };
    const tool = { role: "tool", toolCallId: "call", createdAt: later(1) };
    db.aiMessage.findMany.mockResolvedValueOnce([instruction]).mockResolvedValueOnce([
      instruction,
      { id: "proposal", role: "assistant", content: "", createdAt: now },
      { ...tool, id: "other", content: "unrelated" },
      { ...tool, id: "dup", toolCallId: "other", content: '{"actionId":"action"}' },
      { ...tool, id: "action", content: "exit 0" },
    ]);
    const origin = await projectAuditAction(action, session, "team", new Set(), true);
    expect(db.aiMessage.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { role: "user", conversationId: "chat", conversation: { createdBy: "owner", teamId: "team" } },
      cursor: { id: "proposal" }, take: 1,
    });
    expect(origin?.messages.map(m => m.content)).toEqual(["Check my identity", "whoami", "exit 0"]);
  });

  describe("a turn that lists servers before it runs the command", () => {
    const instruction = { id: "user", role: "user", content: "Run whoami on the backup server", toolCallId: null, createdAt: now };
    const listed = (ids: string[]) => JSON.stringify({ success: true, data: { servers: ids.map(id => ({ id, name: id })) } });
    function turn(listedServers: string[]) {
      const listing = { id: "listing", role: "tool", toolCallId: "call-list", content: listed(listedServers), createdAt: later(2) };
      db.aiMessage.findMany.mockResolvedValueOnce([instruction]).mockResolvedValueOnce([
        instruction,
        // The model first named a server that does not exist: the error says nothing about any server.
        { id: "miss", role: "tool", toolCallId: "call-miss", createdAt: later(1),
          content: JSON.stringify({ success: false, data: null, error: "No such server", nonDisclosing: true }) },
        listing,
        { id: "proposal", role: "assistant", content: "", toolCallId: null, createdAt: later(3) },
        { id: "action", role: "tool", toolCallId: "call", content: "backup-operator", createdAt: later(4) },
      ]);
      db.aiHostedAction.findMany.mockResolvedValue([{
        id: "listing", conversationId: "chat", messageId: "first-call", toolCallId: "call-list", actionType: "list_servers",
        teamId: "team", serverId: null, targetServerIds: [], params: "{}", result: listing.content,
        message: { disclosure: sources([]), content: "", reasoningContent: null, toolCalls: "[]" },
      }]);
      return { ...action, serverId: "srv-backup", createdAt: later(3), message: { ...action.message, disclosure: sources(["listing"]) } };
    }

    it("shows the proposal and its receipt when the viewer may still see the listing", async () => {
      db.server.findMany.mockResolvedValue([{ id: "srv-backup", teamId: "team" }]);
      const origin = await projectAuditAction(turn(["srv-backup"]), session, "team", new Set(["srv-backup"]), true);
      expect(origin?.messages.map(m => m.content)).toEqual(["Run whoami on the backup server", "whoami", "backup-operator"]);
      expect(db.aiHostedAction.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { conversationId: "chat" } });
    });

    it("withholds both while the listing names a server the viewer may no longer read", async () => {
      db.server.findMany.mockResolvedValue([{ id: "srv-backup", teamId: "team" }]);
      const origin = await projectAuditAction(turn(["srv-backup", "srv-finance"]), session, "team", new Set(["srv-backup"]), true);
      expect(origin?.messages.map(m => m.content)).toEqual(["Run whoami on the backup server", "", redacted]);
    });
  });

  it("shows an automation's command only to a viewer who may connect to its servers, as the conversation does", async () => {
    const operator = { ...session, roles: ["operator"] } as SessionPayload;
    // The creator still reads the server but may no longer connect to it.
    db.server.findMany.mockImplementation(async ({ where }: { where: unknown }) =>
      JSON.stringify(where).includes("canConnect") ? [] : [{ id: "srv", teamId: "team" }]);
    db.aiMessage.findMany.mockResolvedValue([]);
    const automation = {
      ...action, actionType: "create_automation_task", actionName: "Create automation task", targetServerIds: ["srv"],
      params: JSON.stringify({ name: "restart", command: "systemctl restart nginx", targetScope: "selected", serverIds: ["srv"] }),
    };
    const origin = await projectAuditAction(automation, operator, "team", new Set(["srv"]), true);
    expect(origin?.paramsSummary).toEqual({ serverIds: [] });
  });

  it("shows no turn for a card the page proposed, which carries the message of the change it undoes", async () => {
    const rollback = { ...action, toolCallId: null, actionType: "rollback_config", params: JSON.stringify({ rollbackOf: "change" }) };
    const origin = await projectAuditAction(rollback, session, "team", new Set(), true);
    expect(origin).toMatchObject({ conversationVisible: true, rollbackOf: "change", messages: [] });
    expect(db.aiMessage.findMany).not.toHaveBeenCalled();
  });
});
