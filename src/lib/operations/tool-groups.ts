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

type Tool = { name: string; description: string; parameters: Record<string, unknown> };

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
  return Array.from(groups, ([name, tools]) => {
    const schemas = tools.map(({ action, parameters }) => ({ ...parameters, title: action }));
    const needsInput = tools.every(({ parameters }) => Array.isArray(parameters.required) && parameters.required.length > 0);
    return {
      name,
      members: tools.map(tool => tool.name),
      description: tools.map(tool => `${tool.action}: ${tool.description}`).join("\n"),
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: tools.map(tool => tool.action) },
          input: schemas.length === 1 ? schemas[0] : { anyOf: schemas, description: "Use the object titled with the selected action." },
        },
        required: needsInput ? ["action", "input"] : ["action"],
        additionalProperties: false,
      },
    };
  });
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
