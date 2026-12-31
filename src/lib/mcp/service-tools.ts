/**
 * `list_services`, `read_service_log` and `change_service`: the services page of the website for an outside agent.
 *
 * The list and a log are the page's own direct reads (`src/lib/server-services`): no command request and no approval,
 * the page's permission (`server:read`, a log also `command:read`) and scope (`connect` on the server inside the
 * token's customer), masked as on the page. Each runs a program on the server, so a token has a budget of its own for
 * them. A change is the page's command filed on the agent's command path (`agent-command.ts`): run_command's budget,
 * audit entry and answer, with the token's policy and the platform's mandatory confirmations.
 */
import { z } from "zod";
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
export async function spendServiceReadBudget(context: McpCallContext): Promise<void> {
  const { maxRequests, windowMs } = GENERAL_WRITE_LIMIT;
  const budget = await checkRateLimitAsync(`mcp-service-read:${maxRequests}/${windowMs}:token:${context.tokenId}`, { maxRequests, windowMs });
  if (!budget.allowed) throw new RateLimitError(t("backend.mcp.serviceReadRateLimited", { seconds: Math.max(1, Math.ceil(budget.retryAfterMs / 1_000)) }));
}

const serverInput = z.string().trim().min(1).max(200).describe("The server's id, or its exact name as servers (list) shows it.");
const serviceInput = z.string().trim().min(1).max(256)
  .describe("The service's exact name as services (list) shows it: a systemd unit (nginx.service) or a Windows service name (MSSQL$SQLEXPRESS), not its description.");

const listServices = defineTool({
  name: "list_services",
  description: [
    "Read current systemd or Windows services, states, startup modes, allowed actions and watch status.",
    "Defaults to watched services and those needing attention. Filter by show or query. Use exact names for log and change.",
    "List and log share 30 reads per minute per token.",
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
    "Read masked logs for a service. Linux returns journal entries newest last. Windows returns system and",
    "application events newest first. Check truncated for missing lines.",
  ].join(" "),
  input: z.object({
    server: serverInput,
    service: serviceInput,
    lines: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe(`Newest lines to return (1-${MAX_LOG_LINES}, default ${DEFAULT_LOG_LINES}).`),
  }).strict(),
  // GET /api/servers/[id]/services/log: the log itself takes command:read as well (readServiceLog).
  access: { required: ["server:read"], optional: ["command:read"], readOnly: true },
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
    "Pass server, service and action inside input, e.g. {server:'web-1',service:'nginx.service',action:'restart'}.",
    "Uses command approval and submission limits. Re-use idempotencyKey on retry. platformOwn services are protected.",
    "Stopping or disabling platformNeeds services requires human approval. A stop pauses alerts until the service runs again.",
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
    const [serverId] = await resolveTargets([input.server], context, input.idempotencyKey);
    const command = await fileAgentServiceAction(session, serverId!, { action: input.action, name: input.service }, (built) => fileAgentCommand({
      title: built.title, command: built.command, reason: input.reason, idempotencyKey: input.idempotencyKey, serverIds: [built.serverId], mustWait: built.mustWait,
    }, session));
    return agentCommandAnswer(command, context, input.waitSeconds ?? DEFAULT_RUN_WAIT_SECONDS);
  },
});

export const serviceTools = [listServices, readServiceLog, changeService];
