import { isRecord } from "@/lib/type-guards";

type Channel = "hosted" | "mcp";
type Address = { group: string; action: string };
type Operation = string | {
  hosted: string;
  mcp?: string;
  route: string;
  freshness?: "stored" | "monitor" | "live";
};

/** Public addresses and route associations. Both assistants authorize and validate their own resolved operation. */
const operations: Record<string, Record<string, Operation>> = {
  servers: {
    list: { hosted: "list_servers", route: "GET /api/servers", freshness: "stored" },
    status: { hosted: "get_server_snapshot", mcp: "get_server_status", route: "GET /api/servers/[id]", freshness: "stored" },
    probe: { hosted: "get_server_status", mcp: "probe_server", route: "GET /api/servers/monitor", freshness: "monitor" },
    diagnosis: { hosted: "get_server_diagnosis", route: "GET /api/servers/[id]/diagnosis", freshness: "stored" },
    logs: "read_server_logs", traffic: "query_traffic",
  },
  services: {
    list: { hosted: "list_services", route: "GET /api/servers/[id]/services", freshness: "live" },
    log: { hosted: "read_service_log", route: "GET /api/servers/[id]/services/log", freshness: "live" },
    change: { hosted: "change_service", route: "POST /api/servers/[id]/services" },
    status: "check_service_status", restart: "restart_service",
  },
  commands: {
    preview: { hosted: "preview_command", route: "POST /api/commands/preview" },
    run: { hosted: "execute_command", mcp: "run_command", route: "POST /api/commands" },
    result: { hosted: "get_command_result", route: "GET /api/commands/[id]" },
    cancel: { hosted: "cancel_command", route: "PATCH /api/commands" },
    templates: "list_command_templates",
  },
  tasks: { list: { hosted: "list_recent_tasks", route: "GET /api/operation-tasks" } },
  files: { list: "list_files", search: "search_file_contents", read: "read_file" },
  containers: { list: "list_docker_containers", logs: "get_docker_logs", deploy: "deploy_docker" },
  automation: { schedules: "list_scheduled_tasks", schedule: "manage_cron", playbook: "run_playbook", create: "create_automation_task" },
  config: { modify: "modify_config", patch: "patch_config", rollback: "rollback_config" },
  knowledge: { search: "search_knowledge" },
  backups: { list: "list_backups" },
  api: { list: "list_api_operations", call: "call_api_operation" },
};

const byName = { hosted: new Map<string, Address>(), mcp: new Map<string, Address>() };
const byRoute = new Map<string, Address & { freshness?: string }>();
const byGroup = new Map<string, Map<string, Operation>>();
for (const [group, actions] of Object.entries(operations)) {
  byGroup.set(group, new Map(Object.entries(actions)));
  for (const [action, entry] of Object.entries(actions)) {
    const address = { group, action };
    const hosted = typeof entry === "string" ? entry : entry.hosted;
    byName.hosted.set(hosted, address);
    byName.mcp.set(typeof entry === "string" ? entry : entry.mcp ?? hosted, address);
    if (typeof entry !== "string") byRoute.set(entry.route, { ...address, ...(entry.freshness && { freshness: entry.freshness }) });
  }
}

export function toolAddress(name: string, channel: Channel = "hosted"): Address | undefined {
  return byName[channel].get(name);
}

export function routeAction({ method, path }: { method: string; path: string }) {
  return byRoute.get(method + " " + path);
}

type Tool = { name: string; description: string; parameters: Record<string, unknown>; target?: "server" | "platform" };

function actionInput({ action, parameters, target }: Tool & { action: string }) {
  // The web assistant can bind a server by id or query. A rolling command names an ordered set instead.
  const properties = parameters.properties;
  const choices = target === "server" && isRecord(properties)
    ? ["serverId", "serverQuery", "serverIds"].filter(key => Object.hasOwn(properties, key))
    : [];
  const needsInput = choices.length > 0 || (Array.isArray(parameters.required) && parameters.required.length > 0);
  const schema = {
    additionalProperties: false, ...parameters, title: action,
    ...(choices.length && { anyOf: choices.map(key => ({ required: [key] })) }),
  };
  return { action, needsInput, schema };
}

/** Keep the provider's root an object, and reuse each published input schema once the action is known. */
function groupParameters(tools: Array<Tool & { action: string }>) {
  const inputs = tools.map(actionInput);
  const single = inputs.length === 1;
  const dispatch = {
    action: {
      anyOf: inputs.map(({ action, needsInput }, index) => ({
        properties: { action: { enum: [action] }, input: { $ref: `#/properties/input/anyOf/${index}` } },
        ...(needsInput && { required: ["input"] }),
      })),
    },
  };
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: inputs.map(input => input.action) },
      input: single ? inputs[0]!.schema : {
        anyOf: inputs.map(input => input.schema), description: "Use the object titled with the selected action.",
      },
    },
    required: inputs.every(input => input.needsInput) ? ["action", "input"] : ["action"],
    additionalProperties: false,
    // JSON Schema draft 7 and 2019-09+ use different names. Root unions are rejected by some model APIs.
    ...(!single && { dependencies: dispatch, dependentSchemas: dispatch }),
  };
}

/** Group only tools the caller can use. Keep action-specific input schemas below an object root for model APIs. */
export function groupTools(tools: readonly Tool[], channel: Channel = "hosted"): Array<Tool & { members: string[] }> {
  const groups = new Map<string, Array<Tool & { action: string }>>();
  for (const tool of tools) {
    const address = toolAddress(tool.name, channel);
    if (!address) throw new Error(`Missing tool address for ${tool.name}`);
    const members = groups.get(address.group) ?? [];
    members.push({ ...tool, action: address.action });
    groups.set(address.group, members);
  }
  return Array.from(groups, ([name, tools]) => ({
    name,
    members: tools.map(tool => tool.name),
    description: tools.map(tool => `${tool.action}: ${tool.description}`).join("\n"),
    parameters: groupParameters(tools),
  }));
}

export function resolveToolCall(name: string, args: Record<string, unknown>, channel: Channel = "hosted"): { name: string; args: Record<string, unknown> } | null {
  const actions = byGroup.get(name);
  // compat(remove by 2027-06-30): older clients and stored chat turns carry individual operation names.
  if (!actions) return { name, args };
  if (Object.keys(args).some(key => key !== "action" && key !== "input")) return null;
  const operation = typeof args.action === "string" && actions.get(args.action);
  if (!operation || (args.input !== undefined && !isRecord(args.input))) return null;
  const input = args.input ?? {};
  // compat(remove by 2027-06-30): web chat used status with a bound server for a live probe.
  if (channel === "hosted" && name === "servers" && args.action === "status" && ("serverId" in input || "serverQuery" in input)) {
    return { name: "get_server_status", args: input };
  }
  return { name: typeof operation === "string" ? operation : operation[channel] ?? operation.hosted, args: input };
}
