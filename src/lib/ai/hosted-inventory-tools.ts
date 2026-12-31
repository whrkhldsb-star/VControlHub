import { serverRead } from "@/lib/operations/access";
import { diagnosisInput, hostedInput, serverInput } from "@/lib/operations/inputs";
import type { HostedTool } from "./hosted-tools";

const inventoryRead = {
  riskLevel: "low", kind: "read", permissions: [serverRead.permission],
  target: "platform", discloses: "read", anyCustomer: true,
} as const;

export const INVENTORY_TOOLS: HostedTool[] = [
  {
    name: "list_servers",
    description: "List visible servers (VPS or nodes) to find their IDs, names and addresses. For the last recorded status, set includeMetrics to true. Report the check and sample times with the readings; metrics is null if no check exists. This reads inventory without connecting to any server.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Exact server ID or part of its name or address. Omit to list the fleet." },
        includeMetrics: { type: "boolean", description: "Include last online state, CPU, memory and disk percentages, and 1-minute load. Defaults to false." },
      },
      additionalProperties: false,
    },
    ...inventoryRead,
    actionType: "list_servers",
    actionName: "List bindable servers",
  },
  {
    ...inventoryRead,
    name: "get_server_snapshot",
    actionType: "get_server_snapshot",
    actionName: "Read stored server status",
    description: "Read the last stored sample, times, connectivity and watched services. Use probe for a live check.",
    ...hostedInput(serverInput),
  },
  {
    ...inventoryRead,
    name: "get_server_diagnosis",
    actionType: "get_server_diagnosis",
    actionName: "Diagnose a server",
    description: "Review recent server evidence, including deployment, incident, command and container records when permitted. Report the evidence and its time window. Time proximity alone does not establish a cause.",
    ...hostedInput(diagnosisInput),
  },
];
