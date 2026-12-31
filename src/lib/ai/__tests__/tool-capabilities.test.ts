import { describe, expect, it, vi } from "vitest";
import Ajv from "ajv";
import type { Permission, RoleKey } from "@/lib/auth/rbac";
import { DEFAULT_APPROVAL_POLICIES } from "@/lib/settings/command-policy";
import { resolveToolCall } from "@/lib/operations/tool-groups";

vi.mock("@/lib/db", () => ({ prisma: {} }));

const { disclosureCapabilityForAction } = await import("../hosted-disclosure");
const { decideAiAutoExecution } = await import("../execution-mode");
const {
  allowsAnyLiveTeamForAction,
  isHostedActionType,
  missingHostedPermission,
  SERVERLESS_ACTION_TYPES,
  windowsSupportsAction,
} = await import("../hosted-helpers");
const { getOpenAIToolsFormat, getToolByName, HOSTED_TOOLS, toolAvailableInMode } = await import("../hosted-tools");

type HostedTool = (typeof HOSTED_TOOLS)[number];

/** The permissions a call needs, in the order they are checked: each one granted in turn until none is missing. */
function permissionsInOrder(actionType: string): string[] {
  const needs: Permission[] = [];
  for (let step = 0; step < 5; step += 1) {
    // backup:read belongs to the platform role alone: no list of permissions carries it.
    const roles: RoleKey[] = needs.includes("backup:read") ? ["admin"] : [];
    const missing = missingHostedPermission({ userId: "u-1", roles, permissions: [...needs] }, actionType);
    if (!missing) return needs;
    needs.push(missing);
  }
  throw new Error(`${actionType}: the permissions never settle`);
}

/** What happens to a call in Auto mode: it runs at once, the mode lets it run, or a person always confirms it. */
function confirmation(tool: HostedTool): string {
  if (tool.kind === "read") return "runs at once";
  const decision = decideAiAutoExecution({
    effectiveMode: "AUTO", actionType: tool.actionType, effectiveRisk: "low", denylisted: false,
    policies: DEFAULT_APPROVAL_POLICIES, submitterMayExecute: true, targetServerId: "srv-1",
    pinnedServerIds: [], hasSelectedCustomer: true, mutatingStepsThisTurn: 0,
  });
  return decision.autoRun ? "the mode decides" : decision.reason;
}

const allCustomers = { userId: "admin", roles: ["admin"] as RoleKey[], currentTeamId: null };
const offeredNames = new Set(getOpenAIToolsFormat("FULL_AUTO").flatMap(({ function: tool }) => {
  const properties = tool.parameters.properties as { action: { enum: string[] } };
  return properties.action.enum.map((action) => resolveToolCall(tool.name, { action })?.name);
}));

function capabilities(tool: HostedTool) {
  return {
    action: tool.actionType,
    needs: permissionsInOrder(tool.actionType),
    on: SERVERLESS_ACTION_TYPES.has(tool.actionType) ? "platform" : "server",
    shownWith: disclosureCapabilityForAction(tool.actionType),
    anyCustomer: allowsAnyLiveTeamForAction(allCustomers, tool.actionType, null),
    windows: windowsSupportsAction(tool.actionType),
    offered: getToolByName(tool.name) === tool && offeredNames.has(tool.name),
    planMode: toolAvailableInMode(tool, "PLAN_ONLY"),
    confirmation: confirmation(tool),
  };
}

const read = { anyCustomer: false, offered: true, planMode: true, confirmation: "runs at once" } as const;
const serverRead = { ...read, on: "server", shownWith: "connect" } as const;
const change = { on: "server", shownWith: "connect", anyCustomer: false, offered: true, planMode: false, confirmation: "the mode decides" } as const;
const lasting = { on: "platform", shownWith: "connect", offered: true, confirmation: "lasting_automation_always_confirms" } as const;

/** What every tool may do. A change here changes what the assistant may do: it is never a side effect of a clean-up. */
const EXPECTED: Record<string, ReturnType<typeof capabilities>> = {
  list_servers: { ...read, action: "list_servers", needs: ["server:read"], on: "platform", shownWith: "read", anyCustomer: true, windows: false },
  get_server_snapshot: { ...read, action: "get_server_snapshot", needs: ["server:read"], on: "platform", shownWith: "read", anyCustomer: true, windows: false },
  get_server_diagnosis: { ...read, action: "get_server_diagnosis", needs: ["server:read"], on: "platform", shownWith: "read", anyCustomer: true, windows: false },
  get_server_status: { ...serverRead, action: "get_status", needs: ["server:ssh"], windows: true },
  read_server_logs: { ...serverRead, action: "read_logs", needs: ["server:ssh"], windows: false },
  list_docker_containers: { ...serverRead, action: "list_docker_containers", needs: ["server:ssh"], windows: false },
  check_service_status: { ...serverRead, action: "check_service_status", needs: ["server:ssh"], windows: true },
  list_services: { ...serverRead, action: "list_services", needs: ["server:read"], windows: true },
  read_service_log: { ...serverRead, action: "read_service_log", needs: ["command:read", "server:read"], windows: true },
  execute_command: { ...change, action: "execute_command", needs: ["server:ssh", "command:create"], windows: true },
  get_command_result: { ...read, action: "get_command_result", needs: ["command:read"], on: "platform", shownWith: "connect", anyCustomer: true, windows: false },
  list_recent_tasks: { ...read, action: "list_recent_tasks", needs: ["task:read"], on: "platform", shownWith: "read", anyCustomer: true, windows: false },
  restart_service: { ...change, action: "restart_service", needs: ["server:ssh", "command:create"], windows: true },
  modify_config: { ...change, action: "modify_config", needs: ["server:ssh", "command:create"], windows: false },
  patch_config: { ...change, action: "modify_config", needs: ["server:ssh", "command:create"], windows: false },
  deploy_docker: { ...change, action: "deploy_docker", needs: ["server:ssh", "command:create"], windows: false },
  list_backups: { ...read, action: "list_backups", needs: ["backup:read"], on: "platform", shownWith: "connect", windows: false },
  run_playbook: { ...lasting, action: "run_playbook", needs: ["playbook:run"], anyCustomer: true, windows: false, planMode: false },
  query_traffic: { ...read, action: "query_traffic", needs: ["health:read"], on: "platform", shownWith: "read", anyCustomer: true, windows: false },
  list_scheduled_tasks: { ...read, action: "list_scheduled_tasks", needs: ["command:read"], on: "platform", shownWith: "connect", windows: false },
  manage_cron: { ...lasting, action: "manage_cron", needs: ["command:create"], anyCustomer: false, windows: false, planMode: false },
  list_command_templates: { ...read, action: "list_command_templates", needs: ["command:read"], on: "platform", shownWith: "connect", windows: false },
  create_automation_task: { ...lasting, action: "create_automation_task", needs: ["command:create", "server:ssh"], anyCustomer: false, windows: false, planMode: true },
  list_files: { ...serverRead, action: "list_files", needs: ["server:ssh"], windows: false },
  search_file_contents: { ...serverRead, action: "search_files", needs: ["server:ssh"], windows: false },
  read_file: { ...serverRead, action: "read_file", needs: ["server:ssh"], windows: false },
  get_docker_logs: { ...serverRead, action: "get_docker_logs", needs: ["server:ssh"], windows: false },
  search_knowledge: { ...read, action: "search_knowledge", needs: ["ai:chat"], on: "platform", shownWith: "connect", windows: false },
  rollback_config: {
    action: "rollback_config", needs: ["server:ssh", "command:create"], on: "server", shownWith: "connect", anyCustomer: false,
    windows: false, offered: false, planMode: false, confirmation: "not_inline_mutating_tool",
  },
};

describe("what each hosted tool may do", () => {
  it("binds each action to its own required fields while allowing argument-free reads", () => {
    const ajv = new Ajv();
    const groups = Object.fromEntries(getOpenAIToolsFormat().map(({ function: tool }) => [tool.name, ajv.compile(tool.parameters)]));
    expect(groups.commands!({ action: "result", input: { id: "request-1" } })).toBe(true);
    expect(groups.commands!({ action: "result" })).toBe(false);
    expect(groups.commands!({ action: "result", input: { query: "nightly" } })).toBe(false);
    expect(groups.commands!({ action: "templates" })).toBe(true);
    expect(groups.commands!({ action: "templates", input: { id: "request-1" } })).toBe(false);
    expect(groups.commands!({ action: "run", input: { command: "date", reason: "check" } })).toBe(false);
    expect(groups.commands!({ action: "run", input: { command: "date", reason: "check", serverIds: ["s1"] } })).toBe(true);
    expect(groups.servers!({ action: "logs", input: { serverId: "s1" } })).toBe(false);
    expect(groups.servers!({ action: "logs", input: { serverQuery: "web", logPath: "/var/log/syslog" } })).toBe(true);
    expect(groups.servers!({ action: "list" })).toBe(true);
    expect(groups.servers!({ action: "status", input: { server: "s1" } })).toBe(true);
    expect(groups.servers!({ action: "diagnosis", input: { server: "s1", hours: 168 } })).toBe(true);
    expect(groups.servers!({ action: "diagnosis", input: { server: "s1", hours: 169 } })).toBe(false);
    expect(groups.servers!({ action: "probe", input: { server: "s1" } })).toBe(false);
  });

  it("needs its permissions, acts on its target, shows its result with its grant and waits for whom it should", () => {
    expect(Object.fromEntries(HOSTED_TOOLS.map((tool) => [tool.name, capabilities(tool)]))).toEqual(EXPECTED);
    for (const tool of HOSTED_TOOLS) expect(isHostedActionType(tool.actionType)).toBe(true);
  });

  it("treats an action type no tool has as the most privileged one that runs nowhere", () => {
    expect(isHostedActionType("rm_rf_slash")).toBe(false);
    expect(permissionsInOrder("rm_rf_slash")).toEqual(["server:ssh"]);
    expect(SERVERLESS_ACTION_TYPES.has("rm_rf_slash")).toBe(false);
    expect(disclosureCapabilityForAction("rm_rf_slash")).toBe("connect");
    expect(windowsSupportsAction("rm_rf_slash")).toBe(false);
    expect(allowsAnyLiveTeamForAction(allCustomers, "rm_rf_slash", null)).toBe(false);
  });
});
