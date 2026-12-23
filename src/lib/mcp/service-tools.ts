/**
 * `list_services`, `read_service_log` and `change_service`: the services page of the website for an outside agent.
 *
 * The list and a log are the page's own direct reads (`src/lib/server-services`): no command request and no approval,
 * the page's permission (`server:read`, a log also `command:read`) and scope (`connect` on the server inside the
 * token's customer), masked as on the page. Each runs a program on the server, so a token has a budget of its own for
 * them. A change is the page's command filed on the agent's command path (`agent-command.ts`): run_command's budget,
 * audit entry and answer, high or critical risk waiting for a person, never a confirmation in a person's name.
 */
import { z } from "zod";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { COMMAND_REASON_MAX_LENGTH } from "@/lib/command/schema";
import { RateLimitError } from "@/lib/errors";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { t } from "@/lib/i18n/service-translations";
import { checkRateLimitAsync } from "@/lib/rate-limit";
import { fileAgentServiceAction, overviewServerServices, readServiceLogLines, SERVICE_ACTIONS, SERVICE_GROUPS } from "@/lib/server-services";
import {
  agentCommandAnswer, DEFAULT_RUN_WAIT_SECONDS, executeGrantNote, fileAgentCommand, resolveTargets, spendAgentCommandBudget, waitSeconds,
} from "./agent-command";
import { findServer } from "./server-tools";
import { defineTool, type McpCallContext } from "./tool-types";

/** Services one answer lists by default and at most: a Windows server has some 300, a context window less room. */
const DEFAULT_SERVICES = 50;
const MAX_SERVICES = 300;
const DEFAULT_LOG_LINES = 100;
const MAX_LOG_LINES = 200;

/**
 * The services page reads at most 30 times a minute per address (GENERAL_WRITE_LIMIT), each read a program on the
 * server; a token has that budget of its own, for the list and the log together.
 */
async function spendServiceReadBudget(context: McpCallContext): Promise<void> {
  const { maxRequests, windowMs } = GENERAL_WRITE_LIMIT;
  const budget = await checkRateLimitAsync(`mcp-service-read:${maxRequests}/${windowMs}:token:${context.tokenId}`, { maxRequests, windowMs });
  if (!budget.allowed) throw new RateLimitError(t("backend.mcp.serviceReadRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
}

const serverInput = z.string().trim().min(1).max(200).describe("The server's id, or its exact name as list_servers shows it.");
const serviceInput = z.string().trim().min(1).max(256)
  .describe("The service's exact name as list_services shows it: a systemd unit (nginx.service) or a Windows service name (MSSQL$SQLEXPRESS), not its description.");

const listServices = defineTool({
  name: "list_services",
  description: [
    "List one server's services as its services page in the website shows them, read from the server now (no command",
    "request, nothing waits for approval): systemd units on Linux, the Service Control Manager's services on Windows.",
    "Without `show` it returns what needs attention (failed, restarting over and over, or an automatic Windows service",
    "that ended with an error code) and the services the owner marked to be told about when they stop; `show` picks",
    "attention, running, watched or all instead, and `query` finds those whose name or description contains the text,",
    "among all of them unless `show` says otherwise.",
    "Each service has its name (what read_service_log and change_service take), description, state, how it starts",
    "(startup, delayed), since when it runs, why it needs attention with its exitCode or result, `watched` (down, resting)",
    "when it is marked, the `actions` change_service may take on it, platformOwn when VControlHub itself runs on it",
    "(never changed here) and platformNeeds when the hub stands on it (stopping it waits for a person). The answer has",
    "the service manager, the counts of all four lists, when it was read and `matching`; it returns at most `limit`",
    "services (default 50, at most 300) and says `truncated` when it cut the list. Use this instead of run_command with",
    "systemctl or Get-Service. With read_service_log, 30 reads a minute per token.",
  ].join(" "),
  input: z.object({
    server: serverInput,
    show: z.enum(SERVICE_GROUPS).optional()
      .describe("Which of the page's lists: attention, running, watched or all (default: attention and watched together, all with a query)."),
    query: z.string().trim().min(1).max(200).optional().describe("Only services whose name or description contains this text (any case)."),
    limit: z.number().int().min(1).max(MAX_SERVICES).optional().describe(`Services to return at most (1-${MAX_SERVICES}, default ${DEFAULT_SERVICES}).`),
  }).strict(),
  // GET /api/servers/[id]/services.
  access: { required: ["server:read"], readOnly: true },
  annotations: { title: "List a server's services", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    await spendServiceReadBudget(context);
    const server = await findServer(session, input.server);
    const limit = input.limit ?? DEFAULT_SERVICES;
    const overview = await overviewServerServices(session, server.id, { show: input.show, query: input.query, limit });
    return {
      server: { id: server.id, name: server.name },
      serviceManager: overview.system,
      transport: overview.transport,
      readAt: overview.readAt,
      counts: overview.counts,
      show: overview.show,
      ...(input.query ? { query: input.query } : {}),
      matching: overview.matching,
      ...(overview.truncated ? { truncated: true, more: t("backend.mcp.servicesCut", { returned: limit, matching: overview.matching, max: MAX_SERVICES }) } : {}),
      services: overview.services,
      ...(overview.watchedGone.length ? { watchedGone: overview.watchedGone } : {}),
    };
  },
});

const readServiceLog = defineTool({
  name: "read_service_log",
  description: [
    "Read the newest lines of one service's log as the services page shows it, read from the server now (no command",
    "request): on Linux `journalctl -u` (order newest_last); on Windows the Service Control Manager's events about the",
    "service and the Application events it wrote, program crashes included (each part newest_first). Masked like every",
    "command output. `lines` (1-200, default 100) bounds each part; `truncated` says lines were left out. Takes the",
    "command:read scope as well, since a log says what commands print. Use this instead of run_command with journalctl or",
    "Get-WinEvent. With list_services, 30 reads a minute per token.",
  ].join(" "),
  input: z.object({
    server: serverInput,
    service: serviceInput,
    lines: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe(`Newest lines to return (1-${MAX_LOG_LINES}, default ${DEFAULT_LOG_LINES}).`),
  }).strict(),
  // GET /api/servers/[id]/services/log: the log itself takes command:read as well (readServiceLog).
  access: { required: ["server:read"], optional: ["command:read"], readOnly: true },
  grantNote: (session) => sessionHasPermission(session, "command:read")
    ? "This token holds command:read."
    : "This token does not hold command:read: it cannot read a service's log.",
  annotations: { title: "Read a service's log", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    await spendServiceReadBudget(context);
    const server = await findServer(session, input.server);
    const log = await readServiceLogLines(session, server.id, input.service, input.lines ?? DEFAULT_LOG_LINES);
    return {
      server: { id: server.id, name: server.name },
      service: log.name,
      serviceManager: log.system,
      order: log.order,
      readAt: log.readAt,
      ...(log.truncated ? { truncated: true } : {}),
      text: log.text,
    };
  },
});

const changeService = defineTool({
  name: "change_service",
  description: [
    "Restart, start, stop, enable (start with the system) or disable one service of a server, as its services page",
    "does: the hub builds the command itself (systemctl on Linux, with sudo unless the login is root; PowerShell on",
    "Windows, where a restart starts the services that depend on it and ran again), so there is nothing to write or",
    "quote. It is filed as a command request exactly as run_command files one and answers the same way: it runs at once",
    "only when this token holds command:execute and the owner's approval policy lets it; otherwise it waits for a person,",
    "with the request's URL to send the owner to. A change classified high-risk or critical-risk (stopping the way in,",
    "such as sshd or TermService), and stopping or disabling what the hub itself stands on (platformNeeds in",
    "list_services), always waits for a person. The hub's own services (platformOwn) are refused, and so is stopping or",
    "disabling a name list_services does not show (an alias is listed under the service it means). With waitSeconds",
    "(0-60, default 30) it waits for the result. A stop rests the service's watch once it is approved: no alert until it",
    "runs again. It counts against run_command's 20 commands a minute; pass the same idempotencyKey when retrying a call.",
  ].join(" "),
  input: z.object({
    server: serverInput,
    service: serviceInput,
    action: z.enum(SERVICE_ACTIONS).describe("restart, start, stop, enable (start with the system) or disable (no longer start with it)."),
    reason: z.string().trim().max(COMMAND_REASON_MAX_LENGTH).optional().describe("Why the change is needed: shown to whoever approves it."),
    idempotencyKey: z.string().trim().min(1).max(300).optional()
      .describe("Any unique string: a retried call with the same key returns the first request instead of filing another."),
    waitSeconds: waitSeconds.optional().describe("Seconds to wait for the result (0-60, default 30)."),
  }).strict(),
  grantNote: executeGrantNote,
  // POST /api/servers/[id]/services.
  access: { required: ["command:create"], optional: ["command:execute"], readOnly: false },
  annotations: { title: "Change a service", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(input, session, context) {
    await spendAgentCommandBudget(context);
    const [serverId] = await resolveTargets([input.server], context);
    const command = await fileAgentServiceAction(session, serverId!, { action: input.action, name: input.service }, (built) => fileAgentCommand({
      title: built.title, command: built.command, reason: input.reason, idempotencyKey: input.idempotencyKey, serverIds: [built.serverId], mustWait: built.mustWait,
    }, session));
    return agentCommandAnswer(command, context, input.waitSeconds ?? DEFAULT_RUN_WAIT_SECONDS);
  },
});

export const serviceTools = [listServices, readServiceLog, changeService];
