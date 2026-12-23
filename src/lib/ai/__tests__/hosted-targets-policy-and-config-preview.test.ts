import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission, RoleKey } from "@/lib/auth/rbac";

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  // The status check also reports the services marked "tell me when it stops": none here.
  serverServiceWatch: { findMany: async () => [] },
  aiHostedAction: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  server: { findFirst: vi.fn(), findMany: vi.fn() },
  setting: { findMany: vi.fn(), findUnique: vi.fn(async () => ({ value: "300000" })) },
  approvalPolicyOverride: { findMany: vi.fn() },
  aiMessage: { create: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  commandRequest: { findUnique: vi.fn(), findFirst: vi.fn() },
  commandTarget: { findMany: vi.fn() },
}));
const commandServiceMock = vi.hoisted(() => ({ createCommandRequest: vi.fn() }));
const agentDispatchMock = vi.hoisted(() => ({ executeCommandWithAgent: vi.fn() }));
const sshClientMock = vi.hoisted(() => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
const auditMock = vi.hoisted(() => ({ auditUserAction: vi.fn(), auditAssistantAction: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/command/service", async () => ({ ...commandServiceMock, ...await import("@/lib/command/reviewed-content") }));
vi.mock("@/lib/command/agent-dispatch", () => agentDispatchMock);
vi.mock("@/lib/ssh/client", () => sshClientMock);
vi.mock("@/lib/auth/audit-log", () => auditMock);
vi.mock("ssh2", () => ({ Client: vi.fn() }));

type ServerRow = {
  id: string; name: string; host: string; teamId: string | null; operatingSystem: string; managementMode: string;
  policyTags: string[]; osDialect: null; enabled: boolean; agentTokenHash: string | null; connectionType: string;
  password: string | null; sshKey: null; hostKeySha256: string | null; port: number; username: string; sshKeyId: null;
};

function server(id: string, overrides: Partial<ServerRow> = {}): ServerRow {
  return {
    id, name: `name-${id}`, host: `10.0.0.${id.length}`, teamId: "team_a", operatingSystem: "LINUX", managementMode: "AGENT",
    policyTags: [], osDialect: null, enabled: true, agentTokenHash: "hash", connectionType: "PASSWORD", password: null,
    sshKey: null, hostKeySha256: null, port: 22, username: "root", sshKeyId: null, ...overrides,
  };
}

let inventory: Record<string, ServerRow> = {};
function useInventory(rows: ServerRow[]) {
  inventory = Object.fromEntries(rows.map((row) => [row.id, row]));
  prismaMock.server.findMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) => {
    const ids = args?.where?.id?.in ?? Object.keys(inventory);
    // Database order, deliberately not the order asked for.
    return [...ids].sort().flatMap((id) => (inventory[id] ? [inventory[id]] : []));
  });
  prismaMock.server.findFirst.mockImplementation(async (args: { where?: { id?: string } }) => {
    const id = args?.where?.id;
    return (id && inventory[id]) ?? null;
  });
}

const admin = { userId: "admin_1", roles: ["admin"] as RoleKey[], currentTeamId: "team_a" };

async function tool(name: string) {
  const { getToolByName } = await import("../hosted-tools");
  return getToolByName(name)!;
}

async function propose(name: string, args: Record<string, unknown>, session = admin) {
  const { createHostedAction } = await import("../hosted-service");
  return createHostedAction({ conversationId: "conv", messageId: "msg", toolCallId: "call", tool: await tool(name), args, userId: session.userId, session });
}

function createdData() {
  const call = prismaMock.aiHostedAction.create.mock.calls.at(-1)![0] as { data: Record<string, unknown> };
  return { ...call.data, params: JSON.parse(call.data.params as string) as Record<string, unknown> } as Record<string, unknown> & { params: Record<string, unknown> };
}

describe("R20 hosted service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((write: (tx: typeof prismaMock) => unknown) => write(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "ASSISTED", automationModeExpiresAt: null, pinnedServerIds: [] }]);
    prismaMock.$executeRaw.mockResolvedValue(1);
    prismaMock.setting.findMany.mockResolvedValue([]);
    prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([]);
    prismaMock.aiHostedAction.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "act_1", ...data }));
    prismaMock.aiHostedAction.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiMessage.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.aiMessage.findMany.mockResolvedValue([]);
    useInventory([server("srv_a"), server("srv_b"), server("srv_c")]);
  });

  describe("multi-server execute_command (Item 3)", () => {
    it("keeps the model's order, binds the first server and persists every target with safe rollout defaults", async () => {
      await propose("execute_command", { serverIds: ["srv_c", "srv_a", "srv_b"], command: "uptime", reason: "check" });
      const data = createdData();
      expect(data.serverId).toBe("srv_c");
      expect(data.targetServerIds).toEqual(["srv_c", "srv_a", "srv_b"]);
      expect(data.params).toMatchObject({
        serverId: "srv_c",
        serverIds: ["srv_c", "srv_a", "srv_b"],
        canaryFirst: true,
        stopOnFailure: true,
        maxConcurrency: 2,
      });
      expect((data.params.serverSnapshots as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["srv_c", "srv_a", "srv_b"]);
    });

    it("keeps explicit rollout choices and clamps nothing the schema refuses", async () => {
      await propose("execute_command", { serverIds: ["srv_a", "srv_b"], canaryFirst: false, stopOnFailure: false, maxConcurrency: 5, command: "uptime", reason: "r" });
      expect(createdData().params).toMatchObject({ canaryFirst: false, stopOnFailure: false, maxConcurrency: 5 });
      await expect(propose("execute_command", { serverIds: ["srv_a"], maxConcurrency: 9, command: "uptime", reason: "r" })).rejects.toThrow();
    });

    it("forwards ordered targets and the rollout to the command request", async () => {
      const { buildAssistantCommandRequestPayload } = await import("../hosted-helpers");
      const payload = await buildAssistantCommandRequestPayload({
        tool: await tool("execute_command"),
        args: { serverIds: ["srv_b", "srv_a"], canaryFirst: true, stopOnFailure: true, maxConcurrency: 3, command: "uptime", reason: "r" },
        userId: "u", serverId: "srv_b", teamId: "team_a",
      });
      expect(payload).toMatchObject({ serverIds: ["srv_b", "srv_a"], canaryFirst: true, stopOnFailure: true, maxConcurrency: 3, command: "uptime" });
    });

    it("refuses serverIds combined with serverId or serverQuery", async () => {
      await expect(propose("execute_command", { serverIds: ["srv_a"], serverId: "srv_a", command: "uptime", reason: "r" })).rejects.toThrow(/serverIds/);
      await expect(propose("execute_command", { serverIds: ["srv_a"], serverQuery: "web", command: "uptime", reason: "r" })).rejects.toThrow(/serverIds/);
      expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    });

    it("refuses duplicates, empty lists and more than 20 targets", async () => {
      await expect(propose("execute_command", { serverIds: ["srv_a", "srv_a"], command: "uptime", reason: "r" })).rejects.toThrow(/srv_a/);
      await expect(propose("execute_command", { serverIds: [], command: "uptime", reason: "r" })).rejects.toThrow(/20/);
      const many = Array.from({ length: 21 }, (_, index) => `srv_${index}`);
      await expect(propose("execute_command", { serverIds: many, command: "uptime", reason: "r" })).rejects.toThrow(/20/);
    });

    it("is all or nothing: one unavailable target refuses the whole run", async () => {
      await expect(propose("execute_command", { serverIds: ["srv_a", "srv_missing"], command: "uptime", reason: "r" })).rejects.toThrow(/srv_missing/);
      expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    });

    it("refuses targets of more than one customer, or of mixed operating systems", async () => {
      useInventory([server("srv_a"), server("srv_b", { teamId: "team_b" })]);
      await expect(propose("execute_command", { serverIds: ["srv_a", "srv_b"], command: "uptime", reason: "r" })).rejects.toThrow(/customer|客户/);
      useInventory([server("srv_a"), server("srv_w", { operatingSystem: "WINDOWS" })]);
      await expect(propose("execute_command", { serverIds: ["srv_a", "srv_w"], command: "uptime", reason: "r" })).rejects.toThrow(/Windows/);
      useInventory([server("srv_w1", { operatingSystem: "WINDOWS" }), server("srv_w2", { operatingSystem: "WINDOWS", managementMode: "DIRECT" })]);
      await expect(propose("execute_command", { serverIds: ["srv_w1", "srv_w2"], command: "dir", reason: "r" })).rejects.toThrow(/Agent/);
    });

    it("binds a single-target card without rollout or target list fields", async () => {
      await propose("execute_command", { serverId: "srv_a", canaryFirst: true, maxConcurrency: 3, command: "uptime", reason: "r" });
      const data = createdData();
      expect(data).not.toHaveProperty("targetServerIds");
      expect(data.effectiveRisk).toBe("medium");
      expect(data.params).toEqual({
        serverId: "srv_a", command: "uptime", reason: "r", serverSnapshot: { id: "srv_a", name: "name-srv_a", host: "10.0.0.5" },
        commandRisk: "low", commandOperatingSystem: "LINUX",
        targetEndpointFingerprints: [expect.stringMatching(/^[0-9a-f]{64}$/)],
        reviewedCommand: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/), executionTimeoutMs: 300_000 },
      });
      const { buildAssistantCommandRequestPayload } = await import("../hosted-helpers");
      const payload = await buildAssistantCommandRequestPayload({ tool: await tool("execute_command"), args: data.params, userId: "u", serverId: "srv_a", teamId: "team_a" });
      expect(payload.serverIds).toEqual(["srv_a"]);
      expect(payload).not.toHaveProperty("canaryFirst");
      expect(payload).not.toHaveProperty("maxConcurrency");
      expect(payload).not.toHaveProperty("stopOnFailure");
    });

    it("auto-executes a canaried multi-target run in FULL_AUTO and forwards its rollout", async () => {
      const { executeAutoHostedCommandAction } = await import("../hosted-service");
      const action = await propose("execute_command", { serverIds: ["srv_a", "srv_b"], command: "uptime", reason: "r" });
      // The creation transaction re-reads the frozen targets FOR SHARE: answer that read with the inventory.
      prismaMock.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => sql.join("?").includes("FROM servers")
        ? [inventory.srv_a, inventory.srv_b]
        : [{ hostingEnabled: true, automationMode: "FULL_AUTO", automationModeExpiresAt: new Date(Date.now() + 600_000), pinnedServerIds: [] }]);
      commandServiceMock.createCommandRequest.mockImplementation(async (_payload: unknown, _session: unknown, _source: unknown, record?: (tx: unknown, id: string) => Promise<void>) => {
        await record?.(prismaMock, "cmd_1");
        return { id: "cmd_1", requiresApproval: false, status: "APPROVED" };
      });
      await executeAutoHostedCommandAction({
        action,
        session: admin, streamStartMode: "FULL_AUTO", decisionSource: "AI_MODE_FULL_AUTO", effectiveRisk: "low", riskReasons: [],
      });
      expect(commandServiceMock.createCommandRequest).toHaveBeenCalledWith(
        expect.objectContaining({ serverIds: ["srv_a", "srv_b"], canaryFirst: true, stopOnFailure: true, maxConcurrency: 2, approvalRequired: false }),
        expect.anything(), undefined, expect.any(Function), expect.objectContaining({ origin: "AI_CHAT", decisionSource: "AI_MODE_FULL_AUTO" }),
      );
      // No person confirmed the run: the audit entry has the assistant as its source and the conversation owner as its account.
      expect(auditMock.auditAssistantAction.mock.calls.map((call) => call.slice(0, 2))).toEqual([[admin.userId, "ai.hosted-action.auto_execute"]]);
      expect(auditMock.auditUserAction.mock.calls.map((call) => call[1])).not.toContain("ai.hosted-action.auto_execute");
    });

    it("refuses at commit time when a target's layered ceiling forbids auto-execution", async () => {
      const { executeAutoHostedCommandAction } = await import("../hosted-service");
      const action = await propose("execute_command", { serverIds: ["srv_a", "srv_b"], command: "uptime", reason: "r" });
      useInventory([server("srv_a"), server("srv_b", { policyTags: ["frozen"] })]);
      prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([
        { id: "rule_1", version: 1, teamId: null, serverTag: "frozen", commandApprovalPolicy: null, aiCommandApprovalPolicy: null, deployApprovalPolicy: null, aiMaxAutomationMode: "confirm", aiFullAutoAllowCritical: null, description: null },
      ]);
      prismaMock.$queryRaw.mockResolvedValue([{ hostingEnabled: true, automationMode: "FULL_AUTO", automationModeExpiresAt: new Date(Date.now() + 600_000), pinnedServerIds: [] }]);
      commandServiceMock.createCommandRequest.mockImplementation(async (_payload: unknown, _session: unknown, _source: unknown, record?: (tx: unknown, id: string) => Promise<void>) => {
        await record?.(prismaMock, "cmd_1");
        return { id: "cmd_1", requiresApproval: false, status: "APPROVED" };
      });
      await expect(executeAutoHostedCommandAction({
        action,
        session: admin, streamStartMode: "FULL_AUTO", decisionSource: "AI_MODE_FULL_AUTO", effectiveRisk: "low", riskReasons: [],
      })).rejects.toThrow();
    });
  });

  describe("scoped approval policy wiring (Item 1)", () => {
    const frozen = { id: "rule_frozen", version: 1, teamId: null, serverTag: "frozen", commandApprovalPolicy: null, aiCommandApprovalPolicy: null, deployApprovalPolicy: null, aiMaxAutomationMode: "plan", aiFullAutoAllowCritical: null, description: null };

    it("caps card creation by the target's layered ceiling (plan → no mutating card)", async () => {
      useInventory([server("srv_a", { policyTags: ["frozen"] })]);
      prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([frozen]);
      await expect(propose("execute_command", { serverId: "srv_a", command: "uptime", reason: "r" })).rejects.toThrow(/execute_command/);
      expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
      // Read tools stay available on that server.
      await propose("get_server_status", { serverId: "srv_a" });
      expect(prismaMock.aiHostedAction.create).toHaveBeenCalledTimes(1);
    });

    it("decides inline confirmation with the targets' layered policy, not the platform's", async () => {
      const { confirmHostedAction } = await import("../hosted-service");
      const action = { ...await propose("execute_command", { serverId: "srv_a", command: "uptime", reason: "r" }), id: "act_9" };
      commandServiceMock.createCommandRequest.mockResolvedValue({ id: "cmd_9", requiresApproval: false, status: "APPROVED" });

      prismaMock.aiHostedAction.findFirst.mockResolvedValue(action);
      await confirmHostedAction("act_9", admin);
      expect(commandServiceMock.createCommandRequest.mock.calls.at(-1)![4]).toMatchObject({ decisionSource: "REQUESTER_CONFIRMED" });
      // A run the requester confirmed is that person's own action in the audit trail.
      expect(auditMock.auditUserAction.mock.calls.map((call) => call[1])).toContain("ai.hosted-action.execute");
      expect(auditMock.auditAssistantAction).not.toHaveBeenCalled();

      useInventory([server("srv_a", { policyTags: ["pci"] })]);
      prismaMock.approvalPolicyOverride.findMany.mockResolvedValue([{ ...frozen, id: "rule_pci", serverTag: "pci", aiMaxAutomationMode: null, aiCommandApprovalPolicy: "always" }]);
      await confirmHostedAction("act_9", admin);
      // `always` for this server: the admin's confirmation becomes an explicit self-review.
      expect(commandServiceMock.createCommandRequest.mock.calls.at(-1)![4]).toMatchObject({
        approveOnCreate: expect.objectContaining({ decisionSource: "SELF_REVIEW" }),
      });
    });
  });

  describe("Windows Agent-only targets (Item 2)", () => {
    beforeEach(() => {
      useInventory([
        server("win_agent", { operatingSystem: "WINDOWS", managementMode: "AGENT", password: "ssh-pass", hostKeySha256: "SHA256:x" }),
        server("win_direct", { operatingSystem: "WINDOWS", managementMode: "DIRECT", password: "ssh-pass", hostKeySha256: "SHA256:x" }),
      ]);
    });

    it.each(["modify_config", "read_server_logs", "list_docker_containers", "get_docker_logs", "deploy_docker"])(
      "refuses the Linux-only tool %s on a Windows server with guidance",
      async (name) => {
        const args: Record<string, unknown> = { serverId: "win_agent", reason: "r", serviceName: "W3SVC", configPath: "/x.conf", content: "x", logPath: "/var/log/x", containerId: "c", imageName: "nginx", containerName: "web" };
        const definition = await tool(name);
        const properties = Object.keys((definition.parameters as { properties: Record<string, unknown> }).properties);
        await expect(propose(name, Object.fromEntries(Object.entries(args).filter(([key]) => properties.includes(key)))))
          .rejects.toThrow(/Windows.*(get_status|execute_command)|execute_command/);
        expect(agentDispatchMock.executeCommandWithAgent).not.toHaveBeenCalled();
      },
    );

    it("refuses a Windows server that is not Agent-managed at proposal time", async () => {
      await expect(propose("execute_command", { serverId: "win_direct", command: "dir", reason: "r" })).rejects.toThrow(/Agent/);
    });

    it("runs get_server_status through the Agent with the fixed PowerShell program", async () => {
      const { executeSafeAction } = await import("../hosted-service");
      agentDispatchMock.executeCommandWithAgent.mockResolvedValue({ stdout: "=== OS ===", stderr: "", exitCode: 0 });
      const result = await executeSafeAction(
        { actionType: "get_status", serverId: "win_agent", teamId: "team_a", params: {} },
        { session: admin },
      );
      expect(result).toMatchObject({ success: true, data: expect.objectContaining({ transport: "agent" }) });
      expect(agentDispatchMock.executeCommandWithAgent.mock.calls[0]![0].command).toMatch(/^powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand /);
    });

    it("never falls back to SSH when the Windows Agent is offline, even with SSH credentials", async () => {
      const { executeSafeAction } = await import("../hosted-service");
      agentDispatchMock.executeCommandWithAgent.mockResolvedValue(null);
      const result = await executeSafeAction(
        { actionType: "check_service_status", serverId: "win_agent", teamId: "team_a", params: { serviceName: "W3SVC" } },
        { session: admin },
      );
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/SSH/) });
      expect(sshClientMock.buildSshParamsFromServer).not.toHaveBeenCalled();
      expect(sshClientMock.execRemoteCommand).not.toHaveBeenCalled();
    });

    it("never uses SSH for a Windows server that is not Agent-managed", async () => {
      const { executeSafeAction } = await import("../hosted-service");
      const result = await executeSafeAction(
        { actionType: "get_status", serverId: "win_direct", teamId: "team_a", params: {} },
        { session: admin },
      );
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Agent/) });
      expect(agentDispatchMock.executeCommandWithAgent).not.toHaveBeenCalled();
      expect(sshClientMock.execRemoteCommand).not.toHaveBeenCalled();
    });

    it("refuses Linux-only read tools before dispatch", async () => {
      const { executeSafeAction } = await import("../hosted-service");
      const result = await executeSafeAction(
        { actionType: "read_file", serverId: "win_agent", teamId: "team_a", params: { filePath: "C:\\x.txt" } },
        { session: admin },
      );
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/get_status.*execute_command|execute_command/) });
      expect(agentDispatchMock.executeCommandWithAgent).not.toHaveBeenCalled();
    });

    it("passes a reviewed Windows command to the command request verbatim", async () => {
      const { buildAssistantCommandRequestPayload } = await import("../hosted-helpers");
      const command = 'powershell.exe -NoProfile -Command "Get-Service W3SVC"';
      const payload = await buildAssistantCommandRequestPayload({ tool: await tool("execute_command"), args: { command, reason: "r" }, userId: "u", serverId: "win_agent", teamId: "team_a" });
      expect(payload.command).toBe(command);
    });
  });

  describe("modify_config preview (Item 5)", () => {
    const oldContent = "worker_processes 1;\nevents {}\n";
    const probe = (content: string) => ({
      stdout: `VCH_CONFIG_PROBE ${JSON.stringify({ ok: true, exists: true, size: content.length, mode: 420, sha256: createHash("sha256").update(content).digest("hex"), content: Buffer.from(content).toString("base64") })}\n`,
      stderr: "",
      exitCode: 0,
    });

    it("stores a masked diff and the compare-and-swap digest on the card, never in the model's tool message", async () => {
      agentDispatchMock.executeCommandWithAgent.mockResolvedValue(probe(oldContent));
      await propose("modify_config", { serverId: "srv_a", configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;\nevents {}\n", reason: "tune" });
      expect(commandServiceMock.createCommandRequest).not.toHaveBeenCalled();
      const data = createdData();
      const preview = data.params.configPreview as Record<string, unknown>;
      expect(preview).toMatchObject({ v: 1, status: "diff", protected: false, beforeSha256: createHash("sha256").update(oldContent).digest("hex"), added: 1, removed: 1 });
      expect(preview.diff).toContain("-worker_processes 1;");
      expect(preview.diff).toContain("+worker_processes 2;");
      expect(data.params.expectedBeforeSha256).toBe(preview.beforeSha256);
      expect(data.params.changeId).toMatch(/^cfg_[0-9a-f]{32}$/);
      // The placeholder the model will read back has neither the old content nor the diff.
      const toolMessage = (prismaMock.aiMessage.create.mock.calls[0]![0] as { data: { content: string } }).data.content;
      expect(toolMessage).not.toContain("worker_processes");
      expect(JSON.parse(toolMessage)).toEqual({ actionId: "act_1", status: "PENDING_APPROVAL", pendingApproval: true });
    });

    it("never reads a protected file, forces critical risk and marks the sensitive path", async () => {
      await propose("modify_config", { serverId: "srv_a", configPath: "/srv/app/.env", content: "TOKEN=x", reason: "rotate" });
      expect(agentDispatchMock.executeCommandWithAgent).not.toHaveBeenCalled();
      const data = createdData();
      expect(data.effectiveRisk).toBe("critical");
      expect(data.riskReasons).toContain("high.sensitive_path");
      expect(data.params).toMatchObject({ configProtected: true, expectedBeforeSha256: "*", configPreview: { status: "protected", diff: null, notice: "protected_not_read" } });
    });

    it("refuses refused-tier paths before any read or card", async () => {
      for (const configPath of ["/var/backups/vcontrolhub-config/cfg_x/meta.json", "/root/.ssh/authorized_keys", "/etc/shadow", "/proc/1/environ"]) {
        await expect(propose("modify_config", { serverId: "srv_a", configPath, content: "x", reason: "r" }), configPath).rejects.toThrow();
      }
      expect(agentDispatchMock.executeCommandWithAgent).not.toHaveBeenCalled();
      expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    });

    it("refuses a symlinked directory or a non-regular file found by the probe", async () => {
      agentDispatchMock.executeCommandWithAgent.mockResolvedValue({ stdout: 'VCH_CONFIG_PROBE {"ok":false,"error":"symlinked_path"}\n', stderr: "", exitCode: 0 });
      await expect(propose("modify_config", { serverId: "srv_a", configPath: "/etc/nginx/sites-enabled/site", content: "x", reason: "r" })).rejects.toThrow(/link|链接/);
      expect(prismaMock.aiHostedAction.create).not.toHaveBeenCalled();
    });

    it("never auto-runs a protected config change, even in FULL_AUTO with critical actions allowed", async () => {
      const { decideAiAutoExecution } = await import("../execution-mode");
      const { isProtectedConfigAction } = await import("@/lib/command");
      const { DEFAULT_APPROVAL_POLICIES } = await import("@/lib/settings/command-policy");
      expect(decideAiAutoExecution({
        effectiveMode: "FULL_AUTO", actionType: "modify_config", effectiveRisk: "critical", denylisted: false,
        policies: { ...DEFAULT_APPROVAL_POLICIES, aiFullAutoAllowCritical: true, aiCommandApprovalPolicy: "never" },
        submitterMayExecute: true, targetServerId: "srv_a", pinnedServerIds: [], hasSelectedCustomer: true, mutatingStepsThisTurn: 0,
        requiresExplicitAck: isProtectedConfigAction("modify_config", { configPath: "/srv/app/.env" }),
      })).toEqual({ autoRun: false, reason: "explicit_ack_required" });
    });
  });

  describe("operator permissions", () => {
    it("requires command:create and server:ssh to propose a multi-target command", async () => {
      const viewer = { userId: "viewer", roles: [] as RoleKey[], currentTeamId: "team_a", permissions: ["ai:chat", "server:ssh"] as Permission[] };
      await expect(propose("execute_command", { serverIds: ["srv_a", "srv_b"], command: "uptime", reason: "r" }, viewer)).rejects.toThrow(/command:create/);
    });
  });
});
