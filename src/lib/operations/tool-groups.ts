import { isRecord } from "@/lib/type-guards";

/** Both assistants use the same public addresses. Each still authorizes and validates the resolved operation. */
const operations = {
  servers: { list: "list_servers", status: "get_server_status", logs: "read_server_logs", traffic: "query_traffic" },
  services: {
    list: "list_services", log: "read_service_log", status: "check_service_status",
    change: "change_service", restart: "restart_service",
  },
  commands: { run: "execute_command", result: "get_command_result", cancel: "cancel_command", templates: "list_command_templates" },
  tasks: { list: "list_recent_tasks" },
  files: { list: "list_files", search: "search_file_contents", read: "read_file" },
  containers: { list: "list_docker_containers", logs: "get_docker_logs", deploy: "deploy_docker" },
  automation: { schedules: "list_scheduled_tasks", schedule: "manage_cron", playbook: "run_playbook", create: "create_automation_task" },
  config: { modify: "modify_config", patch: "patch_config", rollback: "rollback_config" },
  knowledge: { search: "search_knowledge" },
  backups: { list: "list_backups" },
  api: { list: "list_api_operations", call: "call_api_operation" },
};

type Address = { group: string; action: string };
const byName = new Map<string, Address>();
const byGroup = new Map<string, Map<string, string>>();
for (const [group, actions] of Object.entries(operations)) {
  byGroup.set(group, new Map(Object.entries(actions)));
  for (const [action, name] of Object.entries(actions)) byName.set(name, { group, action });
}

export function toolAddress(name: string): Address | undefined {
  return byName.get(name === "run_command" ? "execute_command" : name);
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
export function groupTools(tools: readonly Tool[]): Array<Tool & { members: string[] }> {
  const groups = new Map<string, Array<Tool & { action: string }>>();
  for (const tool of tools) {
    const address = toolAddress(tool.name);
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

export function resolveToolCall(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } | null {
  const actions = byGroup.get(name);
  // compat(remove by 2027-06-30): older clients and stored chat turns carry individual operation names.
  if (!actions) return { name, args };
  if (Object.keys(args).some(key => key !== "action" && key !== "input")) return null;
  const operation = typeof args.action === "string" && actions.get(args.action);
  if (!operation || (args.input !== undefined && !isRecord(args.input))) return null;
  return { name: operation, args: args.input ?? {} };
}
