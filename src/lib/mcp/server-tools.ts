/** Only an explicit probe asks the monitor for a current reading. Inventory, status and diagnosis use stored evidence. */
import { z } from "zod";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { bearerAccess, diagnosisRead, serverRead, serverStatusRead } from "@/lib/operations/access";
import { diagnosisInput, serverInput } from "@/lib/operations/inputs";
import { findServer, readInventory, serverStatusSummary, serverSummaries } from "@/lib/operations/server-inventory";
import { defineTool } from "./tool-types";

const listServersInput = z.object({
  query: z.string().trim().min(1).max(200).optional()
    .describe("Only servers whose name, host or one of whose tags contains this text (case-insensitive)."),
  operatingSystem: z.enum(["LINUX", "WINDOWS"]).optional().describe("Only servers with this operating system."),
}).strict();

const listServers = defineTool({
  name: "list_servers",
  description: [
    "Find servers by name, host, tag or OS. Returns id, name, host, management channel, Agent connectivity",
    "and latest stored CPU, memory, disk and load samples. Missing metrics means no sample yet. Use id or exact name for status.",
  ].join(" "),
  input: listServersInput,
  access: bearerAccess(serverRead, true),
  annotations: { title: "List servers", readOnlyHint: true, openWorldHint: false },
  async run(input, session) {
    const { servers, total, complete } = await readInventory(session, {
      ...(input.query ? { query: input.query } : {}),
      ...(input.operatingSystem ? { operatingSystem: input.operatingSystem } : {}),
    });
    return {
      total,
      ...(complete ? {} : { truncated: true }),
      servers: await serverSummaries(session, servers),
    };
  },
});

const getServerStatus = defineTool({
  name: "get_server_status",
  description: [
    "Read a server's last stored sample, timestamps, uptime, connectivity, watched services and up to three visible recent commands.",
    "Use services for live service state and commands with action result for command output.",
  ].join(" "),
  input: serverInput,
  access: bearerAccess(serverStatusRead, true),
  annotations: { title: "Get server status", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    const server = await findServer(session, input.server);
    return serverStatusSummary(session, server, context.links.commandRequest);
  },
});

const probeServer = defineTool({
  name: "probe_server",
  description: "Request a current reading from the server monitor. The monitor may reuse the last 30 seconds of readings. Check the reported times.",
  input: serverInput,
  access: bearerAccess(serverRead, true),
  annotations: { title: "Probe a server", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    if (!context.callApi) throw new ForbiddenError(t("backend.mcp.operationUnavailable"));
    const server = await findServer(session, input.server);
    return context.callApi({ method: "GET", path: "/api/servers/monitor", query: { serverId: server.id } });
  },
});

const diagnoseServer = defineTool({
  name: "get_server_diagnosis",
  description: "Review a server's recent evidence within a time window. Deployment, incident, command and container evidence depends on access. Time proximity alone does not establish a cause.",
  input: diagnosisInput,
  access: bearerAccess(diagnosisRead, true),
  annotations: { title: "Diagnose a server", readOnlyHint: true, openWorldHint: false },
  async run(input, session) {
    const server = await findServer(session, input.server);
    const { getServerDiagnosis } = await import("@/lib/server/diagnosis");
    return getServerDiagnosis(session, server.id, input.hours);
  },
});

export const serverTools = [listServers, getServerStatus, probeServer, diagnoseServer];
